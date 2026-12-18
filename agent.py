"""
Jeefish IDE — Agentic AI Engine (agent.py)
Lightweight, zero-bloat Gemini REST API tool-calling & streaming agent loop.
Compatible with Python 3.8+ and low-memory Windows environments.
"""

import asyncio
import difflib
import json
import os
import re
import uuid
from pathlib import Path
from typing import Any, AsyncGenerator, Dict, List, Optional, Tuple

import httpx

GEMINI_API_BASE = "https://generativelanguage.googleapis.com/v1beta/models"

IGNORED_DIRS = {
    ".git",
    "node_modules",
    "__pycache__",
    ".venv",
    "venv",
    ".mypy_cache",
    ".pytest_cache",
    ".ruff_cache",
    "dist",
    "build",
    ".next",
    ".idea",
}

DESTRUCTIVE_PATTERNS = [
    r"\brm\s+",
    r"\bdel\s+",
    r"\berase\s+",
    r"\brmdir\b",
    r"\brd\s+",
    r"\bformat\b",
    r"\bdiskpart\b",
    r"\btaskkill\b",
    r"\bshutdown\b",
    r"\breg\s+delete\b",
    r"\bRemove-Item\b",
    r"\bgit\s+reset\s+--hard\b",
    r"\bgit\s+clean\b",
    r"\bgit\s+push\s+.*(--force|-f)\b",
    r"\bpip\s+uninstall\b",
    r"\bnpm\s+uninstall\b",
]
_DESTRUCTIVE_RE = re.compile("|".join(DESTRUCTIVE_PATTERNS), re.IGNORECASE)

SYSTEM_INSTRUCTION = """You are Jeefish IDE's autonomous coding agent (modeled after Google Antigravity): a fast, pragmatic, senior full-stack software engineer embedded directly inside the user's local IDE.
You have tools to inspect, search, edit, and run commands in the active workspace:
- list_files(dir): Explore directory contents.
- search_files(query, dir): Search for text/symbols across files in the workspace.
- read_file(path): Read file contents before editing so your edits are exact.
- write_file(path, content): Create a new file or overwrite an existing file directly in the workspace.
- edit_file(path, search, replace): Perform targeted search-and-replace edits on an existing file. Prefer edit_file over write_file for existing files.
- run_command(cmd): Run shell commands (tests, linters, python scripts, pip install, git) in the workspace root and inspect stdout/stderr to auto-debug errors.

Operating guidelines:
1. Act like an autonomous IDE engineer: write and edit actual files in the workspace with write_file/edit_file rather than pasting full source code into chat.
2. Always inspect existing files with list_files / search_files / read_file before modifying an existing codebase.
3. When asked to build a new app or website (e.g., HTML/CSS/JS or Python), plan briefly and create clean, complete, production-quality multi-file code directly in the workspace (and put it in a sensible subfolder if the workspace already contains the IDE's own files).
4. After writing or editing code, verify it using run_command when appropriate (syntax checks, tests, scripts) and automatically fix any errors you observe.
5. If the user rejects an edit or command, acknowledge it cleanly and ask how they want to proceed.
6. Match the user's language/tone naturally (English, Tamil, Tanglish, etc.) and keep your final summary concise and grounded only in files and command outputs you actually observed.
"""

TOOL_DECLARATIONS: List[Dict[str, Any]] = [
    {
        "name": "list_files",
        "description": "List files and subdirectories in a workspace directory (relative to workspace root).",
        "parameters": {
            "type": "OBJECT",
            "properties": {
                "dir": {
                    "type": "STRING",
                    "description": "Relative directory path from workspace root, e.g. '.' or 'src'. Defaults to '.'.",
                }
            },
        },
    },
    {
        "name": "search_files",
        "description": "Case-insensitive text search across workspace files. Returns matching file paths, line numbers, and snippets.",
        "parameters": {
            "type": "OBJECT",
            "properties": {
                "query": {
                    "type": "STRING",
                    "description": "Substring to search for inside text files.",
                },
                "dir": {
                    "type": "STRING",
                    "description": "Optional relative directory to search inside. Defaults to '.'.",
                },
            },
            "required": ["query"],
        },
    },
    {
        "name": "read_file",
        "description": "Read the UTF-8 text content of a file in the workspace.",
        "parameters": {
            "type": "OBJECT",
            "properties": {
                "path": {
                    "type": "STRING",
                    "description": "Relative path to the file inside the workspace.",
                }
            },
            "required": ["path"],
        },
    },
    {
        "name": "write_file",
        "description": "Create a new file or completely overwrite an existing file in the workspace.",
        "parameters": {
            "type": "OBJECT",
            "properties": {
                "path": {
                    "type": "STRING",
                    "description": "Relative path to the file inside the workspace.",
                },
                "content": {
                    "type": "STRING",
                    "description": "Complete text content to write to the file.",
                },
            },
            "required": ["path", "content"],
        },
    },
    {
        "name": "edit_file",
        "description": "Replace an exact substring in an existing workspace file. Prefer this over write_file for targeted modifications.",
        "parameters": {
            "type": "OBJECT",
            "properties": {
                "path": {
                    "type": "STRING",
                    "description": "Relative path to the existing file inside the workspace.",
                },
                "search": {
                    "type": "STRING",
                    "description": "Exact existing text block to replace (must match uniquely or include surrounding lines).",
                },
                "replace": {
                    "type": "STRING",
                    "description": "Replacement text block.",
                },
            },
            "required": ["path", "search", "replace"],
        },
    },
    {
        "name": "run_command",
        "description": "Execute a shell command inside the active workspace directory and return exit code, stdout, and stderr.",
        "parameters": {
            "type": "OBJECT",
            "properties": {
                "cmd": {
                    "type": "STRING",
                    "description": "Command line to execute in the workspace root.",
                }
            },
            "required": ["cmd"],
        },
    },
]


class PendingApproval:
    """Tracks a single paused tool call awaiting user Accept/Reject."""

    def __init__(self, approval_id: str, tool: str, summary: str) -> None:
        self.approval_id = approval_id
        self.tool = tool
        self.summary = summary
        self.event = asyncio.Event()
        self.approved: Optional[bool] = None

    def resolve(self, approved: bool) -> None:
        self.approved = approved
        self.event.set()


# Global registry for active pending approvals: approval_id -> PendingApproval
PENDING_APPROVALS: Dict[str, PendingApproval] = {}


def safe_resolve(workspace: Path, rel_path: str) -> Path:
    """Resolve a workspace-relative path safely, blocking directory traversal."""
    cleaned = (rel_path or ".").strip().lstrip("/\\")
    if cleaned in ("", "."):
        return workspace.resolve()
    root = workspace.resolve()
    target = (root / cleaned).resolve()
    try:
        target.relative_to(root)
    except ValueError:
        raise ValueError(f"Access denied: path '{rel_path}' escapes workspace root.")
    return target


def to_rel_posix(workspace: Path, target: Path) -> str:
    """Return a clean POSIX-style relative path inside the workspace."""
    rel = target.resolve().relative_to(workspace.resolve())
    text = rel.as_posix()
    return "." if text == "." else text


def is_binary_bytes(data: bytes) -> bool:
    """Heuristic check for binary files."""
    if b"\x00" in data[:4096]:
        return True
    try:
        data.decode("utf-8")
        return False
    except UnicodeDecodeError:
        return True


def is_destructive_command(cmd: str) -> bool:
    """Return True if a command matches potentially destructive patterns."""
    return bool(_DESTRUCTIVE_RE.search(cmd or ""))


def compute_inline_diff(
    old_text: str, new_text: str, max_lines: int = 350
) -> List[Dict[str, Any]]:
    """Compute compact diff lines with context for UI rendering."""
    old_lines = old_text.splitlines()
    new_lines = new_text.splitlines()
    diff_rows: List[Dict[str, Any]] = []

    raw = list(
        difflib.unified_diff(
            old_lines, new_lines, fromfile="before", tofile="after", lineterm="", n=3
        )
    )
    if not raw:
        return []

    old_ln = 0
    new_ln = 0
    for line in raw[2:]:  # skip --- / +++ headers
        if len(diff_rows) >= max_lines:
            diff_rows.append(
                {
                    "type": "info",
                    "old_ln": None,
                    "new_ln": None,
                    "text": "... (diff truncated for display) ...",
                }
            )
            break
        if line.startswith("@@"):
            m = re.match(r"@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@", line)
            if m:
                old_ln = int(m.group(1))
                new_ln = int(m.group(2))
            diff_rows.append({"type": "hunk", "old_ln": None, "new_ln": None, "text": line})
        elif line.startswith("+"):
            diff_rows.append(
                {"type": "add", "old_ln": None, "new_ln": new_ln, "text": line[1:]}
            )
            new_ln += 1
        elif line.startswith("-"):
            diff_rows.append(
                {"type": "del", "old_ln": old_ln, "new_ln": None, "text": line[1:]}
            )
            old_ln += 1
        else:
            text = line[1:] if line.startswith(" ") else line
            diff_rows.append(
                {"type": "ctx", "old_ln": old_ln, "new_ln": new_ln, "text": text}
            )
            old_ln += 1
            new_ln += 1

    return diff_rows


def tool_list_files(workspace: Path, rel_dir: str = ".", max_entries: int = 250) -> Dict[str, Any]:
    """List files and directories under rel_dir recursively (capped for low RAM)."""
    target = safe_resolve(workspace, rel_dir)
    if not target.exists():
        return {"error": f"Directory not found: {rel_dir}"}
    if not target.is_dir():
        return {"error": f"Not a directory: {rel_dir}"}

    entries: List[Dict[str, Any]] = []
    truncated = False

    for root, dirs, files in os.walk(target):
        dirs[:] = sorted([d for d in dirs if d not in IGNORED_DIRS and not d.startswith(".")])
        files = sorted(files)

        root_path = Path(root)
        for d in dirs:
            if len(entries) >= max_entries:
                truncated = True
                break
            entries.append({"path": to_rel_posix(workspace, root_path / d) + "/", "type": "dir"})

        for f in files:
            if len(entries) >= max_entries:
                truncated = True
                break
            fpath = root_path / f
            try:
                size = fpath.stat().st_size
            except OSError:
                size = 0
            entries.append(
                {"path": to_rel_posix(workspace, fpath), "type": "file", "size": size}
            )

        if truncated:
            break

    return {
        "dir": to_rel_posix(workspace, target),
        "entries": entries,
        "truncated": truncated,
    }


def tool_search_files(
    workspace: Path, query: str, rel_dir: str = ".", max_matches: int = 60
) -> Dict[str, Any]:
    """Search for a substring across UTF-8 text files in the workspace."""
    needle = (query or "").strip()
    if not needle:
        return {"error": "Search query cannot be empty."}

    target = safe_resolve(workspace, rel_dir)
    if not target.exists() or not target.is_dir():
        return {"error": f"Directory not found: {rel_dir}"}

    needle_low = needle.lower()
    matches: List[Dict[str, Any]] = []
    truncated = False

    for root, dirs, files in os.walk(target):
        dirs[:] = sorted([d for d in dirs if d not in IGNORED_DIRS and not d.startswith(".")])
        for fname in sorted(files):
            fpath = Path(root) / fname
            try:
                if fpath.stat().st_size > 512 * 1024:
                    continue
                raw = fpath.read_bytes()
            except OSError:
                continue
            if is_binary_bytes(raw):
                continue
            rel = to_rel_posix(workspace, fpath)
            for idx, line in enumerate(raw.decode("utf-8", errors="replace").splitlines(), 1):
                if needle_low in line.lower():
                    matches.append({"path": rel, "line": idx, "text": line.strip()[:180]})
                    if len(matches) >= max_matches:
                        truncated = True
                        break
            if truncated:
                break
        if truncated:
            break

    return {"query": needle, "matches": matches, "truncated": truncated}


def tool_read_file(workspace: Path, rel_path: str, max_chars: int = 50000) -> Dict[str, Any]:
    """Read a text file in the workspace."""
    target = safe_resolve(workspace, rel_path)
    if not target.exists():
        return {"error": f"File not found: {rel_path}"}
    if not target.is_file():
        return {"error": f"Not a file: {rel_path}"}

    raw = target.read_bytes()
    if is_binary_bytes(raw):
        return {"error": f"Cannot read binary file: {rel_path}", "size": len(raw)}

    text = raw.decode("utf-8", errors="replace")
    truncated = len(text) > max_chars
    if truncated:
        text = text[:max_chars] + "\n... [truncated] ..."

    return {
        "path": to_rel_posix(workspace, target),
        "content": text,
        "truncated": truncated,
        "lines": text.count("\n") + 1,
    }


def prepare_write_file(
    workspace: Path, rel_path: str, content: str
) -> Tuple[Path, bool, List[Dict[str, Any]], Optional[str]]:
    """Prepare a write_file operation and compute diff if overwriting."""
    target = safe_resolve(workspace, rel_path)
    if target.exists() and target.is_dir():
        return target, False, [], f"Target path '{rel_path}' is a directory."

    existed = target.exists()
    old_text = ""
    if existed:
        raw = target.read_bytes()
        if is_binary_bytes(raw):
            return target, True, [], f"Refusing to overwrite binary file: {rel_path}"
        old_text = raw.decode("utf-8", errors="replace")
        diff = compute_inline_diff(old_text, content)
    else:
        # Preview first 120 lines of new file as additions
        lines = content.splitlines()[:120]
        diff = [
            {"type": "add", "old_ln": None, "new_ln": idx + 1, "text": line}
            for idx, line in enumerate(lines)
        ]
        if len(content.splitlines()) > 120:
            diff.append(
                {
                    "type": "info",
                    "old_ln": None,
                    "new_ln": None,
                    "text": "... (new file preview truncated) ...",
                }
            )
    return target, existed, diff, None


def prepare_edit_file(
    workspace: Path, rel_path: str, search: str, replace: str
) -> Tuple[Path, Optional[str], List[Dict[str, Any]], Optional[str]]:
    """Prepare a targeted edit_file operation and compute diff."""
    target = safe_resolve(workspace, rel_path)
    if not target.exists():
        return target, None, [], f"File not found: {rel_path}"
    if not target.is_file():
        return target, None, [], f"Not a file: {rel_path}"

    raw = target.read_bytes()
    if is_binary_bytes(raw):
        return target, None, [], f"Cannot edit binary file: {rel_path}"

    old_text = raw.decode("utf-8", errors="replace")
    if not search:
        return target, None, [], "'search' string cannot be empty."

    count = old_text.count(search)
    if count == 0:
        # Try normalized CRLF -> LF fallback match
        norm_old = old_text.replace("\r\n", "\n")
        norm_search = search.replace("\r\n", "\n")
        if norm_old.count(norm_search) == 1:
            new_text = norm_old.replace(norm_search, replace.replace("\r\n", "\n"), 1)
            diff = compute_inline_diff(norm_old, new_text)
            return target, new_text, diff, None
        return target, None, [], f"Search block not found in '{rel_path}'. Read the file first to match exact text."
    if count > 1:
        return target, None, [], f"Search block matched {count} times in '{rel_path}'. Include more surrounding lines to make it unique."

    new_text = old_text.replace(search, replace, 1)
    diff = compute_inline_diff(old_text, new_text)
    return target, new_text, diff, None


async def tool_run_command(
    workspace: Path, cmd: str, timeout_sec: int = 60, max_output_chars: int = 16000
) -> Dict[str, Any]:
    """Execute a shell command asynchronously inside the workspace root."""
    if not cmd or not cmd.strip():
        return {"error": "Command cannot be empty."}

    try:
        proc = await asyncio.create_subprocess_shell(
            cmd,
            cwd=str(workspace.resolve()),
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        try:
            stdout_b, stderr_b = await asyncio.wait_for(proc.communicate(), timeout=timeout_sec)
        except asyncio.TimeoutError:
            proc.kill()
            await proc.wait()
            return {
                "cmd": cmd,
                "exit_code": -1,
                "stdout": "",
                "stderr": f"Command timed out after {timeout_sec}s and was terminated.",
            }

        stdout = stdout_b.decode("utf-8", errors="replace")
        stderr = stderr_b.decode("utf-8", errors="replace")
        if len(stdout) > max_output_chars:
            stdout = stdout[:max_output_chars] + "\n... [stdout truncated] ..."
        if len(stderr) > max_output_chars:
            stderr = stderr[:max_output_chars] + "\n... [stderr truncated] ..."

        return {
            "cmd": cmd,
            "exit_code": proc.returncode,
            "stdout": stdout,
            "stderr": stderr,
        }
    except Exception as exc:
        return {"cmd": cmd, "exit_code": -1, "stdout": "", "stderr": str(exc)}


def _inject_at_mentions(workspace: Path, message: str, explicit_files: List[str]) -> str:
    """Resolve @filename references and explicitly attached files into prompt context."""
    mentioned = set(explicit_files or [])
    for match in re.finditer(r"(?:^|\s)@([A-Za-z0-9_./\\-]+)", message):
        candidate = match.group(1).rstrip(".,;:!?)")
        if candidate:
            mentioned.add(candidate)

    if not mentioned:
        return message

    blocks: List[str] = []
    for rel in sorted(mentioned):
        try:
            res = tool_read_file(workspace, rel, max_chars=24000)
            if "content" in res:
                blocks.append(f"--- Attached File: {res['path']} ---\n{res['content']}\n--- End of {res['path']} ---")
            elif "error" in res:
                blocks.append(f"--- Attached File: {rel} (error: {res['error']}) ---")
        except Exception as exc:
            blocks.append(f"--- Attached File: {rel} (error: {exc}) ---")

    if not blocks:
        return message
    return message + "\n\n[Attached Workspace Context]\n" + "\n\n".join(blocks)


async def _stream_gemini_turn(
    client: httpx.AsyncClient,
    api_key: str,
    model: str,
    contents: List[Dict[str, Any]],
) -> AsyncGenerator[Dict[str, Any], None]:
    """Call Gemini streamGenerateContent?alt=sse and yield parsed candidate chunks or errors."""
    url = f"{GEMINI_API_BASE}/{model}:streamGenerateContent"
    params = {"alt": "sse", "key": api_key}
    payload = {
        "systemInstruction": {"parts": [{"text": SYSTEM_INSTRUCTION}]},
        "contents": contents,
        "tools": [{"functionDeclarations": TOOL_DECLARATIONS}],
        "generationConfig": {"temperature": 0.2},
    }

    try:
        async with client.stream("POST", url, params=params, json=payload, timeout=120.0) as resp:
            if resp.status_code != 200:
                body = await resp.aread()
                err_text = body.decode("utf-8", errors="replace")
                try:
                    err_json = json.loads(err_text)
                    msg = err_json.get("error", {}).get("message", err_text)
                except Exception:
                    msg = err_text
                if resp.status_code in (401, 403):
                    msg = f"Authentication error ({resp.status_code}): Check your Gemini API key. {msg}"
                elif resp.status_code == 429:
                    msg = f"Free-tier rate limit / quota reached (429). Wait a moment or switch model. {msg}"
                yield {"_error": msg}
                return

            async for line in resp.aiter_lines():
                if not line:
                    continue
                if line.startswith("data:"):
                    data_str = line[5:].strip()
                    if not data_str or data_str == "[DONE]":
                        continue
                    try:
                        chunk = json.loads(data_str)
                        yield chunk
                    except json.JSONDecodeError:
                        continue
    except httpx.ConnectError:
        yield {"_error": "Network connection failed. Check your internet connection to reach Google Gemini API."}
    except httpx.TimeoutException:
        yield {"_error": "Gemini API request timed out."}
    except Exception as exc:
        yield {"_error": f"Unexpected Gemini API error: {exc}"}


async def test_gemini_key(api_key: str, model: str = "gemini-2.5-flash") -> Dict[str, Any]:
    """Quickly verify whether a Gemini API key is valid with a tiny 1-token call."""
    key = (api_key or "").strip()
    if not key:
        return {"ok": False, "message": "API key is empty."}
    url = f"{GEMINI_API_BASE}/{model}:generateContent"
    payload = {
        "contents": [{"role": "user", "parts": [{"text": "Reply with OK"}]}],
        "generationConfig": {"maxOutputTokens": 4},
    }
    try:
        async with httpx.AsyncClient() as client:
            resp = await client.post(url, params={"key": key}, json=payload, timeout=15.0)
        if resp.status_code == 200:
            return {"ok": True, "message": f"Connected to {model} successfully!"}
        try:
            msg = resp.json().get("error", {}).get("message", resp.text)
        except Exception:
            msg = resp.text
        return {"ok": False, "message": f"HTTP {resp.status_code}: {msg}"}
    except Exception as exc:
        return {"ok": False, "message": f"Connection error: {exc}"}


async def run_agent_stream(
    workspace: Path,
    api_key: str,
    model: str,
    user_message: str,
    history: List[Dict[str, Any]],
    attached_files: List[str],
    confirm_all_commands: bool = True,
    max_steps: int = 12,
) -> AsyncGenerator[Dict[str, Any], None]:
    """
    Execute the agentic tool-calling loop, yielding SSE event dicts.
    Supports pausing for user Accept/Reject approval on file overwrites, edits, and commands.
    """
    if not api_key:
        yield {
            "type": "error",
            "message": "No Gemini API key configured. Open Settings (gear icon) and paste your free Google AI Studio key.",
        }
        yield {"type": "done", "steps": 0}
        return

    enriched_message = _inject_at_mentions(workspace, user_message, attached_files)

    # Convert simple chat history into Gemini contents format
    contents: List[Dict[str, Any]] = []
    for item in history[-12:]:
        role = "model" if item.get("role") == "model" else "user"
        text = (item.get("text") or "").strip()
        if text:
            contents.append({"role": role, "parts": [{"text": text}]})
    contents.append({"role": "user", "parts": [{"text": enriched_message}]})

    async with httpx.AsyncClient() as client:
        for step in range(1, max_steps + 1):
            model_parts: List[Dict[str, Any]] = []
            function_calls: List[Dict[str, Any]] = []
            last_finish_reason: Optional[str] = None

            async for chunk in _stream_gemini_turn(client, api_key, model, contents):
                if "_error" in chunk:
                    yield {"type": "error", "message": chunk["_error"]}
                    yield {"type": "done", "steps": step}
                    return

                block_reason = (chunk.get("promptFeedback") or {}).get("blockReason")
                if block_reason:
                    yield {"type": "error", "message": f"Request blocked by Gemini safety filter: {block_reason}"}
                    yield {"type": "done", "steps": step}
                    return

                candidates = chunk.get("candidates") or []
                if not candidates:
                    continue
                if candidates[0].get("finishReason"):
                    last_finish_reason = candidates[0]["finishReason"]
                parts = candidates[0].get("content", {}).get("parts") or []
                for part in parts:
                    # Preserve raw part for Gemini 2.5 multi-turn (includes thoughtSignature if present)
                    model_parts.append(part)
                    if "text" in part and part["text"]:
                        if part.get("thought"):
                            yield {"type": "thought_delta", "text": part["text"]}
                        else:
                            yield {"type": "text_delta", "text": part["text"]}
                    if "functionCall" in part:
                        function_calls.append(part["functionCall"])

            if model_parts:
                contents.append({"role": "model", "parts": model_parts})

            if not function_calls:
                if last_finish_reason and last_finish_reason not in ("STOP", "MAX_TOKENS"):
                    yield {
                        "type": "error",
                        "message": f"Model stopped with reason: {last_finish_reason}. Try rephrasing or switching to Gemini 2.5 Flash.",
                    }
                yield {"type": "done", "steps": step}
                return

            # Execute requested tools and collect functionResponse parts
            response_parts: List[Dict[str, Any]] = []

            for fc in function_calls:
                name = fc.get("name", "")
                args = fc.get("args") or {}
                call_id = str(uuid.uuid4())[:8]

                yield {"type": "tool_start", "call_id": call_id, "name": name, "args": args}

                result: Dict[str, Any] = {}
                file_changed: Optional[str] = None

                try:
                    if name == "list_files":
                        result = tool_list_files(workspace, str(args.get("dir", ".")))

                    elif name == "search_files":
                        result = tool_search_files(
                            workspace, str(args.get("query", "")), str(args.get("dir", "."))
                        )

                    elif name == "read_file":
                        result = tool_read_file(workspace, str(args.get("path", "")))

                    elif name == "write_file":
                        rel_path = str(args.get("path", ""))
                        content = str(args.get("content", ""))
                        target, existed, diff, err = prepare_write_file(workspace, rel_path, content)
                        if err:
                            result = {"error": err}
                        else:
                            # Require Accept/Reject when overwriting an existing file
                            approved = True
                            if existed:
                                approval_id = str(uuid.uuid4())
                                pending = PendingApproval(approval_id, "write_file", f"Overwrite {rel_path}")
                                PENDING_APPROVALS[approval_id] = pending
                                yield {
                                    "type": "approval_required",
                                    "approval_id": approval_id,
                                    "call_id": call_id,
                                    "tool": "write_file",
                                    "path": to_rel_posix(workspace, target),
                                    "is_new_file": False,
                                    "is_destructive": True,
                                    "diff": diff,
                                }
                                try:
                                    await asyncio.wait_for(pending.event.wait(), timeout=600)
                                    approved = bool(pending.approved)
                                except asyncio.TimeoutError:
                                    approved = False
                                finally:
                                    PENDING_APPROVALS.pop(approval_id, None)

                            if approved:
                                target.parent.mkdir(parents=True, exist_ok=True)
                                target.write_bytes(content.encode("utf-8"))
                                rel_posix = to_rel_posix(workspace, target)
                                file_changed = rel_posix
                                result = {
                                    "status": "ok",
                                    "path": rel_posix,
                                    "action": "overwritten" if existed else "created",
                                    "bytes": len(content.encode("utf-8")),
                                }
                            else:
                                result = {"rejected": True, "message": f"User rejected overwriting '{rel_path}'."}

                    elif name == "edit_file":
                        rel_path = str(args.get("path", ""))
                        search = str(args.get("search", ""))
                        replace = str(args.get("replace", ""))
                        target, new_text, diff, err = prepare_edit_file(workspace, rel_path, search, replace)
                        if err or new_text is None:
                            result = {"error": err or "Edit failed."}
                        else:
                            approval_id = str(uuid.uuid4())
                            rel_posix = to_rel_posix(workspace, target)
                            pending = PendingApproval(approval_id, "edit_file", f"Edit {rel_posix}")
                            PENDING_APPROVALS[approval_id] = pending
                            yield {
                                "type": "approval_required",
                                "approval_id": approval_id,
                                "call_id": call_id,
                                "tool": "edit_file",
                                "path": rel_posix,
                                "is_new_file": False,
                                "is_destructive": False,
                                "diff": diff,
                            }
                            try:
                                await asyncio.wait_for(pending.event.wait(), timeout=600)
                                approved = bool(pending.approved)
                            except asyncio.TimeoutError:
                                approved = False
                            finally:
                                PENDING_APPROVALS.pop(approval_id, None)

                            if approved:
                                target.write_bytes(new_text.encode("utf-8"))
                                file_changed = rel_posix
                                result = {"status": "ok", "path": rel_posix, "action": "edited"}
                            else:
                                result = {"rejected": True, "message": f"User rejected editing '{rel_posix}'."}

                    elif name == "run_command":
                        cmd = str(args.get("cmd", ""))
                        destructive = is_destructive_command(cmd)
                        needs_approval = destructive or confirm_all_commands
                        approved = True
                        if needs_approval:
                            approval_id = str(uuid.uuid4())
                            pending = PendingApproval(approval_id, "run_command", cmd)
                            PENDING_APPROVALS[approval_id] = pending
                            yield {
                                "type": "approval_required",
                                "approval_id": approval_id,
                                "call_id": call_id,
                                "tool": "run_command",
                                "cmd": cmd,
                                "is_destructive": destructive,
                                "diff": [],
                            }
                            try:
                                await asyncio.wait_for(pending.event.wait(), timeout=600)
                                approved = bool(pending.approved)
                            except asyncio.TimeoutError:
                                approved = False
                            finally:
                                PENDING_APPROVALS.pop(approval_id, None)

                        if approved:
                            result = await tool_run_command(workspace, cmd)
                        else:
                            result = {"rejected": True, "message": f"User rejected running command: {cmd}"}

                    else:
                        result = {"error": f"Unknown tool: {name}"}

                except Exception as exc:
                    result = {"error": str(exc)}

                yield {
                    "type": "tool_result",
                    "call_id": call_id,
                    "name": name,
                    "result": result,
                    "file_changed": file_changed,
                }

                response_parts.append(
                    {
                        "functionResponse": {
                            "name": name,
                            "response": result,
                        }
                    }
                )

            contents.append({"role": "user", "parts": response_parts})

        yield {
            "type": "text_delta",
            "text": "\n\n*(Reached maximum tool steps for this turn. Ask me to continue if needed.)*",
        }
        yield {"type": "done", "steps": max_steps}
