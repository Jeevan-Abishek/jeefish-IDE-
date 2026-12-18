# Mini Antigravity IDE

An ultra-lightweight, zero-cost, browser-based **Agentic AI IDE** built specifically for low-end Windows laptops (e.g., Intel Pentium A1018, 2GB RAM, Windows 7 / Windows 10 Lite x64).

- **No Electron, No Node.js, No Build Step:** Single Python FastAPI backend (`~20–40 MB` RAM) + pure HTML/CSS/JS frontend served on `http://localhost:8000`.
- **100% Free AI:** Uses the free-tier Google Gemini REST API with your personal Google AI Studio key.
- **Full Agentic Workflow:** `list_files`, `read_file`, `write_file`, `edit_file`, and `run_command` with **inline Diff Accept/Reject approval**, `@filename` context injection, CodeMirror 6 (with automatic offline syntax-highlighted fallback), and a real-time SSE integrated terminal.

---

## Quick Setup (Windows 7 / Windows 10 Lite / 11)

1. **Install Python:**
   - **Windows 10 / 11:** Install Python 3.10+ from [python.org](https://www.python.org/downloads/) (check **"Add Python to PATH"**).
   - **Windows 7:** Install **Python 3.8.10 (x64)** from [python.org/downloads/release/python-3810/](https://www.python.org/downloads/release/python-3810/) (check **"Add Python to PATH"**).

2. **Get a Free Gemini API Key:**
   - Visit [Google AI Studio](https://aistudio.google.com/apikey) and create a free API key.
   - Either paste it directly inside the IDE (**API Key** button in the top-right bar, stored in browser `localStorage`), **or** copy `.env.example` to `.env` and set `GEMINI_API_KEY=...`.

3. **Launch Mini Antigravity:**
   - Double-click **`start.bat`**.
   - On the first run, it automatically creates a `.venv` and installs the 5 lightweight packages from `requirements.txt` (`fastapi`, `uvicorn`, `pydantic`, `python-dotenv`, `httpx`).
   - Your default browser will open `http://127.0.0.1:8000`.

---

## Manual Setup (Alternative)

```bat
cd mini-antigravity
python -m venv .venv
.venv\Scripts\activate
pip install --no-cache-dir -r requirements.txt
python -m uvicorn app:app --host 127.0.0.1 --port 8000
```

Then open `http://127.0.0.1:8000` in Chrome, Edge, or Firefox.

---

## Features & Shortcuts

- **Open Any Folder:** Click the folder button in the top bar to browse Windows drives (`C:\`, `D:\`, etc.) or paste a path.
- **Code Editor:** Multi-tab Dark+ CodeMirror 6 loaded from CDN; automatically falls back to a built-in syntax-highlighted line-numbered editor if offline.
  - `Ctrl+S` — Save active file
  - `Ctrl+`` — Toggle bottom terminal
- **Agentic AI & Diff Approval:**
  - Type `@` in the chat input to attach workspace files directly.
  - Overwriting existing files, targeted `edit_file` patches, and destructive (or all) shell commands pause for your **Accept / Reject** review with an inline diff.
- **Integrated Terminal:** Real-time streaming command output with quick buttons (`git status`, `git push`, `python file`, `pip list`) and command history (`↑`/`↓`).
