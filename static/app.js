/* Jeefish IDE — Frontend Controller (Pure ES Module, Zero Build) */

const STORAGE_KEY_API = "mini_ag_gemini_key";
const STORAGE_KEY_RECENT = "mini_ag_recent_workspaces";
const STORAGE_KEY_MODEL = "mini_ag_model";

const state = {
  workspace: "",
  hasEnvKey: false,
  flatFiles: [],
  expandedDirs: new Set(["."]),
  tabs: [], // { path, name, content, savedContent, dirty }
  activePath: null,
  attachedFiles: [],
  chatHistory: [], // { role: 'user'|'model', text }
  agentAbort: null,
  termAbort: null,
  activeTermId: null,
  termHistory: [],
  termHistIdx: -1,
  atMatches: [],
  atSelectedIdx: 0,
  atTriggerStart: -1,
  cmReady: false,
  cmInstance: null,
  suppressEditorChange: false,
};

const $ = (id) => document.getElementById(id);

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function getApiKey() {
  return (localStorage.getItem(STORAGE_KEY_API) || "").trim();
}

function getFileExt(name) {
  const idx = name.lastIndexOf(".");
  return idx > 0 ? name.slice(idx + 1).toLowerCase() : "";
}

function getLangLabel(path) {
  const ext = getFileExt(path || "");
  const map = {
    py: "Python",
    js: "JavaScript",
    mjs: "JavaScript",
    ts: "TypeScript",
    html: "HTML",
    htm: "HTML",
    css: "CSS",
    json: "JSON",
    md: "Markdown",
    bat: "Batch",
    sh: "Shell",
    yml: "YAML",
    yaml: "YAML",
  };
  return map[ext] || "Plain Text";
}

function apiHeaders(extra = {}) {
  const headers = { ...extra };
  const key = getApiKey();
  if (key) headers["X-Gemini-Key"] = key;
  return headers;
}

async function apiJson(url, options = {}) {
  const resp = await fetch(url, {
    ...options,
    headers: apiHeaders(options.headers || {}),
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    throw new Error(data.detail || data.error || `HTTP ${resp.status}`);
  }
  return data;
}

/* ---------------- CodeMirror 5 CDN Loader + Offline Fallback ---------------- */

function loadStylesheet(href) {
  return new Promise((resolve, reject) => {
    const link = document.createElement("link");
    link.rel = "stylesheet";
    link.href = href;
    link.onload = resolve;
    link.onerror = () => reject(new Error(`Failed CSS: ${href}`));
    document.head.appendChild(link);
  });
}

function loadScript(src, timeoutMs = 6000) {
  return new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = src;
    script.async = true;
    const timer = setTimeout(() => {
      script.remove();
      reject(new Error(`Timeout: ${src}`));
    }, timeoutMs);
    script.onload = () => {
      clearTimeout(timer);
      resolve();
    };
    script.onerror = () => {
      clearTimeout(timer);
      script.remove();
      reject(new Error(`Failed JS: ${src}`));
    };
    document.head.appendChild(script);
  });
}

async function initEditorEngine() {
  const indicator = $("editor-mode-indicator");
  const cdns = [
    "https://cdn.jsdelivr.net/npm/codemirror@5.65.16",
    "https://unpkg.com/codemirror@5.65.16",
  ];

  for (const base of cdns) {
    try {
      await Promise.all([
        loadStylesheet(`${base}/lib/codemirror.min.css`),
        loadStylesheet(`${base}/theme/material-darker.min.css`),
        loadScript(`${base}/lib/codemirror.min.js`),
      ]);
      if (!window.CodeMirror) continue;

      await Promise.all([
        loadScript(`${base}/mode/python/python.js`).catch(() => null),
        loadScript(`${base}/mode/javascript/javascript.js`).catch(() => null),
        loadScript(`${base}/mode/xml/xml.js`).catch(() => null),
        loadScript(`${base}/mode/css/css.js`).catch(() => null),
        loadScript(`${base}/mode/markdown/markdown.js`).catch(() => null),
      ]);
      await loadScript(`${base}/mode/htmlmixed/htmlmixed.js`).catch(() => null);

      state.cmReady = true;
      indicator.textContent = "Editor: Ready";
      if (state.activePath) {
        renderActiveEditor();
      }
      return;
    } catch (err) {
      console.warn(`CodeMirror load attempt failed (${base}):`, err.message);
    }
  }

  state.cmReady = false;
  indicator.textContent = "Editor: Offline Mode";
}

function getCmMode(path) {
  const ext = getFileExt(path || "");
  const map = {
    py: "python",
    js: "javascript",
    mjs: "javascript",
    ts: { name: "javascript", typescript: true },
    json: { name: "javascript", json: true },
    html: "htmlmixed",
    htm: "htmlmixed",
    css: "css",
    md: "markdown",
    xml: "xml",
  };
  return map[ext] || null;
}

function updatePreviewButton() {
  const btn = $("btn-preview-html");
  if (!btn) return;
  const activeHtml = state.activePath && /\.(html|htm)$/i.test(state.activePath);
  const anyHtml = state.flatFiles.find((f) => /(^|\/)index\.html$/i.test(f)) ||
                  state.flatFiles.find((f) => /\.(html|htm)$/i.test(f));
  const target = activeHtml ? state.activePath : anyHtml;
  if (target) {
    btn.dataset.previewPath = target;
    btn.title = `Preview ${target} in browser`;
    btn.classList.remove("hidden");
  } else {
    btn.classList.add("hidden");
  }
}

function renderActiveEditor() {
  const welcome = $("welcome-screen");
  const cmHost = $("cm-host");
  const fbHost = $("fallback-editor");
  const tab = state.tabs.find((t) => t.path === state.activePath);
  updatePreviewButton();

  if (!tab) {
    welcome.classList.remove("hidden");
    cmHost.classList.add("hidden");
    fbHost.classList.add("hidden");
    $("status-file").textContent = "No file open";
    $("status-lang").textContent = "Plain Text";
    $("status-cursor").textContent = "Ln 1, Col 1";
    return;
  }

  welcome.classList.add("hidden");
  $("status-file").textContent = tab.path + (tab.dirty ? " (unsaved)" : "");
  $("status-lang").textContent = getLangLabel(tab.path);

  if (state.cmReady && window.CodeMirror) {
    fbHost.classList.add("hidden");
    cmHost.classList.remove("hidden");
    mountOrUpdateCodeMirror(tab);
  } else {
    cmHost.classList.add("hidden");
    fbHost.classList.remove("hidden");
    updateFallbackEditor(tab.content);
  }
}

function mountOrUpdateCodeMirror(tab) {
  const host = $("cm-host");

  if (!state.cmInstance) {
    state.cmInstance = window.CodeMirror(host, {
      value: "",
      theme: "material-darker",
      lineNumbers: true,
      indentUnit: 4,
      tabSize: 4,
      indentWithTabs: false,
      extraKeys: {
        "Ctrl-S": () => saveActiveFile(),
        "Cmd-S": () => saveActiveFile(),
        Tab: (cm) => {
          if (cm.somethingSelected()) {
            cm.indentSelection("add");
          } else {
            cm.replaceSelection("    ", "end");
          }
        },
      },
    });

    state.cmInstance.on("change", (cm) => {
      if (state.suppressEditorChange) return;
      const currentTab = state.tabs.find((t) => t.path === state.activePath);
      if (currentTab) {
        currentTab.content = cm.getValue();
        currentTab.dirty = currentTab.content !== currentTab.savedContent;
        renderTabs();
        $("status-file").textContent =
          currentTab.path + (currentTab.dirty ? " (unsaved)" : "");
      }
    });

    state.cmInstance.on("cursorActivity", (cm) => {
      const cur = cm.getCursor();
      $("status-cursor").textContent = `Ln ${cur.line + 1}, Col ${cur.ch + 1}`;
    });
  }

  const mode = getCmMode(tab.path);
  if (!tab.cmDoc) {
    tab.cmDoc = window.CodeMirror.Doc(tab.content, mode);
  } else {
    if (tab.cmDoc.getValue() !== tab.content) {
      state.suppressEditorChange = true;
      tab.cmDoc.setValue(tab.content);
      state.suppressEditorChange = false;
    }
    tab.cmDoc.setOption("mode", mode);
  }

  state.suppressEditorChange = true;
  if (state.cmInstance.getDoc() !== tab.cmDoc) {
    state.cmInstance.swapDoc(tab.cmDoc);
  }
  state.suppressEditorChange = false;

  setTimeout(() => {
    if (state.cmInstance) {
      state.cmInstance.refresh();
      state.cmInstance.focus();
    }
  }, 0);
}

/* Lightweight Offline Syntax-Highlighted Fallback Editor */

function highlightOfflineCode(text) {
  let escaped = escapeHtml(text);
  // Highlight comments (# ... or // ...)
  escaped = escaped.replace(/(^|\s)(#[^\n]*|\/\/[^\n]*)/gm, '$1<span class="hl-com">$2</span>');
  // Strings
  escaped = escaped.replace(/(&quot;[^&]*?&quot;|'[^'\n]*?')/g, '<span class="hl-str">$1</span>');
  // Numbers
  escaped = escaped.replace(/\b(\d+(?:\.\d+)?)\b/g, '<span class="hl-num">$1</span>');
  // Keywords
  escaped = escaped.replace(
    /\b(def|class|return|import|from|as|if|elif|else|for|while|try|except|finally|with|async|await|function|const|let|var|true|false|null|None|True|False)\b/g,
    '<span class="hl-kw">$1</span>'
  );
  return escaped + "\n";
}

function updateFallbackEditor(content) {
  const ta = $("fallback-textarea");
  const hl = $("fallback-highlight");
  const gutter = $("fallback-gutter");

  if (ta.value !== content) {
    ta.value = content;
  }
  hl.innerHTML = highlightOfflineCode(content);

  const lineCount = content.split("\n").length;
  let nums = "";
  for (let i = 1; i <= lineCount; i++) {
    nums += i + "\n";
  }
  gutter.textContent = nums;
}

function setupFallbackEvents() {
  const ta = $("fallback-textarea");
  const hl = $("fallback-highlight");
  const gutter = $("fallback-gutter");

  const syncScroll = () => {
    hl.scrollTop = ta.scrollTop;
    hl.scrollLeft = ta.scrollLeft;
    gutter.scrollTop = ta.scrollTop;
  };

  ta.addEventListener("scroll", syncScroll);

  ta.addEventListener("input", () => {
    const tab = state.tabs.find((t) => t.path === state.activePath);
    if (tab) {
      tab.content = ta.value;
      tab.dirty = tab.content !== tab.savedContent;
      renderTabs();
      $("status-file").textContent = tab.path + (tab.dirty ? " (unsaved)" : "");
    }
    updateFallbackEditor(ta.value);
  });

  ta.addEventListener("keydown", (e) => {
    if (e.key === "Tab") {
      e.preventDefault();
      const start = ta.selectionStart;
      const end = ta.selectionEnd;
      ta.value = ta.value.slice(0, start) + "    " + ta.value.slice(end);
      ta.selectionStart = ta.selectionEnd = start + 4;
      ta.dispatchEvent(new Event("input"));
    }
  });

  const updateCursor = () => {
    const before = ta.value.slice(0, ta.selectionStart);
    const lines = before.split("\n");
    $("status-cursor").textContent = `Ln ${lines.length}, Col ${lines[lines.length - 1].length + 1}`;
  };
  ta.addEventListener("keyup", updateCursor);
  ta.addEventListener("click", updateCursor);
}

/* ---------------- Workspace & File Explorer ---------------- */

async function loadConfig() {
  try {
    const cfg = await apiJson("/api/config");
    state.workspace = cfg.workspace;
    state.hasEnvKey = cfg.has_env_key;
    $("workspace-label").textContent = cfg.workspace_name;
    $("workspace-label").parentElement.title = cfg.workspace;
    $("ram-indicator").textContent = `RAM: ${cfg.rss_mb} MB`;

    const savedModel = localStorage.getItem(STORAGE_KEY_MODEL) || cfg.default_model;
    const select = $("model-select");
    if ([...select.options].some((o) => o.value === savedModel)) {
      select.value = savedModel;
    }

    if (cfg.has_env_key) {
      $("env-key-notice").classList.remove("hidden");
    } else {
      $("env-key-notice").classList.add("hidden");
    }

    const keyReady = Boolean(getApiKey() || cfg.has_env_key);
    const keyBtn = $("btn-settings");
    if (keyBtn) {
      keyBtn.innerHTML = keyReady ? "&#10003; Key Ready" : "&#9881; API Key";
      keyBtn.className = keyReady ? "btn btn-ghost btn-sm" : "btn btn-primary btn-sm";
    }
  } catch (err) {
    console.error("Config fetch failed:", err);
  }
}

async function refreshFileTree() {
  try {
    const data = await apiJson("/api/files/tree");
    state.workspace = data.workspace;
    state.flatFiles = data.files || [];
    $("workspace-label").textContent = data.workspace_name;
    $("workspace-label").parentElement.title = data.workspace;

    const container = $("file-tree");
    container.innerHTML = "";
    renderTreeNodes(data.tree || [], container, 0);
    updatePreviewButton();
  } catch (err) {
    $("file-tree").innerHTML = `<div class="muted" style="padding:8px">${escapeHtml(err.message)}</div>`;
  }
}

function renderTreeNodes(nodes, container, depth) {
  for (const node of nodes) {
    const row = document.createElement("div");
    row.className = "tree-row" + (node.path === state.activePath ? " active" : "");
    row.style.paddingLeft = `${10 + depth * 14}px`;
    row.title = node.path;

    const label = document.createElement("div");
    label.className = "tree-label";

    if (node.type === "dir") {
      const expanded = state.expandedDirs.has(node.path);
      const caret = document.createElement("span");
      caret.className = "tree-caret";
      caret.textContent = expanded ? "▼" : "▶";

      const tag = document.createElement("span");
      tag.className = "file-tag dir";
      tag.innerHTML = "&#128193;";

      const name = document.createElement("span");
      name.className = "tree-name";
      name.textContent = node.name;

      label.append(caret, tag, name);
      row.appendChild(label);
      row.appendChild(makeRowActions(node));

      row.addEventListener("click", (e) => {
        if (e.target.closest(".tree-row-actions")) return;
        if (state.expandedDirs.has(node.path)) {
          state.expandedDirs.delete(node.path);
        } else {
          state.expandedDirs.add(node.path);
        }
        refreshFileTree();
      });

      container.appendChild(row);
      if (expanded && Array.isArray(node.children)) {
        renderTreeNodes(node.children, container, depth + 1);
      }
    } else {
      const spacer = document.createElement("span");
      spacer.className = "tree-caret";

      const ext = getFileExt(node.name);
      const tag = document.createElement("span");
      tag.className = `file-tag ${ext}`;
      tag.textContent = (ext || "TXT").slice(0, 4).toUpperCase();

      const name = document.createElement("span");
      name.className = "tree-name";
      name.textContent = node.name;

      label.append(spacer, tag, name);
      row.appendChild(label);
      row.appendChild(makeRowActions(node));

      row.addEventListener("click", (e) => {
        if (e.target.closest(".tree-row-actions")) return;
        openFile(node.path);
      });

      container.appendChild(row);
    }
  }
}

function makeRowActions(node) {
  const actions = document.createElement("div");
  actions.className = "tree-row-actions";

  if (node.type === "dir") {
    const addBtn = document.createElement("button");
    addBtn.className = "icon-btn";
    addBtn.textContent = "+";
    addBtn.title = "New file inside folder";
    addBtn.onclick = () => promptCreate("file", node.path);
    actions.appendChild(addBtn);
  }

  const renBtn = document.createElement("button");
  renBtn.className = "icon-btn";
  renBtn.textContent = "✎";
  renBtn.title = "Rename";
  renBtn.onclick = () => promptRename(node.path);

  const delBtn = document.createElement("button");
  delBtn.className = "icon-btn danger";
  delBtn.textContent = "×";
  delBtn.title = "Delete";
  delBtn.onclick = () => promptDelete(node.path);

  actions.append(renBtn, delBtn);
  return actions;
}

async function openFile(path, forceReload = false) {
  const existing = state.tabs.find((t) => t.path === path);
  if (existing && !forceReload) {
    state.activePath = path;
    renderTabs();
    renderActiveEditor();
    refreshFileTree();
    return;
  }

  try {
    const data = await apiJson(`/api/files/read?path=${encodeURIComponent(path)}`);
    if (existing) {
      existing.content = data.content;
      existing.savedContent = data.content;
      existing.dirty = false;
    } else {
      state.tabs.push({
        path: data.path,
        name: data.name,
        content: data.content,
        savedContent: data.content,
        dirty: false,
      });
    }
    state.activePath = data.path;
    renderTabs();
    renderActiveEditor();
    refreshFileTree();
  } catch (err) {
    alert(`Could not open ${path}: ${err.message}`);
  }
}

function renderTabs() {
  const bar = $("tabs-bar");
  const hint = $("tabs-empty-hint");
  bar.innerHTML = "";

  if (state.tabs.length === 0) {
    bar.appendChild(hint);
    hint.classList.remove("hidden");
    return;
  }

  for (const tab of state.tabs) {
    const el = document.createElement("div");
    el.className = "editor-tab" + (tab.path === state.activePath ? " active" : "");
    el.title = tab.path;

    const title = document.createElement("span");
    title.textContent = tab.name;

    el.appendChild(title);
    if (tab.dirty) {
      const dot = document.createElement("span");
      dot.className = "tab-dirty-dot";
      dot.textContent = "●";
      el.appendChild(dot);
    }

    const closeBtn = document.createElement("button");
    closeBtn.className = "tab-close";
    closeBtn.textContent = "×";
    closeBtn.onclick = (e) => {
      e.stopPropagation();
      closeTab(tab.path);
    };
    el.appendChild(closeBtn);

    el.onclick = () => {
      state.activePath = tab.path;
      renderTabs();
      renderActiveEditor();
      refreshFileTree();
    };

    bar.appendChild(el);
  }
}

function closeTab(path) {
  const idx = state.tabs.findIndex((t) => t.path === path);
  if (idx === -1) return;
  const tab = state.tabs[idx];
  if (tab.dirty && !confirm(`Discard unsaved changes in ${tab.name}?`)) {
    return;
  }
  state.tabs.splice(idx, 1);
  if (state.activePath === path) {
    const next = state.tabs[idx] || state.tabs[idx - 1] || null;
    state.activePath = next ? next.path : null;
  }
  renderTabs();
  renderActiveEditor();
  refreshFileTree();
}

async function saveActiveFile() {
  const tab = state.tabs.find((t) => t.path === state.activePath);
  if (!tab) return;
  try {
    await apiJson("/api/files/save", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: tab.path, content: tab.content }),
    });
    tab.savedContent = tab.content;
    tab.dirty = false;
    renderTabs();
    $("status-file").textContent = `${tab.path} (saved)`;
  } catch (err) {
    alert(`Save failed: ${err.message}`);
  }
}

async function promptCreate(type, baseDir = "") {
  const label = type === "dir" ? "folder" : "file";
  const prefix = baseDir ? baseDir + "/" : "";
  const input = prompt(`New ${label} path (relative to workspace):`, prefix);
  if (!input || !input.trim()) return;
  try {
    const res = await apiJson("/api/files/create", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: input.trim(), type }),
    });
    if (baseDir) state.expandedDirs.add(baseDir);
    await refreshFileTree();
    if (type === "file") {
      await openFile(res.path);
    }
  } catch (err) {
    alert(`Create failed: ${err.message}`);
  }
}

async function promptRename(oldPath) {
  const newPath = prompt("Rename / move to:", oldPath);
  if (!newPath || !newPath.trim() || newPath.trim() === oldPath) return;
  try {
    const res = await apiJson("/api/files/rename", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ old_path: oldPath, new_path: newPath.trim() }),
    });
    const tab = state.tabs.find((t) => t.path === oldPath);
    if (tab) {
      tab.path = res.new_path;
      tab.name = res.new_path.split("/").pop();
      if (state.activePath === oldPath) state.activePath = res.new_path;
    }
    renderTabs();
    await refreshFileTree();
  } catch (err) {
    alert(`Rename failed: ${err.message}`);
  }
}

async function promptDelete(path) {
  if (!confirm(`Delete '${path}'? This cannot be undone.`)) return;
  try {
    await apiJson("/api/files/delete", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path }),
    });
    state.tabs = state.tabs.filter((t) => t.path !== path && !t.path.startsWith(path + "/"));
    if (state.activePath === path) {
      state.activePath = state.tabs[0]?.path || null;
    }
    renderTabs();
    renderActiveEditor();
    await refreshFileTree();
  } catch (err) {
    alert(`Delete failed: ${err.message}`);
  }
}

/* ---------------- Workspace Folder Browser Modal ---------------- */

async function openFolderModal(browsePath = "") {
  $("modal-folder").classList.remove("hidden");
  await browseFolder(browsePath || state.workspace);
  renderRecentWorkspaces();
}

async function browseFolder(path) {
  try {
    const data = await apiJson(`/api/workspace/browse?path=${encodeURIComponent(path || "")}`);
    $("input-folder-path").value = data.current;

    const drivesEl = $("drive-pills");
    drivesEl.innerHTML = "";
    for (const drv of data.drives || []) {
      const btn = document.createElement("button");
      btn.className = "drive-pill";
      btn.textContent = drv;
      btn.onclick = () => browseFolder(drv);
      drivesEl.appendChild(btn);
    }

    const listEl = $("folder-browser-list");
    listEl.innerHTML = "";

    if (data.parent) {
      const up = document.createElement("div");
      up.className = "folder-item";
      up.textContent = ".. (Parent Folder)";
      up.onclick = () => browseFolder(data.parent);
      listEl.appendChild(up);
    }

    for (const d of data.dirs || []) {
      const item = document.createElement("div");
      item.className = "folder-item";
      item.innerHTML = `&#128193; ${escapeHtml(d.name)}`;
      item.onclick = () => browseFolder(d.path);
      listEl.appendChild(item);
    }
  } catch (err) {
    alert(`Browse failed: ${err.message}`);
  }
}

function renderRecentWorkspaces() {
  const el = $("recent-workspaces");
  const recent = JSON.parse(localStorage.getItem(STORAGE_KEY_RECENT) || "[]");
  if (!recent.length) {
    el.innerHTML = "";
    return;
  }
  el.innerHTML = "<strong>Recent:</strong> ";
  for (const p of recent) {
    const btn = document.createElement("button");
    btn.className = "icon-btn";
    btn.textContent = p;
    btn.onclick = () => selectWorkspace(p);
    el.appendChild(btn);
  }
}

async function selectWorkspace(path) {
  try {
    const res = await apiJson("/api/workspace/select", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path }),
    });
    state.workspace = res.workspace;
    state.tabs = [];
    state.activePath = null;
    state.attachedFiles = [];
    state.expandedDirs = new Set(["."]);

    const recent = JSON.parse(localStorage.getItem(STORAGE_KEY_RECENT) || "[]").filter((x) => x !== res.workspace);
    recent.unshift(res.workspace);
    localStorage.setItem(STORAGE_KEY_RECENT, JSON.stringify(recent.slice(0, 5)));

    $("modal-folder").classList.add("hidden");
    renderAttachedChips();
    renderTabs();
    renderActiveEditor();
    await refreshFileTree();
  } catch (err) {
    alert(`Could not open folder: ${err.message}`);
  }
}

/* ---------------- Integrated SSE Terminal ---------------- */

function appendTerminalLine(text, cls = "") {
  const out = $("terminal-output");
  const span = document.createElement("span");
  if (cls) span.className = cls;
  span.textContent = text + "\n";
  out.appendChild(span);
  out.scrollTop = out.scrollHeight;
}

async function readSseStream(response, onEvent) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const parts = buffer.split("\n\n");
    buffer = parts.pop() || "";

    for (const block of parts) {
      for (const line of block.split("\n")) {
        if (line.startsWith("data:")) {
          const raw = line.slice(5).trim();
          if (!raw) continue;
          try {
            onEvent(JSON.parse(raw));
          } catch {
            // ignore partial JSON
          }
        }
      }
    }
  }
}

async function runTerminalCommand(cmd) {
  if (!cmd.trim()) return;
  const panel = $("terminal-panel");
  if (panel.classList.contains("collapsed")) {
    panel.classList.remove("collapsed");
  }

  state.termHistory.unshift(cmd);
  state.termHistory = state.termHistory.slice(0, 50);
  state.termHistIdx = -1;

  if (state.termAbort) state.termAbort.abort();
  state.termAbort = new AbortController();

  const termId = "t_" + Math.random().toString(36).slice(2, 8);
  state.activeTermId = termId;

  $("term-status-badge").textContent = "Running";
  $("term-status-badge").classList.add("running");
  $("btn-term-kill").classList.remove("hidden");

  appendTerminalLine(`$ ${cmd}`, "term-line-sys");

  try {
    const resp = await fetch("/api/terminal/run", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cmd, term_id: termId }),
      signal: state.termAbort.signal,
    });
    await readSseStream(resp, (ev) => {
      if (ev.type === "stdout") appendTerminalLine(ev.text);
      else if (ev.type === "stderr") appendTerminalLine(ev.text, "term-line-err");
      else if (ev.type === "exit") {
        const cls = ev.code === 0 ? "term-line-ok" : "term-line-err";
        appendTerminalLine(`[Exited with code ${ev.code}]`, cls);
      }
    });
  } catch (err) {
    if (err.name !== "AbortError") {
      appendTerminalLine(`[Terminal error: ${err.message}]`, "term-line-err");
    }
  } finally {
    $("term-status-badge").textContent = "Idle";
    $("term-status-badge").classList.remove("running");
    $("btn-term-kill").classList.add("hidden");
    state.activeTermId = null;
  }
}

async function killActiveTerminal() {
  if (!state.activeTermId) return;
  try {
    await apiJson("/api/terminal/kill", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ term_id: state.activeTermId }),
    });
    appendTerminalLine("[Process terminated by user]", "term-line-err");
  } catch (err) {
    appendTerminalLine(`[Kill failed: ${err.message}]`, "term-line-err");
  }
}

/* ---------------- Agentic AI Chat, Markdown & Diff Approval ---------------- */

function renderMarkdownLite(mdText) {
  // Split fenced code blocks first so inline formatting doesn't touch code
  const segments = [];
  const fenceRe = /```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g;
  let last = 0;
  let match;
  while ((match = fenceRe.exec(mdText)) !== null) {
    if (match.index > last) {
      segments.push({ type: "text", content: mdText.slice(last, match.index) });
    }
    segments.push({ type: "code", lang: match[1] || "text", content: match[2] });
    last = fenceRe.lastIndex;
  }
  if (last < mdText.length) {
    segments.push({ type: "text", content: mdText.slice(last) });
  }

  let html = "";
  for (const seg of segments) {
    if (seg.type === "code") {
      const codeEsc = escapeHtml(seg.content);
      const b64 = btoa(unescape(encodeURIComponent(seg.content)));
      html += `
        <div class="code-block-wrap">
          <div class="code-block-head">
            <span>${escapeHtml(seg.lang)}</span>
            <button class="icon-btn copy-code-btn" data-code-b64="${b64}">Copy</button>
          </div>
          <pre><code>${codeEsc}</code></pre>
        </div>`;
    } else {
      let t = escapeHtml(seg.content);
      t = t.replace(/`([^`\n]+)`/g, "<code>$1</code>");
      t = t.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
      t = t
        .split(/\n{2,}/)
        .map((p) => `<p>${p.replace(/\n/g, "<br/>")}</p>`)
        .join("");
      html += t;
    }
  }
  return html;
}

function createDiffCard(ev) {
  const card = document.createElement("div");
  card.className = "approval-card";

  const titleText =
    ev.tool === "run_command"
      ? "Approve Shell Command"
      : `${ev.tool === "write_file" ? "Overwrite" : "Edit"} ${ev.path}`;

  const header = document.createElement("div");
  header.className = "approval-header";
  header.innerHTML = `<span>${escapeHtml(titleText)}</span>`;
  if (ev.is_destructive) {
    header.innerHTML += `<span class="approval-destructive">DESTRUCTIVE</span>`;
  }
  card.appendChild(header);

  if (ev.tool === "run_command") {
    const cmdBox = document.createElement("div");
    cmdBox.className = "approval-cmd-preview";
    cmdBox.textContent = ev.cmd;
    card.appendChild(cmdBox);
  } else if (Array.isArray(ev.diff)) {
    const diffEl = document.createElement("div");
    diffEl.className = "diff-view";
    if (ev.diff.length === 0) {
      diffEl.innerHTML = `<div class="diff-line info">No line changes detected.</div>`;
    } else {
      for (const row of ev.diff) {
        const line = document.createElement("div");
        line.className = `diff-line ${row.type || "ctx"}`;
        const oldLn = row.old_ln != null ? String(row.old_ln) : "";
        const newLn = row.new_ln != null ? String(row.new_ln) : "";
        const prefix = row.type === "add" ? "+" : row.type === "del" ? "-" : " ";
        line.innerHTML =
          `<span class="diff-ln">${oldLn}</span>` +
          `<span class="diff-ln">${newLn}</span>` +
          `<span>${escapeHtml(prefix + (row.text ?? ""))}</span>`;
        diffEl.appendChild(line);
      }
    }
    card.appendChild(diffEl);
  }

  const actions = document.createElement("div");
  actions.className = "approval-actions";

  const btnReject = document.createElement("button");
  btnReject.className = "btn btn-danger btn-sm";
  btnReject.textContent = "Reject";

  const btnAccept = document.createElement("button");
  btnAccept.className = "btn btn-accept btn-sm";
  btnAccept.textContent = "Accept";

  const decide = async (approved) => {
    btnReject.disabled = true;
    btnAccept.disabled = true;
    try {
      await apiJson("/api/agent/approve", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ approval_id: ev.approval_id, approved }),
      });
      actions.innerHTML = approved
        ? `<span class="tool-status ok">Accepted</span>`
        : `<span class="tool-status err">Rejected</span>`;
    } catch (err) {
      actions.innerHTML = `<span class="tool-status err">${escapeHtml(err.message)}</span>`;
    }
  };

  btnReject.onclick = () => decide(false);
  btnAccept.onclick = () => decide(true);

  actions.append(btnReject, btnAccept);
  card.appendChild(actions);
  return card;
}

function renderAttachedChips() {
  const wrap = $("attached-chips");
  wrap.innerHTML = "";
  for (const path of state.attachedFiles) {
    const chip = document.createElement("span");
    chip.className = "file-chip";
    chip.innerHTML = `@${escapeHtml(path)}`;
    const rm = document.createElement("button");
    rm.textContent = "×";
    rm.onclick = () => {
      state.attachedFiles = state.attachedFiles.filter((p) => p !== path);
      renderAttachedChips();
    };
    chip.appendChild(rm);
    wrap.appendChild(chip);
  }
}

async function sendChatMessage() {
  const input = $("chat-input");
  const text = input.value.trim();
  if (!text) return;

  if (state.agentAbort) {
    state.agentAbort.abort();
  }
  state.agentAbort = new AbortController();

  const chatBox = $("chat-messages");
  const attached = [...state.attachedFiles];
  input.value = "";
  state.attachedFiles = [];
  renderAttachedChips();
  hideAtPopup();

  // Render user bubble
  const userBubble = document.createElement("div");
  userBubble.className = "chat-msg chat-user";
  const chipsHtml = attached.map((p) => `<span class="file-chip">@${escapeHtml(p)}</span>`).join(" ");
  userBubble.innerHTML = `<div class="msg-role">You</div><div class="msg-body">${chipsHtml}<p>${escapeHtml(text).replace(/\n/g, "<br/>")}</p></div>`;
  chatBox.appendChild(userBubble);

  // Create assistant bubble
  const aiBubble = document.createElement("div");
  aiBubble.className = "chat-msg chat-assistant";
  aiBubble.innerHTML = `<div class="msg-role">Jeefish IDE</div><div class="msg-body"></div>`;
  const aiBody = aiBubble.querySelector(".msg-body");
  chatBox.appendChild(aiBubble);
  chatBox.scrollTop = chatBox.scrollHeight;

  $("btn-send-chat").classList.add("hidden");
  $("btn-stop-agent").classList.remove("hidden");

  let currentTextNode = null;
  let currentTextBuffer = "";
  let thoughtCard = null;
  let thoughtBuffer = "";
  let fullReplyForHistory = "";
  const toolCards = new Map();

  const flushNewTextBlock = () => {
    currentTextNode = null;
    currentTextBuffer = "";
  };

  const formatToolLabel = (name, args) => {
    if (name === "list_files") return `Listed ${args?.dir || "."}`;
    if (name === "search_files") return `Searched "${args?.query || ""}"`;
    if (name === "read_file") return `Read ${args?.path || ""}`;
    if (name === "write_file") return `Write ${args?.path || ""}`;
    if (name === "edit_file") return `Edit ${args?.path || ""}`;
    if (name === "run_command") return `Run: ${args?.cmd || ""}`;
    return `${name}()`;
  };

  try {
    const resp = await fetch("/api/agent/chat", {
      method: "POST",
      headers: apiHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({
        message: text,
        model: $("model-select").value,
        history: state.chatHistory,
        attached_files: attached,
        confirm_all_commands: $("chk-confirm-cmds").checked,
      }),
      signal: state.agentAbort.signal,
    });

    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status}`);
    }

    await readSseStream(resp, async (ev) => {
      if (ev.type === "thought_delta") {
        if (!thoughtCard) {
          thoughtCard = document.createElement("div");
          thoughtCard.className = "thought-card";
          thoughtCard.innerHTML = `
            <div class="thought-header">
              <span>&#9672; Thinking Process</span>
              <span class="muted small">toggle</span>
            </div>
            <div class="thought-body hidden"></div>`;
          const thHead = thoughtCard.querySelector(".thought-header");
          const thBody = thoughtCard.querySelector(".thought-body");
          thHead.onclick = () => thBody.classList.toggle("hidden");
          aiBody.appendChild(thoughtCard);
        }
        thoughtBuffer += ev.text;
        thoughtCard.querySelector(".thought-body").textContent = thoughtBuffer;
      } else if (ev.type === "text_delta") {
        if (!currentTextNode) {
          currentTextNode = document.createElement("div");
          aiBody.appendChild(currentTextNode);
        }
        currentTextBuffer += ev.text;
        fullReplyForHistory += ev.text;
        currentTextNode.innerHTML = renderMarkdownLite(currentTextBuffer);
      } else if (ev.type === "tool_start") {
        flushNewTextBlock();
        const card = document.createElement("div");
        card.className = "tool-card";
        const label = formatToolLabel(ev.name, ev.args);
        card.innerHTML = `
          <div class="tool-card-header">
            <span class="tool-card-title">${escapeHtml(label)}</span>
            <span class="tool-status wait">running</span>
          </div>
          <div class="tool-card-body hidden"></div>`;
        const header = card.querySelector(".tool-card-header");
        const body = card.querySelector(".tool-card-body");
        header.onclick = () => body.classList.toggle("hidden");
        aiBody.appendChild(card);
        toolCards.set(ev.call_id, card);
      } else if (ev.type === "approval_required") {
        flushNewTextBlock();
        const diffCard = createDiffCard(ev);
        aiBody.appendChild(diffCard);
      } else if (ev.type === "tool_result") {
        const card = toolCards.get(ev.call_id);
        if (card) {
          const badge = card.querySelector(".tool-status");
          const body = card.querySelector(".tool-card-body");
          const res = ev.result || {};
          if (res.rejected) {
            badge.className = "tool-status err";
            badge.textContent = "rejected";
          } else if (res.error || (res.exit_code !== undefined && res.exit_code !== 0)) {
            badge.className = "tool-status err";
            badge.textContent = res.exit_code !== undefined ? `exit ${res.exit_code}` : "error";
          } else {
            badge.className = "tool-status ok";
            badge.textContent = "done";
          }
          body.textContent = JSON.stringify(res, null, 2);
        }
        if (ev.file_changed) {
          const pill = document.createElement("button");
          pill.className = "file-action-pill";
          pill.textContent = `Open ${ev.file_changed}`;
          pill.onclick = () => openFile(ev.file_changed);
          aiBody.appendChild(pill);

          await refreshFileTree();
          const openTab = state.tabs.find((t) => t.path === ev.file_changed);
          if (openTab && !openTab.dirty) {
            await openFile(ev.file_changed, true);
          }
        }
      } else if (ev.type === "error") {
        flushNewTextBlock();
        const errDiv = document.createElement("div");
        errDiv.className = "notice";
        errDiv.style.borderColor = "#d14d41";
        errDiv.style.background = "rgba(209,77,65,0.18)";
        errDiv.textContent = ev.message;
        if (/API key/i.test(ev.message || "")) {
          const fixBtn = document.createElement("button");
          fixBtn.className = "btn btn-primary btn-sm";
          fixBtn.style.marginTop = "8px";
          fixBtn.textContent = "Set Gemini API Key";
          fixBtn.onclick = () => $("btn-settings").click();
          errDiv.appendChild(document.createElement("br"));
          errDiv.appendChild(fixBtn);
        }
        aiBody.appendChild(errDiv);
      }
      chatBox.scrollTop = chatBox.scrollHeight;
    });

    state.chatHistory.push({ role: "user", text });
    if (fullReplyForHistory.trim()) {
      state.chatHistory.push({ role: "model", text: fullReplyForHistory.trim() });
    }
  } catch (err) {
    if (err.name === "AbortError") {
      aiBody.innerHTML += `<p class="muted"><em>Stopped by user.</em></p>`;
    } else {
      aiBody.innerHTML += `<p class="term-line-err">Error: ${escapeHtml(err.message)}</p>`;
    }
  } finally {
    $("btn-send-chat").classList.remove("hidden");
    $("btn-stop-agent").classList.add("hidden");
    state.agentAbort = null;
  }
}

/* ---------------- @filename Autocomplete ---------------- */

function hideAtPopup() {
  $("at-popup").classList.add("hidden");
  state.atMatches = [];
  state.atTriggerStart = -1;
}

function handleAtAutocomplete() {
  const ta = $("chat-input");
  const pos = ta.selectionStart;
  const before = ta.value.slice(0, pos);
  const m = before.match(/(?:^|\s)@([^\s@]*)$/);
  if (!m) {
    hideAtPopup();
    return;
  }
  const query = m[1].toLowerCase();
  state.atTriggerStart = pos - m[1].length - 1;
  state.atMatches = state.flatFiles
    .filter((f) => f.toLowerCase().includes(query))
    .slice(0, 12);
  state.atSelectedIdx = 0;

  const popup = $("at-popup");
  if (!state.atMatches.length) {
    hideAtPopup();
    return;
  }
  popup.innerHTML = "";
  state.atMatches.forEach((f, idx) => {
    const item = document.createElement("div");
    item.className = "at-item" + (idx === 0 ? " selected" : "");
    item.textContent = f;
    item.onmousedown = (e) => {
      e.preventDefault();
      insertAtSelection(f);
    };
    popup.appendChild(item);
  });
  popup.classList.remove("hidden");
}

function insertAtSelection(filePath) {
  const ta = $("chat-input");
  const pos = ta.selectionStart;
  const prefix = ta.value.slice(0, state.atTriggerStart);
  const suffix = ta.value.slice(pos);
  const inserted = `@${filePath} `;
  ta.value = prefix + inserted + suffix;
  ta.selectionStart = ta.selectionEnd = prefix.length + inserted.length;
  hideAtPopup();
  ta.focus();
}

/* ---------------- Pane Resizers ---------------- */

function setupResizers() {
  const dragH = (resizer, target, isRight) => {
    resizer.addEventListener("mousedown", (e) => {
      e.preventDefault();
      const startX = e.clientX;
      const startW = target.getBoundingClientRect().width;
      const onMove = (ev) => {
        const delta = isRight ? startX - ev.clientX : ev.clientX - startX;
        target.style.width = `${Math.max(150, Math.min(650, startW + delta))}px`;
      };
      const onUp = () => {
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
      };
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
    });
  };

  dragH($("resizer-left"), $("pane-explorer"), false);
  dragH($("resizer-right"), $("pane-agent"), true);

  $("resizer-terminal").addEventListener("mousedown", (e) => {
    e.preventDefault();
    const term = $("terminal-panel");
    term.classList.remove("collapsed");
    const startY = e.clientY;
    const startH = term.getBoundingClientRect().height;
    const onMove = (ev) => {
      term.style.height = `${Math.max(80, Math.min(500, startH + (startY - ev.clientY)))}px`;
    };
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  });
}

/* ---------------- Event Wiring & Boot ---------------- */

function wireEvents() {
  setupFallbackEvents();
  setupResizers();

  // Global keyboard shortcuts
  window.addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
      e.preventDefault();
      saveActiveFile();
    } else if ((e.ctrlKey || e.metaKey) && e.key === "`") {
      e.preventDefault();
      $("terminal-panel").classList.toggle("collapsed");
    }
  });

  // Topbar & Welcome buttons
  $("btn-preview-html").onclick = () => {
    const target = $("btn-preview-html").dataset.previewPath;
    if (target) {
      window.open(`/preview/${encodeURI(target)}`, "_blank", "noopener");
    }
  };
  $("btn-save-file").onclick = saveActiveFile;
  $("btn-toggle-terminal").onclick = () => $("terminal-panel").classList.toggle("collapsed");
  $("btn-term-collapse").onclick = () => $("terminal-panel").classList.toggle("collapsed");
  $("btn-open-folder").onclick = () => openFolderModal();
  $("btn-welcome-folder").onclick = () => openFolderModal();

  $("btn-settings").onclick = () => {
    $("input-api-key").value = getApiKey();
    $("key-test-status").textContent = "";
    $("modal-settings").classList.remove("hidden");
  };
  $("btn-welcome-key").onclick = () => $("btn-settings").click();

  document.querySelectorAll(".modal-close").forEach((btn) => {
    btn.onclick = () => $(btn.dataset.close).classList.add("hidden");
  });

  $("btn-test-key").onclick = async () => {
    const status = $("key-test-status");
    const typedKey = $("input-api-key").value.trim();
    status.textContent = "Testing connection...";
    status.style.color = "#969696";
    try {
      const headers = typedKey ? { "X-Gemini-Key": typedKey } : apiHeaders();
      const resp = await fetch(`/api/agent/test-key?model=${encodeURIComponent($("model-select").value)}`, {
        method: "POST",
        headers,
      });
      const data = await resp.json();
      status.textContent = data.message || "Done";
      status.style.color = data.ok ? "#89d185" : "#f48771";
    } catch (err) {
      status.textContent = err.message;
      status.style.color = "#f48771";
    }
  };

  $("btn-save-key").onclick = async () => {
    const val = $("input-api-key").value.trim();
    if (val) localStorage.setItem(STORAGE_KEY_API, val);
    $("modal-settings").classList.add("hidden");
    await loadConfig();
  };
  $("btn-clear-key").onclick = async () => {
    localStorage.removeItem(STORAGE_KEY_API);
    $("input-api-key").value = "";
    $("modal-settings").classList.add("hidden");
    await loadConfig();
  };

  // Folder Modal
  $("btn-folder-go").onclick = () => browseFolder($("input-folder-path").value);
  $("btn-folder-mkdir").onclick = async () => {
    const parent = $("input-folder-path").value.trim();
    const name = prompt("New project folder name (e.g. tea-shop):");
    if (!name || !name.trim()) return;
    try {
      const res = await apiJson("/api/workspace/mkdir", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ parent, name: name.trim() }),
      });
      await browseFolder(res.path);
    } catch (err) {
      alert(`Could not create folder: ${err.message}`);
    }
  };
  $("btn-select-folder").onclick = () => selectWorkspace($("input-folder-path").value);

  // Explorer Actions
  $("btn-new-file").onclick = () => promptCreate("file");
  $("btn-new-dir").onclick = () => promptCreate("dir");
  $("btn-refresh-tree").onclick = refreshFileTree;

  // Terminal Events
  $("terminal-form").onsubmit = (e) => {
    e.preventDefault();
    const inp = $("terminal-input");
    const cmd = inp.value;
    inp.value = "";
    runTerminalCommand(cmd);
  };
  $("terminal-input").addEventListener("keydown", (e) => {
    if (e.key === "ArrowUp") {
      e.preventDefault();
      if (state.termHistIdx + 1 < state.termHistory.length) {
        state.termHistIdx++;
        e.target.value = state.termHistory[state.termHistIdx];
      }
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      if (state.termHistIdx > 0) {
        state.termHistIdx--;
        e.target.value = state.termHistory[state.termHistIdx];
      } else {
        state.termHistIdx = -1;
        e.target.value = "";
      }
    }
  });

  document.querySelectorAll(".quick-cmd-btn[data-cmd]").forEach((btn) => {
    btn.onclick = () => runTerminalCommand(btn.dataset.cmd);
  });
  $("btn-git-push").onclick = () => {
    const msg = prompt("Commit message:", "update");
    if (msg === null) return;
    const safeMsg = (msg.trim() || "update").replace(/"/g, "'");
    runTerminalCommand(`git add . && git commit -m "${safeMsg}" && git push`);
  };
  $("btn-run-active-py").onclick = () => {
    if (state.activePath && state.activePath.endsWith(".py")) {
      runTerminalCommand(`python "${state.activePath}"`);
    } else {
      runTerminalCommand("python --version");
    }
  };
  $("btn-term-clear").onclick = () => ($("terminal-output").innerHTML = "");
  $("btn-term-kill").onclick = killActiveTerminal;

  // AI Chat Events
  $("model-select").onchange = (e) => localStorage.setItem(STORAGE_KEY_MODEL, e.target.value);
  $("btn-new-chat").onclick = () => {
    state.chatHistory = [];
    $("chat-messages").innerHTML = `
      <div class="chat-msg chat-assistant">
        <div class="msg-role">Jeefish IDE</div>
        <div class="msg-body"><p>Started a new conversation.</p></div>
      </div>`;
  };
  $("btn-attach-active").onclick = () => {
    if (!state.activePath) return;
    if (!state.attachedFiles.includes(state.activePath)) {
      state.attachedFiles.push(state.activePath);
      renderAttachedChips();
    }
  };
  $("btn-send-chat").onclick = sendChatMessage;
  $("btn-stop-agent").onclick = () => state.agentAbort && state.agentAbort.abort();

  $("chat-input").addEventListener("input", handleAtAutocomplete);
  $("chat-input").addEventListener("keydown", (e) => {
    if (!$("at-popup").classList.contains("hidden")) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        state.atSelectedIdx = (state.atSelectedIdx + 1) % state.atMatches.length;
        [...$("at-popup").children].forEach((el, i) =>
          el.classList.toggle("selected", i === state.atSelectedIdx)
        );
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        state.atSelectedIdx =
          (state.atSelectedIdx - 1 + state.atMatches.length) % state.atMatches.length;
        [...$("at-popup").children].forEach((el, i) =>
          el.classList.toggle("selected", i === state.atSelectedIdx)
        );
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        insertAtSelection(state.atMatches[state.atSelectedIdx]);
        return;
      }
      if (e.key === "Escape") {
        hideAtPopup();
        return;
      }
    }

    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      sendChatMessage();
    }
  });

  // Delegate Copy code block buttons
  $("chat-messages").addEventListener("click", (e) => {
    const btn = e.target.closest(".copy-code-btn");
    if (!btn) return;
    const raw = decodeURIComponent(escape(atob(btn.dataset.codeB64)));
    navigator.clipboard?.writeText(raw);
    btn.textContent = "Copied";
    setTimeout(() => (btn.textContent = "Copy"), 1200);
  });
}

async function boot() {
  wireEvents();
  await Promise.all([loadConfig(), refreshFileTree(), initEditorEngine()]);
}

boot();
