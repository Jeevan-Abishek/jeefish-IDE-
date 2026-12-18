"""
Jeefish IDE — Lightweight FastAPI Backend (app.py)
Serves the 3-pane browser IDE, workspace file operations, real-time SSE terminal,
and Gemini agentic tool-calling loop with diff approval.
Designed for <50MB RAM on Windows 7 / 10 Lite / 11.
"""

import asyncio
import ctypes
import json
import os
import shutil
import string
import sys
import uuid
from pathlib import Path
from typing import Any, AsyncGenerator, Dict, List, Optional

from dotenv import load_dotenv
from fastapi import FastAPI, Header, HTTPException, Query, Request, Response
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from agent import (
    IGNORED_DIRS,
    PENDING_APPROVALS,
    is_binary_bytes,
    run_agent_stream,
    safe_resolve,
    test_gemini_key,
    to_rel_posix,
)

BASE_DIR = Path(__file__).resolve().parent
STATIC_DIR = BASE_DIR / "static"

load_dotenv(BASE_DIR / ".env")

DEFAULT_MODEL = os.getenv("GEMINI_MODEL", "gemini-2.5-flash")
AVAILABLE_MODELS = [
    {"id": "gemini-2.5-flash", "label": "Gemini 2.5 Flash (Recommended)"},
    {"id": "gemini-2.5-flash-lite", "label": "Gemini 2.5 Flash-Lite (Fastest)"},
    {"id": "gemini-2.0-flash", "label": "Gemini 2.0 Flash"},
    {"id": "gemini-2.5-pro", "label": "Gemini 2.5 Pro (Complex Tasks)"},
]

# Active workspace defaults to configured WORKSPACE_DIR, parent dir, or current dir
_initial_ws = os.getenv("WORKSPACE_DIR", "").strip()
if _initial_ws and Path(_initial_ws).is_dir():
    ACTIVE_WORKSPACE = Path(_initial_ws).resolve()
else:
    ACTIVE_WORKSPACE = BASE_DIR.resolve()

# Active terminal processes keyed by term_id for cancellation
ACTIVE_TERMINALS: Dict[str, asyncio.subprocess.Process] = {}

app = FastAPI(title="Jeefish IDE", version="1.0.0")
app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")


@app.middleware("http")
async def no_cache_static(request: Request, call_next: Any) -> Response:
    resp = await call_next(request)
    if request.url.path.startswith("/static/"):
        resp.headers["Cache-Control"] = "no-store"
    return resp


def _get_process_rss_mb() -> float:
    """Return current Python backend RSS memory in MB with zero external deps."""
    if sys.platform == "win32":
        try:
            class PROCESS_MEMORY_COUNTERS(ctypes.Structure):
                _fields_ = [
                    ("cb", ctypes.c_ulong),
                    ("PageFaultCount", ctypes.c_ulong),
                    ("PeakWorkingSetSize", ctypes.c_size_t),
                    ("WorkingSetSize", ctypes.c_size_t),
                    ("QuotaPeakPagedPoolUsage", ctypes.c_size_t),
                    ("QuotaPagedPoolUsage", ctypes.c_size_t),
                    ("QuotaPeakNonPagedPoolUsage", ctypes.c_size_t),
                    ("QuotaNonPagedPoolUsage", ctypes.c_size_t),
                    ("PagefileUsage", ctypes.c_size_t),
                    ("PeakPagefileUsage", ctypes.c_size_t),
                ]

            counters = PROCESS_MEMORY_COUNTERS()
            counters.cb = ctypes.sizeof(PROCESS_MEMORY_COUNTERS)
            kernel32 = ctypes.windll.kernel32
            kernel32.GetCurrentProcess.restype = ctypes.c_void_p
            handle = ctypes.c_void_p(kernel32.GetCurrentProcess())
            get_mem = getattr(kernel32, "K32GetProcessMemoryInfo", None)
            if get_mem is None:
                get_mem = ctypes.windll.psapi.GetProcessMemoryInfo
            get_mem.argtypes = [ctypes.c_void_p, ctypes.POINTER(PROCESS_MEMORY_COUNTERS), ctypes.c_ulong]
            get_mem.restype = ctypes.c_bool
            if get_mem(handle, ctypes.byref(counters), counters.cb):
                return round(counters.WorkingSetSize / (1024 * 1024), 1)
        except Exception:
            return 0.0
    else:
        try:
            with open("/proc/self/statm", "r", encoding="utf-8") as fh:
                pages = int(fh.read().split()[1])
            return round((pages * os.sysconf("SC_PAGE_SIZE")) / (1024 * 1024), 1)
        except Exception:
            return 0.0
    return 0.0


def _list_windows_drives() -> List[str]:
    """Enumerate available drive roots on Windows without extra packages."""
    if sys.platform != "win32":
        return ["/"]
    drives: List[str] = []
    try:
        bitmask = ctypes.windll.kernel32.GetLogicalDrives()
        for idx, letter in enumerate(string.ascii_uppercase):
            if bitmask & (1 << idx):
                drives.append(f"{letter}:\\")
    except Exception:
        for letter in string.ascii_uppercase:
            root = f"{letter}:\\"
            if os.path.exists(root):
                drives.append(root)
    return drives or ["C:\\"]


def _build_tree(
    workspace: Path, current: Path, flat_files: List[str], max_nodes: int = 1000
) -> List[Dict[str, Any]]:
    """Build lightweight recursive file tree for sidebar + flat file list for @mentions."""
    items: List[Dict[str, Any]] = []
    try:
        entries = sorted(
            os.scandir(current),
            key=lambda e: (not e.is_dir(follow_symlinks=False), e.name.lower()),
        )
    except OSError:
        return items

    for entry in entries:
        if len(flat_files) >= max_nodes:
            break
        name = entry.name
        is_dir = entry.is_dir(follow_symlinks=False)
        if is_dir and (name in IGNORED_DIRS or name.startswith(".git")):
            continue

        entry_path = Path(entry.path)
        rel = to_rel_posix(workspace, entry_path)
        if is_dir:
            children = _build_tree(workspace, entry_path, flat_files, max_nodes)
            items.append(
                {
                    "name": name,
                    "path": rel,
                    "type": "dir",
                    "children": children,
                }
            )
        else:
            flat_files.append(rel)
            items.append({"name": name, "path": rel, "type": "file"})

    return items


def _sse_line(payload: Dict[str, Any]) -> str:
    return f"data: {json.dumps(payload, ensure_ascii=False)}\n\n"


# --- Request Models ---


class WorkspaceSelectReq(BaseModel):
    path: str


class WorkspaceMkdirReq(BaseModel):
    parent: str
    name: str


class FileSaveReq(BaseModel):
    path: str
    content: str


class FileCreateReq(BaseModel):
    path: str
    type: str = "file"  # "file" or "dir"


class FileRenameReq(BaseModel):
    old_path: str
    new_path: str


class FileDeleteReq(BaseModel):
    path: str


class ChatMessageItem(BaseModel):
    role: str
    text: str


class AgentChatReq(BaseModel):
    message: str
    model: Optional[str] = None
    history: List[ChatMessageItem] = []
    attached_files: List[str] = []
    confirm_all_commands: bool = True


class AgentApproveReq(BaseModel):
    approval_id: str
    approved: bool


class TerminalRunReq(BaseModel):
    cmd: str
    term_id: Optional[str] = None


class TerminalKillReq(BaseModel):
    term_id: str


# --- Core Routes ---


@app.get("/")
async def serve_index() -> FileResponse:
    return FileResponse(
        str(STATIC_DIR / "index.html"),
        headers={"Cache-Control": "no-store"},
    )


@app.get("/favicon.ico")
async def favicon() -> Response:
    return Response(status_code=204)


@app.get("/api/config")
async def get_config() -> JSONResponse:
    env_key = os.getenv("GEMINI_API_KEY", "").strip()
    return JSONResponse(
        {
            "workspace": str(ACTIVE_WORKSPACE),
            "workspace_name": ACTIVE_WORKSPACE.name or str(ACTIVE_WORKSPACE),
            "has_env_key": bool(env_key),
            "default_model": DEFAULT_MODEL,
            "models": AVAILABLE_MODELS,
            "rss_mb": _get_process_rss_mb(),
        }
    )


# --- Workspace Routes ---


@app.get("/api/workspace/browse")
async def browse_folders(path: Optional[str] = Query(default=None)) -> JSONResponse:
    target_str = (path or "").strip()
    if not target_str:
        target = ACTIVE_WORKSPACE
    else:
        target = Path(target_str).expanduser()

    if not target.exists() or not target.is_dir():
        target = ACTIVE_WORKSPACE

    resolved = target.resolve()
    parent = str(resolved.parent) if resolved.parent != resolved else ""

    dirs: List[Dict[str, str]] = []
    try:
        for entry in sorted(os.scandir(resolved), key=lambda e: e.name.lower()):
            if entry.is_dir(follow_symlinks=False) and not entry.name.startswith("$"):
                dirs.append({"name": entry.name, "path": entry.path})
    except PermissionError:
        pass
    except OSError as exc:
        raise HTTPException(status_code=400, detail=str(exc))

    return JSONResponse(
        {
            "current": str(resolved),
            "parent": parent,
            "drives": _list_windows_drives(),
            "dirs": dirs[:200],
        }
    )


@app.post("/api/workspace/select")
async def select_workspace(req: WorkspaceSelectReq) -> JSONResponse:
    global ACTIVE_WORKSPACE
    candidate = Path(req.path.strip()).expanduser()
    if not candidate.exists() or not candidate.is_dir():
        raise HTTPException(status_code=400, detail=f"Folder does not exist: {req.path}")
    ACTIVE_WORKSPACE = candidate.resolve()
    return JSONResponse(
        {
            "workspace": str(ACTIVE_WORKSPACE),
            "workspace_name": ACTIVE_WORKSPACE.name or str(ACTIVE_WORKSPACE),
        }
    )


@app.post("/api/workspace/mkdir")
async def create_workspace_folder(req: WorkspaceMkdirReq) -> JSONResponse:
    parent = Path(req.parent.strip()).expanduser()
    name = req.name.strip()
    if not name or any(sep in name for sep in ("/", "\\", "..")):
        raise HTTPException(status_code=400, detail="Invalid folder name.")
    if not parent.exists() or not parent.is_dir():
        raise HTTPException(status_code=400, detail=f"Parent folder does not exist: {req.parent}")
    target = (parent / name).resolve()
    target.mkdir(parents=True, exist_ok=True)
    return JSONResponse({"status": "ok", "path": str(target)})


@app.get("/preview/{file_path:path}")
async def preview_workspace_file(file_path: str) -> FileResponse:
    try:
        target = safe_resolve(ACTIVE_WORKSPACE, file_path)
    except ValueError as exc:
        raise HTTPException(status_code=403, detail=str(exc))
    if not target.exists() or not target.is_file():
        raise HTTPException(status_code=404, detail=f"File not found: {file_path}")
    return FileResponse(str(target), headers={"Cache-Control": "no-store"})


# --- File Explorer & Editor Routes ---


@app.get("/api/files/tree")
async def get_file_tree() -> JSONResponse:
    flat_files: List[str] = []
    tree = _build_tree(ACTIVE_WORKSPACE, ACTIVE_WORKSPACE, flat_files)
    return JSONResponse(
        {
            "workspace": str(ACTIVE_WORKSPACE),
            "workspace_name": ACTIVE_WORKSPACE.name or str(ACTIVE_WORKSPACE),
            "tree": tree,
            "files": flat_files,
        }
    )


@app.get("/api/files/read")
async def read_file(path: str = Query(...)) -> JSONResponse:
    try:
        target = safe_resolve(ACTIVE_WORKSPACE, path)
    except ValueError as exc:
        raise HTTPException(status_code=403, detail=str(exc))

    if not target.exists() or not target.is_file():
        raise HTTPException(status_code=404, detail=f"File not found: {path}")

    raw = target.read_bytes()
    if len(raw) > 2 * 1024 * 1024:
        raise HTTPException(status_code=413, detail="File exceeds 2MB lightweight editor limit.")
    if is_binary_bytes(raw):
        raise HTTPException(status_code=415, detail="Binary files cannot be opened in the text editor.")

    content = raw.decode("utf-8", errors="replace")
    return JSONResponse(
        {
            "path": to_rel_posix(ACTIVE_WORKSPACE, target),
            "name": target.name,
            "content": content,
        }
    )


@app.post("/api/files/save")
async def save_file(req: FileSaveReq) -> JSONResponse:
    try:
        target = safe_resolve(ACTIVE_WORKSPACE, req.path)
    except ValueError as exc:
        raise HTTPException(status_code=403, detail=str(exc))

    if target.exists() and target.is_dir():
        raise HTTPException(status_code=400, detail="Cannot overwrite a directory.")

    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(req.content.encode("utf-8"))
    return JSONResponse(
        {"status": "ok", "path": to_rel_posix(ACTIVE_WORKSPACE, target)}
    )


@app.post("/api/files/create")
async def create_file_or_dir(req: FileCreateReq) -> JSONResponse:
    try:
        target = safe_resolve(ACTIVE_WORKSPACE, req.path)
    except ValueError as exc:
        raise HTTPException(status_code=403, detail=str(exc))

    if target.exists():
        raise HTTPException(status_code=409, detail=f"Already exists: {req.path}")

    if req.type == "dir":
        target.mkdir(parents=True, exist_ok=True)
    else:
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text("", encoding="utf-8")

    return JSONResponse(
        {
            "status": "ok",
            "path": to_rel_posix(ACTIVE_WORKSPACE, target),
            "type": req.type,
        }
    )


@app.post("/api/files/rename")
async def rename_file_or_dir(req: FileRenameReq) -> JSONResponse:
    try:
        src = safe_resolve(ACTIVE_WORKSPACE, req.old_path)
        dst = safe_resolve(ACTIVE_WORKSPACE, req.new_path)
    except ValueError as exc:
        raise HTTPException(status_code=403, detail=str(exc))

    if not src.exists():
        raise HTTPException(status_code=404, detail=f"Not found: {req.old_path}")
    if dst.exists():
        raise HTTPException(status_code=409, detail=f"Target already exists: {req.new_path}")

    dst.parent.mkdir(parents=True, exist_ok=True)
    src.rename(dst)
    return JSONResponse(
        {
            "status": "ok",
            "old_path": req.old_path,
            "new_path": to_rel_posix(ACTIVE_WORKSPACE, dst),
        }
    )


@app.post("/api/files/delete")
async def delete_file_or_dir(req: FileDeleteReq) -> JSONResponse:
    try:
        target = safe_resolve(ACTIVE_WORKSPACE, req.path)
    except ValueError as exc:
        raise HTTPException(status_code=403, detail=str(exc))

    if target == ACTIVE_WORKSPACE.resolve():
        raise HTTPException(status_code=400, detail="Cannot delete workspace root.")
    if not target.exists():
        raise HTTPException(status_code=404, detail=f"Not found: {req.path}")

    if target.is_dir():
        shutil.rmtree(target)
    else:
        target.unlink()

    return JSONResponse({"status": "ok", "path": req.path})


# --- Agentic AI Routes ---


@app.post("/api/agent/chat")
async def agent_chat(
    req: AgentChatReq,
    x_gemini_key: Optional[str] = Header(default=None, alias="X-Gemini-Key"),
) -> StreamingResponse:
    api_key = (x_gemini_key or "").strip() or os.getenv("GEMINI_API_KEY", "").strip()
    model = (req.model or DEFAULT_MODEL).strip() or DEFAULT_MODEL
    history = [{"role": m.role, "text": m.text} for m in req.history]

    async def event_stream() -> AsyncGenerator[str, None]:
        async for event in run_agent_stream(
            workspace=ACTIVE_WORKSPACE,
            api_key=api_key,
            model=model,
            user_message=req.message,
            history=history,
            attached_files=req.attached_files,
            confirm_all_commands=req.confirm_all_commands,
        ):
            yield _sse_line(event)

    return StreamingResponse(
        event_stream(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "X-Accel-Buffering": "no",
        },
    )


@app.post("/api/agent/test-key")
async def agent_test_key(
    model: Optional[str] = Query(default=None),
    x_gemini_key: Optional[str] = Header(default=None, alias="X-Gemini-Key"),
) -> JSONResponse:
    api_key = (x_gemini_key or "").strip() or os.getenv("GEMINI_API_KEY", "").strip()
    result = await test_gemini_key(api_key, (model or DEFAULT_MODEL).strip() or DEFAULT_MODEL)
    return JSONResponse(result)


@app.post("/api/agent/approve")
async def agent_approve(req: AgentApproveReq) -> JSONResponse:
    pending = PENDING_APPROVALS.get(req.approval_id)
    if not pending:
        raise HTTPException(
            status_code=404,
            detail="Approval request expired or not found.",
        )
    pending.resolve(req.approved)
    return JSONResponse({"status": "ok", "approval_id": req.approval_id, "approved": req.approved})


# --- Integrated Terminal SSE Routes ---


@app.post("/api/terminal/run")
async def terminal_run(req: TerminalRunReq) -> StreamingResponse:
    cmd = (req.cmd or "").strip()
    term_id = req.term_id or str(uuid.uuid4())[:8]

    async def term_stream() -> AsyncGenerator[str, None]:
        if not cmd:
            yield _sse_line({"type": "stderr", "text": "Empty command."})
            yield _sse_line({"type": "exit", "code": 1, "term_id": term_id})
            return

        yield _sse_line({"type": "start", "term_id": term_id, "cmd": cmd, "cwd": str(ACTIVE_WORKSPACE)})

        try:
            proc = await asyncio.create_subprocess_shell(
                cmd,
                cwd=str(ACTIVE_WORKSPACE),
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
            )
            ACTIVE_TERMINALS[term_id] = proc
            queue: asyncio.Queue = asyncio.Queue()

            async def _pump(stream: Optional[asyncio.StreamReader], stream_type: str) -> None:
                if stream is None:
                    return
                while True:
                    line = await stream.readline()
                    if not line:
                        break
                    text = line.decode("utf-8", errors="replace").rstrip("\r\n")
                    await queue.put({"type": stream_type, "text": text})

            t_out = asyncio.create_task(_pump(proc.stdout, "stdout"))
            t_err = asyncio.create_task(_pump(proc.stderr, "stderr"))

            async def _wait_both() -> None:
                await asyncio.gather(t_out, t_err)
                await queue.put(None)

            waiter = asyncio.create_task(_wait_both())

            while True:
                item = await queue.get()
                if item is None:
                    break
                yield _sse_line(item)

            await waiter
            code = await proc.wait()
            yield _sse_line({"type": "exit", "code": code, "term_id": term_id})

        except asyncio.CancelledError:
            proc_ref = ACTIVE_TERMINALS.get(term_id)
            if proc_ref and proc_ref.returncode is None:
                proc_ref.kill()
            raise
        except Exception as exc:
            yield _sse_line({"type": "stderr", "text": f"Terminal error: {exc}"})
            yield _sse_line({"type": "exit", "code": -1, "term_id": term_id})
        finally:
            ACTIVE_TERMINALS.pop(term_id, None)

    return StreamingResponse(
        term_stream(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


@app.post("/api/terminal/kill")
async def terminal_kill(req: TerminalKillReq) -> JSONResponse:
    proc = ACTIVE_TERMINALS.get(req.term_id)
    if not proc or proc.returncode is not None:
        return JSONResponse({"status": "not_running", "term_id": req.term_id})
    try:
        proc.terminate()
        try:
            await asyncio.wait_for(proc.wait(), timeout=2.0)
        except asyncio.TimeoutError:
            proc.kill()
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc))
    return JSONResponse({"status": "killed", "term_id": req.term_id})
