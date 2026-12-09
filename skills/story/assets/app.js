// 明暗主题只是这台浏览器的阅读偏好：没选过就跟随系统，点过就记住。
const THEME_KEY = "story_dashboard_theme";
const systemDark = window.matchMedia("(prefers-color-scheme: dark)");
let themeChoice = null;
try {
  const saved = localStorage.getItem(THEME_KEY);
  if (saved === "light" || saved === "dark") themeChoice = saved;
} catch {}

function effectiveTheme() {
  return themeChoice || (systemDark.matches ? "dark" : "light");
}

function applyTheme() {
  if (themeChoice) document.documentElement.dataset.theme = themeChoice;
  else delete document.documentElement.dataset.theme;
  const button = document.querySelector("#themeButton");
  if (!button) return;
  const label = effectiveTheme() === "dark" ? "切换到浅色" : "切换到深色";
  button.title = label;
  button.setAttribute("aria-label", label);
}

applyTheme();

const state = {
  workspace: null,
  activeView: "libraries",
  activeFile: null,
  originalContent: "",
  dirty: false,
  mode: "edit",
  restored: false,
  showLineNumbers: true,
  filter: "",
  loadingFile: false,
  saving: false,
  deleting: false,
  searching: false,
  searchResults: [],
  searchTruncation: null,
  searchSequence: 0,
  searchTimer: null,
  // 记住作者手动展开/收起过的目录，重绘文件树时不要把人正在翻的章节文件夹关掉
  expandedDirs: new Set(),
  revealTreePath: null,
  collapsedDirs: new Set(),
  // 局域网里的其他设备只能阅读和批注；由服务端按连接来源决定。
  readOnly: false,
  network: false,
  review: { path: null, version: null, items: [] },
  reviewSequence: 0,
  // 故事总览：{ project, tab, data }；打开时盖在文稿台上，地址栏带 ?overview= 以便刷新和后退。
  overview: null,
  overviewSequence: 0,
};

const elements = {
  workspaceName: document.querySelector("#workspaceName"),
  workspacePath: document.querySelector("#workspacePath"),
  connectionStatus: document.querySelector("#connectionStatus"),
  treeSearch: document.querySelector("#treeSearch"),
  libraryCount: document.querySelector("#libraryCount"),
  projectCount: document.querySelector("#projectCount"),
  fileCount: document.querySelector("#fileCount"),
  librariesBadge: document.querySelector("#librariesBadge"),
  projectsBadge: document.querySelector("#projectsBadge"),
  archiveTabs: [...document.querySelectorAll(".archive-tabs [role='tab']")],
  treePanel: document.querySelector("#treePanel"),
  treeLoading: document.querySelector("#treeLoading"),
  fileTree: document.querySelector("#fileTree"),
  refreshButton: document.querySelector("#refreshButton"),
  themeButton: document.querySelector("#themeButton"),
  mobileBackButton: document.querySelector("#mobileBackButton"),
  editorEmpty: document.querySelector("#editorEmpty"),
  editorWorkspace: document.querySelector("#editorWorkspace"),
  editorBody: document.querySelector("#editorBody"),
  editorContainer: document.querySelector("#editorContainer"),
  lineNumbersGutter: document.querySelector("#lineNumbersGutter"),
  lineNumbersButton: document.querySelector("#lineNumbersButton"),
  editorTitle: document.querySelector("#editorTitle"),
  nextChapter: document.querySelector("#nextChapter"),
  breadcrumbs: document.querySelector("#breadcrumbs"),
  dirtyStatus: document.querySelector("#dirtyStatus"),
  documentMeta: document.querySelector("#documentMeta"),
  editorInput: document.querySelector("#editorInput"),
  previewPane: document.querySelector("#previewPane"),
  modeButtons: [...document.querySelectorAll(".mode-switch button")],
  deleteButton: document.querySelector("#deleteButton"),
  saveButton: document.querySelector("#saveButton"),
  cursorPosition: document.querySelector("#cursorPosition"),
  encodingLabel: document.querySelector("#encodingLabel"),
  toastRegion: document.querySelector("#toastRegion"),
  conflictDialog: document.querySelector("#conflictDialog"),
  reloadConflictButton: document.querySelector("#reloadConflictButton"),
  reviewButton: document.querySelector("#reviewButton"),
  reviewCount: document.querySelector("#reviewCount"),
  reviewPanel: document.querySelector("#reviewPanel"),
  reviewList: document.querySelector("#reviewList"),
  reviewCloseButton: document.querySelector("#reviewCloseButton"),
  logoutButton: document.querySelector("#logoutButton"),
  overviewPanel: document.querySelector("#overviewPanel"),
  truncationNotice: null,
};

class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

async function requestJson(url, options) {
  let response;
  try {
    response = await fetch(url, options);
  } catch {
    setConnection("offline", "连接中断");
    throw new ApiError(0, "network_error", "无法连接本地 Dashboard 服务");
  }

  let payload;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }

  if (response.status === 401 && payload?.error?.code === "passphrase_required") {
    // 服务重启后口令会变，回到首页重新输入。
    window.location.assign("/");
  }
  if (!response.ok) {
    throw new ApiError(
      response.status,
      payload?.error?.code || "request_failed",
      payload?.error?.message || `请求失败（${response.status}）`,
    );
  }
  setConnection("online", state.readOnly ? "局域网 · 只读" : state.network ? "已开局域网" : "仅本机");
  return payload;
}

function setConnection(status, label) {
  elements.connectionStatus.dataset.state = status;
  elements.connectionStatus.querySelector("span:last-child").textContent = label;
}

function showToast(message, kind = "success") {
  const toast = document.createElement("div");
  toast.className = "toast";
  toast.dataset.kind = kind;
  const text = document.createElement("p");
  text.textContent = message;
  toast.append(text);
  elements.toastRegion.append(toast);
  window.setTimeout(() => toast.remove(), 4200);
}

function formatNumber(value) {
  return new Intl.NumberFormat("zh-CN").format(value || 0);
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function countCharacters(content) {
  return [...content.replace(/\s/g, "")].length;
}

// textarea 的 value 永远是 LF：读盘时先归一化，写盘时再换回原文件的换行符，
// 否则 CRLF 稿件会被一次改动整篇重写，而且脏标记永远对不上、清不掉。
function detectEol(content) {
  let crlf = 0;
  let lf = 0;
  let cr = 0;
  for (let index = 0; index < content.length; index += 1) {
    if (content[index] === "\r") {
      if (content[index + 1] === "\n") {
        crlf += 1;
        index += 1;
      } else {
        cr += 1;
      }
    } else if (content[index] === "\n") {
      lf += 1;
    }
  }
  // 按 LF/CRLF 的主流风格回写；只有纯 CR 文件才保留 CR。一个粘贴进来的孤立 CR
  // 不能把每个 LF 都扩散成 CR，反过来也不能让 CRLF 稿件整篇变成 LF。
  if (crlf > lf) return "\r\n";
  if (lf > 0) return "\n";
  if (cr > 0) return "\r";
  return "\n";
}

function normalizeEol(content) {
  return content.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
}

function applyEol(content, eol) {
  return !eol || eol === "\n" ? content : content.replaceAll("\n", eol);
}

function formatEolLabel(eol) {
  if (eol === "\r\n") return "UTF-8 · CRLF";
  if (eol === "\r") return "UTF-8 · CR";
  return "UTF-8 · LF";
}

function activeEol() {
  return state.activeFile?.eol || "\n";
}

function currentByteSize() {
  return new TextEncoder().encode(applyEol(elements.editorInput.value, activeEol())).length;
}

function fileExtension(name) {
  const index = name.lastIndexOf(".");
  return index >= 0 ? name.slice(index + 1) : "";
}

function iconSvg(kind) {
  if (kind === "folder") {
    return `<svg class="tree-icon folder-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M3.5 6.5h6l2 2h9v10h-17z"></path></svg>`;
  }
  return `<svg class="tree-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 3.5h8l4 4v13H6z"></path><path d="M14 3.5v4h4M9 12h6M9 16h5"></path></svg>`;
}

function createTreeEntry(node, depth = 0) {
  const item = document.createElement("li");
  if (node.type === "directory") {
    const details = document.createElement("details");
    details.dataset.path = node.path;
    const shouldOpen =
      state.expandedDirs.has(node.path) ||
      (depth === 0 && !state.collapsedDirs.has(node.path));
    details.open = shouldOpen;
    // 只记录作者亲手的展开/收起；首层程序化展开不算偏好。
    let recorded = shouldOpen;
    details.addEventListener("toggle", () => {
      if (details.open === recorded) return;
      recorded = details.open;
      if (details.open) {
        state.expandedDirs.add(node.path);
        state.collapsedDirs.delete(node.path);
        if (!node.loaded && !node.loading) loadDirectory(node);
      } else {
        state.expandedDirs.delete(node.path);
        state.collapsedDirs.add(node.path);
      }
    });
    const summary = document.createElement("summary");
    summary.innerHTML = iconSvg("folder");
    const label = document.createElement("span");
    label.className = "tree-label";
    label.textContent = node.name;
    summary.append(label);
    details.append(summary);

    const list = document.createElement("ul");
    if (depth === 0 && node.kind === "long") {
      const overviewItem = document.createElement("li");
      const overviewButton = document.createElement("button");
      overviewButton.type = "button";
      overviewButton.className = "file-row overview-row";
      overviewButton.dataset.project = node.path;
      overviewButton.dataset.active = String(state.overview?.project === node.path);
      if (state.overview?.project === node.path) overviewButton.setAttribute("aria-current", "page");
      overviewButton.title = "看人物关系、写到哪了和埋下的伏笔";
      overviewButton.innerHTML = `<svg class="tree-icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="7" r="2.5"></circle><circle cx="6" cy="17" r="2.5"></circle><circle cx="18" cy="17" r="2.5"></circle><path d="M10.8 9.2 7.2 14.8M13.2 9.2l3.6 5.6M8.5 17h7"></path></svg>`;
      const overviewLabel = document.createElement("span");
      overviewLabel.className = "tree-label";
      overviewLabel.textContent = "故事总览";
      overviewButton.append(overviewLabel);
      overviewButton.addEventListener("click", () => openOverview(node.path));
      overviewItem.append(overviewButton);
      list.append(overviewItem);
    }
    node.children.forEach((child) => {
      const childItem = createTreeEntry(child, depth + 1);
      if (childItem) list.append(childItem);
    });
    if (node.loading) {
      const loading = document.createElement("li");
      loading.className = "tree-inline-status";
      loading.textContent = "正在读取目录…";
      list.append(loading);
    } else if (node.loadError) {
      const retry = document.createElement("li");
      retry.className = "tree-inline-status";
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = "目录加载失败，点击重试";
      button.addEventListener("click", () => loadDirectory(node));
      retry.append(button);
      list.append(retry);
    } else if (node.loaded && node.children.length === 0) {
      const empty = document.createElement("li");
      empty.className = "tree-inline-status";
      empty.textContent = "空目录";
      list.append(empty);
    }
    if (node.nextCursor && !node.loading) {
      const more = document.createElement("li");
      more.className = "tree-inline-status";
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = "加载更多";
      button.addEventListener("click", () => loadDirectory(node, { append: true }));
      more.append(button);
      list.append(more);
    }
    details.append(list);
    item.append(details);
    if (shouldOpen && !node.loaded && !node.loading && !node.loadError && !node.loadQueued) {
      node.loadQueued = true;
      window.queueMicrotask(() => {
        node.loadQueued = false;
        if (!node.loaded && !node.loading && !node.loadError) loadDirectory(node);
      });
    }
    return item;
  }

  const button = document.createElement("button");
  button.type = "button";
  button.className = "file-row";
  button.dataset.path = node.path;
  button.dataset.active = String(state.activeFile?.path === node.path);
  button.disabled = !node.editable;
  button.title = node.editable ? node.path : `${node.path}（此文件类型只展示，不可编辑）`;
  button.innerHTML = iconSvg("file");

  const label = document.createElement("span");
  label.className = "tree-label";
  label.textContent = node.name;
  button.append(label);

  const extension = document.createElement("span");
  extension.className = "file-ext";
  extension.textContent = fileExtension(node.name);
  button.append(extension);
  if (node.editable) {
    button.addEventListener("click", () => openFile(node.path));
  }
  item.append(button);
  return item;
}

function mergeDirectoryEntries(node, entries, append) {
  if (!append) {
    node.children = entries;
    return;
  }
  const existingPaths = new Set(node.children.map((entry) => entry.path));
  node.children.push(...entries.filter((entry) => !existingPaths.has(entry.path)));
}

async function loadDirectory(node, { append = false } = {}) {
  if (node.loading) return;
  node.loading = true;
  node.loadError = "";
  renderTree();
  try {
    const cursor = append && node.nextCursor ? `&cursor=${encodeURIComponent(node.nextCursor)}` : "";
    const page = await requestJson(`/api/tree?path=${encodeURIComponent(node.path)}${cursor}`);
    mergeDirectoryEntries(node, page.entries, append);
    node.nextCursor = page.nextCursor;
    node.loaded = true;
  } catch (error) {
    node.loadError = error.message;
    showToast(error.message, "error");
  } finally {
    node.loading = false;
    renderLoadedFileCount();
    renderTree();
  }
}

function loadedFileCount() {
  const paths = new Set();
  function visit(node) {
    if (node.type === "file") {
      paths.add(node.path);
      return;
    }
    node.children.forEach(visit);
  }
  state.workspace?.libraries.forEach(visit);
  state.workspace?.projects.forEach(visit);
  return paths.size;
}

function renderLoadedFileCount() {
  if (!state.workspace) return;
  const count = loadedFileCount();
  elements.fileCount.textContent = count ? `${formatNumber(count)}+` : "按需";
  elements.fileCount.title = "文稿随目录展开按需加载，不预先遍历整个工作区";
}

// 只改当前高亮行，不重建整棵树——重建会把作者正在翻的目录全部收起
function syncActiveRow() {
  const activePath = state.activeFile?.path;
  elements.fileTree.querySelectorAll(".file-row").forEach((row) => {
    row.dataset.active = String(row.dataset.path === activePath);
  });
}

function revealCurrentRow() {
  const path = state.revealTreePath;
  if (!path || state.activeFile?.path !== path || !elements.treePanel.clientHeight) return;
  const row = elements.fileTree.querySelector('.file-row[data-active="true"]');
  if (row && row.getClientRects().length) {
    row.scrollIntoView({ block: "nearest", inline: "nearest" });
    state.revealTreePath = null;
    return;
  }
  // 筛选中或文稿属于另一个标签页时先不定位，切回来再接着做。
  if (state.filter.trim() || deduceViewForPath(path) !== state.activeView) return;
  // 首次加载和刷新都从第一页开始，只给通往当前文稿的目录补页。
  const containsPath = (node) => node.type === "directory" &&
    (node.path === "." || path.startsWith(`${node.path}/`));
  let parent = state.workspace?.[state.activeView].find(containsPath);
  while (parent?.loaded && !parent.loading && !parent.loadError) {
    const child = parent.children.find((entry) => entry.path === path || containsPath(entry));
    if (!child || child.path === path) {
      // 已加载到这一行却不可见，或整个目录翻完也没有这份文稿：放弃定位。
      if (child || !parent.nextCursor) state.revealTreePath = null;
      else loadDirectory(parent, { append: true });
      return;
    }
    parent = child;
  }
  if (!parent) state.revealTreePath = null;
}

function searchTruncationMessage() {
  const status = state.searchTruncation;
  if (!status) return "";
  const messages = [];
  if (status.byResults) {
    messages.push(
      `匹配结果超过 ${formatNumber(status.limits.maxResults)} 条，仅显示最先找到的部分，请输入更精确的文件名`,
    );
  }
  if (status.byNodes) {
    messages.push(
      `搜索达到 ${formatNumber(status.limits.maxNodes)} 个节点的扫描上限，后续目录尚未检查，请直接展开目标目录查找`,
    );
  }
  if (status.byDepth) {
    messages.push(
      `部分目录超过 ${formatNumber(status.limits.maxDepth)} 层，更深处未搜索；其他项目已继续搜索`,
    );
  }
  if (status.byReadError) {
    const paths = status.scanErrors.map((entry) => entry.path).filter(Boolean);
    const shown = paths.slice(0, 3).join("、") || "部分目录";
    const more = paths.length > 3 ? `等 ${formatNumber(paths.length)} 处` : "";
    messages.push(
      `${shown}${more}无法读取，搜索结果可能不完整。请检查目录访问权限或外挂盘挂载状态`,
    );
  }
  return messages.join("；");
}

function renderTree() {
  elements.fileTree.replaceChildren();
  elements.treeLoading.hidden = true;
  const query = state.filter.trim();
  const collection = query
    ? state.searchResults
    : state.workspace?.[state.activeView] || [];

  if (query && state.searching) {
    const message = document.createElement("div");
    message.className = "tree-message";
    const text = document.createElement("p");
    text.textContent = `正在搜索“${query}”…`;
    message.append(text);
    elements.fileTree.append(message);
    return;
  }

  if (!collection.length) {
    const message = document.createElement("div");
    message.className = "tree-message";
    const text = document.createElement("p");
    text.textContent = query
      ? state.searchTruncation
        ? `搜索未完成，暂时无法确认是否存在“${query}”`
        : `没有找到“${query}”`
      : state.activeView === "libraries"
        ? "工作区里还没有拆文库。运行拆文 skill 后，档案会出现在这里。"
        : "还没有识别到写作项目。长篇需包含正文、大纲、设定或追踪目录；短篇需包含正文.md，并同时包含小节大纲.md或设定.md。";
    message.append(text);
    elements.fileTree.append(message);
    const truncation = searchTruncationMessage();
    if (query && truncation) {
      const status = document.createElement("div");
      status.className = "tree-message";
      status.setAttribute("role", "status");
      const statusText = document.createElement("p");
      statusText.textContent = truncation;
      status.append(statusText);
      elements.fileTree.append(status);
    }
    return;
  }

  const list = document.createElement("ul");
  collection.forEach((node) => {
    const item = createTreeEntry(node);
    if (item) list.append(item);
  });
  const truncation = searchTruncationMessage();
  if (query && truncation) {
    const status = document.createElement("li");
    status.className = "tree-inline-status";
    status.setAttribute("role", "status");
    status.textContent = truncation;
    list.append(status);
  }
  elements.fileTree.append(list);
  if (state.revealTreePath) window.requestAnimationFrame(revealCurrentRow);
}

function truncationMessage(scanErrors = []) {
  const paths = scanErrors.map((entry) => entry.path).filter(Boolean);
  const shown = paths.slice(0, 3).join("、") || "部分目录";
  const more = paths.length > 3 ? `等 ${formatNumber(paths.length)} 处` : "";
  return `${shown}${more}无法读取，其中的文稿没有列出。请检查这些目录的访问权限和外挂盘挂载状态，恢复后刷新目录。`;
}

function renderTruncationNotice(limits, scanErrors) {
  if (!limits?.truncated) {
    elements.truncationNotice?.remove();
    elements.truncationNotice = null;
    return;
  }
  if (!elements.truncationNotice) {
    const notice = document.createElement("div");
    notice.id = "treeTruncationNotice";
    notice.className = "tree-message";
    notice.setAttribute("role", "status");
    notice.append(document.createElement("p"));
    elements.treePanel.insertBefore(notice, elements.fileTree);
    elements.truncationNotice = notice;
  }
  elements.truncationNotice.querySelector("p").textContent = truncationMessage(scanErrors);
}

function renderWorkspace() {
  const { workspace, stats, libraries, projects, limits, scanErrors } = state.workspace;
  elements.workspaceName.textContent = workspace.name;
  elements.workspacePath.textContent = workspace.path;
  elements.workspacePath.title = workspace.path;
  elements.libraryCount.textContent = formatNumber(stats.libraries);
  elements.projectCount.textContent = formatNumber(stats.projects);
  renderLoadedFileCount();
  elements.librariesBadge.textContent = formatNumber(libraries.length);
  elements.projectsBadge.textContent = formatNumber(projects.length);
  renderTruncationNotice(limits, scanErrors);
  renderTree();
}

async function loadWorkspace({ announce = false } = {}) {
  window.clearTimeout(state.searchTimer);
  state.searchSequence += 1;
  elements.treeLoading.hidden = false;
  elements.fileTree.replaceChildren();
  setConnection("", "连接中");
  try {
    state.workspace = await requestJson("/api/workspace");
    applyAccess(state.workspace.access);
    chapterDirectoryCache.clear();
    if (state.activeFile) void updateNextChapter();
    state.searchResults = [];
    state.searchTruncation = null;
    state.searching = Boolean(state.filter.trim());
    if (state.activeFile) {
      expandParentDirs(state.activeFile.path);
      state.revealTreePath = state.activeFile.path;
    }
    renderWorkspace();
    // 首次加载时总览由 restoreViewState 按地址栏打开；只有之后点「刷新」才重新取一次。
    const refreshing = state.restored;
    if (!state.restored) await restoreViewState();
    if (state.filter.trim()) scheduleSearch();
    if (refreshing && state.overview) void openOverview(state.overview.project, { push: false });
    if (announce) showToast("工作区目录已刷新");
  } catch (error) {
    elements.treeLoading.hidden = true;
    const message = document.createElement("div");
    message.className = "tree-message";
    const text = document.createElement("p");
    text.textContent = error.message;
    message.append(text);
    elements.fileTree.replaceChildren(message);
    showToast(error.message, "error");
  }
}

function applyAccess(access = {}) {
  state.readOnly = Boolean(access.readOnly);
  state.network = Boolean(access.network);
  document.body.classList.toggle("read-only", state.readOnly);
  elements.editorInput.readOnly = state.readOnly;
  elements.logoutButton.hidden = !state.readOnly || access.passphrase === false;
  setConnection("online", state.readOnly ? "局域网 · 只读" : state.network ? "已开局域网" : "仅本机");
  if (state.readOnly && state.mode !== "preview" && state.activeFile) setMode("preview");
}

function confirmDiscard() {
  return !state.dirty || window.confirm("当前文稿还有未保存的修改。确定放弃并打开另一份文件吗？");
}

function setDirty(dirty) {
  state.dirty = dirty;
  elements.dirtyStatus.dataset.state = dirty ? "dirty" : "saved";
  elements.dirtyStatus.querySelector("span:last-child").textContent = dirty ? "待保存" : "已保存";
  syncActionAvailability();
}

function syncActionAvailability() {
  const busy = state.loadingFile || state.saving || state.deleting;
  elements.saveButton.disabled = busy || !state.dirty;
  elements.deleteButton.disabled = busy || !state.activeFile;
}

function setSaving(saving) {
  state.saving = saving;
  elements.dirtyStatus.dataset.state = saving ? "saving" : state.dirty ? "dirty" : "saved";
  elements.dirtyStatus.querySelector("span:last-child").textContent = saving
    ? "保存中"
    : state.dirty
      ? "待保存"
      : "已保存";
  syncActionAvailability();
}

function renderBreadcrumbs(path) {
  elements.breadcrumbs.replaceChildren();
  path.split("/").forEach((part, index, parts) => {
    const label = document.createElement("span");
    label.textContent = part;
    elements.breadcrumbs.append(label);
    if (index < parts.length - 1) {
      const divider = document.createElement("i");
      divider.textContent = "／";
      elements.breadcrumbs.append(divider);
    }
  });
}

function updateDocumentMeta() {
  if (!state.activeFile) return;
  const content = elements.editorInput.value;
  elements.documentMeta.textContent = [
    formatBytes(currentByteSize()),
    `${formatNumber(countCharacters(content))} 字符`,
    fileExtension(state.activeFile.name).toUpperCase(),
  ].join("  ·  ");
}

function updateCursorPosition() {
  const content = elements.editorInput.value;
  const caret = elements.editorInput.selectionStart;
  const before = content.slice(0, caret);
  const lines = before.split("\n");
  updateActiveGutterLine(lines.length);
  elements.cursorPosition.textContent = `第 ${lines.length} 行，第 ${[...lines.at(-1)].length + 1} 列`;
}

function updateActiveGutterLine(currentLine) {
  const prevActive = elements.lineNumbersGutter.querySelector(".gutter-line.active");
  if (prevActive && prevActive.dataset.line === String(currentLine)) return;
  if (prevActive) prevActive.classList.remove("active");
  const target = elements.lineNumbersGutter.querySelector(`.gutter-line[data-line='${currentLine}']`);
  if (target) target.classList.add("active");
}

let lineMirror = null;
function getLineMirror() {
  if (!lineMirror) {
    lineMirror = document.createElement("div");
    lineMirror.className = "editor-line-mirror";
    document.body.appendChild(lineMirror);
  }
  return lineMirror;
}

function updateLineNumbers() {
  if (!state.showLineNumbers || elements.editorContainer.hidden) return;
  const input = elements.editorInput;
  const text = input.value;
  const lines = text.split("\n");
  const count = lines.length;

  const style = window.getComputedStyle(input);
  const mirror = getLineMirror();
  mirror.style.fontFamily = style.fontFamily;
  mirror.style.fontSize = style.fontSize;
  mirror.style.fontWeight = style.fontWeight;
  mirror.style.fontStyle = style.fontStyle;
  // 与 textarea 一样使用无单位行高，避免像素小数取整在长文中累积偏移。
  mirror.style.lineHeight = String(parseFloat(style.lineHeight) / parseFloat(style.fontSize));
  mirror.style.letterSpacing = style.letterSpacing;
  mirror.style.wordSpacing = style.wordSpacing;
  mirror.style.textTransform = style.textTransform;
  mirror.style.textIndent = style.textIndent;
  mirror.style.whiteSpace = "pre-wrap";
  mirror.style.wordBreak = style.wordBreak;
  mirror.style.overflowWrap = "break-word";
  mirror.style.tabSize = style.tabSize || "4";

  const padLeft = parseFloat(style.paddingLeft) || 0;
  const padRight = parseFloat(style.paddingRight) || 0;
  const innerWidth = input.clientWidth - padLeft - padRight;
  if (innerWidth <= 0) return;
  mirror.style.width = `${innerWidth}px`;

  mirror.innerHTML = lines.map((line) => `<div>${escapeHtml(line) || "&#8203;"}</div>`).join("");

  const caret = input.selectionStart || 0;
  const beforeCaret = text.slice(0, caret);
  const activeLineIndex = beforeCaret.split("\n").length - 1;

  elements.lineNumbersGutter.style.paddingTop = style.paddingTop;
  elements.lineNumbersGutter.style.paddingBottom = style.paddingBottom;
  elements.lineNumbersGutter.style.lineHeight = style.lineHeight;
  const children = mirror.children;
  const rows = document.createDocumentFragment();
  for (let i = 0; i < count; i++) {
    const isActive = i === activeLineIndex ? " active" : "";
    const row = document.createElement("div");
    row.className = `gutter-line${isActive}`;
    row.dataset.line = String(i + 1);
    row.textContent = String(i + 1);
    row.style.height = `${children[i].getBoundingClientRect().height}px`;
    rows.append(row);
  }
  elements.lineNumbersGutter.replaceChildren(rows);
  elements.lineNumbersGutter.scrollTop = input.scrollTop;
}

let lineNumbersFrame = null;
function scheduleLineNumbers() {
  if (lineNumbersFrame !== null) return;
  lineNumbersFrame = window.requestAnimationFrame(() => {
    lineNumbersFrame = null;
    updateLineNumbers();
  });
}

function setLineNumbersVisible(visible) {
  state.showLineNumbers = visible;
  elements.editorBody.classList.toggle("show-line-numbers", visible);
  elements.lineNumbersButton.setAttribute("aria-pressed", String(visible));
  scheduleLineNumbers();
  syncViewState();
}

function viewStateKey() {
  return `story_dashboard_view:${state.workspace.workspace.path}`;
}

function syncViewState({ push = false } = {}) {
  if (!state.restored) return;
  const saved = {
    view: state.activeView,
    file: state.activeFile?.path || null,
    mode: state.mode,
    showLineNumbers: state.showLineNumbers,
  };
  try {
    localStorage.setItem(viewStateKey(), JSON.stringify(saved));
  } catch {}
  const url = new URL(window.location.href);
  url.searchParams.set("view", saved.view);
  if (saved.file) {
    url.searchParams.set("file", saved.file);
    url.searchParams.set("mode", saved.mode);
  } else {
    url.searchParams.delete("file");
    url.searchParams.delete("mode");
  }
  if (state.overview) {
    url.searchParams.set("overview", state.overview.project);
    url.searchParams.set("otab", state.overview.tab);
  } else {
    url.searchParams.delete("overview");
    url.searchParams.delete("otab");
  }
  // 打开总览记一条历史，浏览器后退能回到原来的文稿；其余变化只改当前这条。
  if (push) window.history.pushState({ overview: true }, "", url);
  else window.history.replaceState(window.history.state ?? null, "", url);
}

function readingPane() {
  return state.mode === "preview" ? elements.previewPane : elements.editorInput;
}

function saveReadingPosition() {
  if (!state.restored || !state.activeFile) return;
  const pane = readingPane();
  if (!pane.clientHeight) return;
  const position = { file: state.activeFile.path, mode: state.mode, top: pane.scrollTop };
  if (state.mode === "edit") {
    position.start = pane.selectionStart;
    position.end = pane.selectionEnd;
  }
  try { sessionStorage.setItem(viewStateKey(), JSON.stringify(position)); } catch {}
}

window.addEventListener("pagehide", saveReadingPosition);
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") saveReadingPosition();
});

function restoreReadingPosition() {
  let position;
  try { position = JSON.parse(sessionStorage.getItem(viewStateKey())); } catch {}
  const file = state.activeFile;
  if (!file || position?.file !== file.path || position.mode !== state.mode) return;
  const pane = readingPane();
  // 等本次打开文稿的聚焦和行号布局完成，再恢复阅读位置。
  window.requestAnimationFrame(() => {
    if (state.activeFile !== file || readingPane() !== pane) return;
    if (state.mode === "edit" && Number.isInteger(position.start) && Number.isInteger(position.end)) {
      pane.setSelectionRange(position.start, position.end);
      updateCursorPosition();
    }
    if (Number.isFinite(position.top)) pane.scrollTop = position.top;
  });
}

async function restoreViewState() {
  let saved = {};
  try {
    saved = JSON.parse(localStorage.getItem(viewStateKey())) || {};
  } catch {}
  const params = new URLSearchParams(window.location.search);
  // 显式链接优先于这个工作区上次打开的文稿。
  const linked = ["view", "file", "mode"].some((key) => params.has(key));
  const file = linked ? params.get("file") : saved.file;
  const mode = state.readOnly || (linked ? params.get("mode") : saved.mode) === "preview" ? "preview" : "edit";
  const requestedView = linked ? params.get("view") : saved.view;
  const defaultView = state.workspace.libraries.length ? "libraries" : "projects";
  const view = ["libraries", "projects"].includes(requestedView)
    ? requestedView
    : typeof file === "string" ? deduceViewForPath(file) : defaultView;
  setLineNumbersVisible(saved.showLineNumbers !== false);
  setMode(mode);
  if (typeof file === "string" && file) await openFile(file, { force: true });
  setActiveView(view);
  state.restored = true;
  restoreReadingPosition();
  const overview = params.get("overview");
  if (overview) void openOverview(overview, { tab: params.get("otab"), push: false });
  syncViewState();
}

// 章号从文件名读取。区间细纲读到末章后，再跳到下一个已有的细纲。
function chapterNumbers(directory, name) {
  const match = directory.endsWith("/正文") || directory === "正文"
    ? /^第(\d+)章.*\.(?:md|txt)$/i.exec(name)
    : directory.endsWith("/大纲") || directory === "大纲"
      ? /^细纲_第(\d+)(?:[-–—~～至到]第?(\d+))?章.*\.(?:md|txt)$/i.exec(name)
      : null;
  if (!match) return null;
  const start = Number(match[1]);
  const end = Number(match[2] || match[1]);
  return Number.isSafeInteger(end) && end >= start ? { start, end } : null;
}

const chapterDirectoryCache = new Map();

async function readChapterDirectory(directory) {
  const chapters = [];
  const params = new URLSearchParams({ path: directory });
  do {
    const page = await requestJson(`/api/tree?${params}`);
    for (const entry of page.entries) {
      const numbers = entry.editable && chapterNumbers(directory, entry.name);
      if (numbers) chapters.push({ ...numbers, path: entry.path, name: entry.name });
    }
    if (!page.nextCursor) break;
    params.set("cursor", page.nextCursor);
  } while (true);
  return chapters.sort((a, b) => a.start - b.start || a.end - b.end || a.name.localeCompare(b.name));
}

async function updateNextChapter() {
  const file = state.activeFile;
  const link = elements.nextChapter;
  link.hidden = true;
  if (!file) return;
  const directory = file.path.slice(0, file.path.lastIndexOf("/"));
  const current = chapterNumbers(directory, file.name);
  if (!current) return;
  let pending = chapterDirectoryCache.get(directory);
  if (!pending) {
    pending = readChapterDirectory(directory);
    chapterDirectoryCache.set(directory, pending);
  }
  let chapters;
  try {
    chapters = await pending;
  } catch {
    if (chapterDirectoryCache.get(directory) === pending) chapterDirectoryCache.delete(directory);
    return;
  }
  if (state.activeFile !== file || chapterDirectoryCache.get(directory) !== pending) return;
  const following = current.end + 1;
  const next = chapters.find((chapter) => chapter.start <= following && chapter.end >= following) ||
    chapters.find((chapter) => chapter.start > current.end);
  if (!next) {
    // 读到最后一章时不留缓存，下次打开能看到期间新写的章节。
    chapterDirectoryCache.delete(directory);
    return;
  }
  const params = new URLSearchParams({ file: next.path, mode: state.mode });
  link.href = `?${params}`;
  link.dataset.path = next.path;
  link.textContent = file.name.startsWith("细纲_") ? "下一章细纲" : "下一章正文";
  link.title = next.name;
  link.hidden = false;
}

function expandParentDirs(filePath) {
  if (!filePath) return;
  const parts = filePath.split("/");
  let current = "";
  // 工作区根本身是项目时，首层节点路径是 "."。
  state.expandedDirs.add(".");
  state.collapsedDirs.delete(".");
  for (let i = 0; i < parts.length - 1; i++) {
    current = current ? `${current}/${parts[i]}` : parts[i];
    state.expandedDirs.add(current);
    state.collapsedDirs.delete(current);
  }
}

function deduceViewForPath(filePath) {
  if (!state.workspace || !filePath) return state.activeView;
  const containsFile = ({ path }) => path === "." || filePath.startsWith(`${path}/`);
  if (state.workspace.libraries.some(containsFile)) {
    return "libraries";
  }
  if (state.workspace.projects.some(containsFile)) {
    return "projects";
  }
  return state.activeView;
}

async function openFile(path, { force = false, selection } = {}) {
  if (state.loadingFile || state.deleting || (!force && !confirmDiscard())) return;
  state.loadingFile = true;
  syncActionAvailability();
  elements.fileTree.setAttribute("aria-busy", "true");
  try {
    const file = await requestJson(`/api/file?path=${encodeURIComponent(path)}`);
    const normalized = normalizeEol(file.content);
    file.eol = detectEol(file.content);
    file.content = normalized;
    const sameFile = state.activeFile?.path === file.path;
    const { selectionStart, selectionEnd } = selection || elements.editorInput;
    state.activeFile = file;
    void updateNextChapter();
    if (!sameFile) state.review = { path: file.path, version: null, items: [] };
    void loadReview(file);
    state.originalContent = normalized;
    elements.editorInput.value = normalized;
    if (sameFile) {
      elements.editorInput.setSelectionRange(selectionStart, selectionEnd);
    } else {
      elements.editorInput.setSelectionRange(0, 0);
      // 两个阅读面板都要在下次显示时回到新文稿开头。
      delete elements.editorInput.dataset.documentPath;
      delete elements.previewPane.dataset.documentPath;
    }
    elements.editorTitle.textContent = file.name;
    if (elements.encodingLabel) {
      elements.encodingLabel.textContent = formatEolLabel(file.eol);
    }
    renderBreadcrumbs(file.path);
    setDirty(false);
    state.revealTreePath = file.path;
    expandParentDirs(file.path);
    setActiveView(deduceViewForPath(file.path));
    updateDocumentMeta();
    updateCursorPosition();
    if (state.overview) hideOverview();
    elements.editorEmpty.hidden = true;
    elements.editorWorkspace.hidden = false;
    document.body.classList.add("document-open");
    setMode(state.mode);
    syncActiveRow();
    syncViewState();
    scheduleLineNumbers();
    if (state.mode === "edit") window.requestAnimationFrame(() => elements.editorInput.focus());
  } catch (error) {
    showToast(error.message, "error");
  } finally {
    state.loadingFile = false;
    syncActionAvailability();
    elements.fileTree.removeAttribute("aria-busy");
  }
}

// 故事总览：渲染在 overview.js，这里只管取数、显示隐藏、地址栏和跳回原文件。
const OVERVIEW_TABS = ["people", "progress", "threads"];
const phoneLayout = window.matchMedia("(max-width: 720px)");

function overviewTab(value) {
  return OVERVIEW_TABS.includes(value) ? value : "people";
}

function syncOverviewRows() {
  elements.fileTree.querySelectorAll(".overview-row").forEach((row) => {
    const current = state.overview?.project === row.dataset.project;
    row.dataset.active = String(current);
    if (current) row.setAttribute("aria-current", "page");
    else row.removeAttribute("aria-current");
  });
}

function showOverviewPanel() {
  elements.editorEmpty.hidden = true;
  elements.editorWorkspace.hidden = true;
  elements.overviewPanel.hidden = false;
  document.body.classList.add("document-open", "overview-open");
  syncOverviewRows();
}

function hideOverview() {
  state.overview = null;
  state.overviewSequence += 1;
  elements.overviewPanel.hidden = true;
  elements.overviewPanel.replaceChildren();
  document.body.classList.remove("overview-open");
  elements.editorWorkspace.hidden = !state.activeFile;
  elements.editorEmpty.hidden = Boolean(state.activeFile);
  syncOverviewRows();
}

function renderOverviewPanel({ focusTab = false } = {}) {
  const overview = state.overview;
  const view = window.StoryOverview;
  if (!overview) return;
  if (!view) {
    // overview.js 没加载出来（网络中断、浏览器拦截）时给一句白话提示，不留空白页。
    const message = document.createElement("p");
    message.className = "ov-empty overview-fallback";
    message.textContent = "故事总览没有加载出来，请刷新页面再试。";
    const back = document.createElement("button");
    back.type = "button";
    back.className = "secondary-button";
    back.textContent = "返回";
    back.addEventListener("click", closeOverview);
    elements.overviewPanel.replaceChildren(message, back);
    return;
  }
  if (!overview.data) {
    view.message(elements.overviewPanel, overview.project.split("/").pop(), overview.error || "正在整理人物、进程和伏笔…", closeOverview);
    return;
  }
  view.render(elements.overviewPanel, overview.data, {
    tab: overview.tab,
    focusTab,
    readOnly: state.readOnly,
    canOpen: (path) => Boolean(path) && (!state.readOnly || /\.(md|txt)$/i.test(path)),
    openSource: openOverviewSource,
    onClose: closeOverview,
    onTab: (tab, { focus = false } = {}) => {
      overview.tab = overviewTab(tab);
      renderOverviewPanel({ focusTab: focus });
      syncViewState();
    },
  });
}

async function openOverview(project, { tab, push = true, focus = push } = {}) {
  if (typeof project !== "string" || !project) return;
  const sameProject = state.overview?.project === project;
  const nextTab = overviewTab(tab ?? state.overview?.tab);
  const pushHistory = push && !state.overview;
  state.overview = { project, tab: nextTab, data: sameProject ? state.overview.data : null, error: "" };
  const sequence = ++state.overviewSequence;
  showOverviewPanel();
  renderOverviewPanel();
  syncViewState({ push: pushHistory });
  try {
    const data = await requestJson(`/api/overview?project=${encodeURIComponent(project)}`);
    if (sequence !== state.overviewSequence) return;
    state.overview.data = data;
  } catch (error) {
    if (sequence !== state.overviewSequence) return;
    state.overview.error = error.message;
    showToast(error.message, "error");
  }
  renderOverviewPanel();
  if (focus && sequence === state.overviewSequence) {
    elements.overviewPanel.querySelector(".overview-back")?.focus({ preventScroll: true });
  }
}

function closeOverview() {
  if (!state.overview) return;
  // 总览是这个页面里打开的，就退回打开前那条历史；从链接直接进来的，原地关掉。
  if (window.history.state?.overview) {
    window.history.back();
    return;
  }
  hideOverview();
  if (phoneLayout.matches || !state.activeFile) document.body.classList.remove("document-open");
  syncViewState();
}

window.addEventListener("popstate", () => {
  if (!state.restored) return;
  const params = new URLSearchParams(window.location.search);
  const project = params.get("overview");
  if (project) {
    if (state.overview?.project === project) {
      state.overview.tab = overviewTab(params.get("otab"));
      renderOverviewPanel();
    } else {
      void openOverview(project, { tab: params.get("otab"), push: false });
    }
  } else if (state.overview) {
    hideOverview();
    if (phoneLayout.matches || !state.activeFile) document.body.classList.remove("document-open");
  }
});

// 从总览跳到原文件：先记一条历史，后退还能回到总览。
async function openOverviewSource(path, line) {
  if (!path || state.loadingFile || !confirmDiscard()) return;
  window.history.pushState(null, "", window.location.href);
  await openFile(path, { force: true });
  if (state.activeFile?.path !== path) {
    window.history.back();
    return;
  }
  if (Number.isInteger(line) && line > 1) {
    window.requestAnimationFrame(() => window.requestAnimationFrame(() => jumpToLine(line)));
  }
}

function jumpToLine(line) {
  if (state.mode === "preview") {
    let target = null;
    elements.previewPane.querySelectorAll("[data-line]").forEach((block) => {
      if (Number(block.dataset.line) <= line) target = block;
    });
    if (!target) return;
    target.scrollIntoView({ block: "start" });
    target.classList.add("review-flash");
    window.setTimeout(() => target.classList.remove("review-flash"), 1600);
    return;
  }
  const input = elements.editorInput;
  const lines = input.value.split("\n");
  const offset = lines.slice(0, line - 1).reduce((total, text) => total + text.length + 1, 0);
  // 量出这一行之前的内容有多高，再把它滚到编辑区上部；折行的长段落也算得准。
  const full = input.value;
  input.value = full.slice(0, offset);
  const before = input.scrollHeight;
  input.value = full;
  input.setSelectionRange(offset, offset);
  input.scrollTop = before <= input.clientHeight ? 0 : before - input.clientHeight / 4;
  input.focus({ preventScroll: true });
  updateCursorPosition();
  scheduleLineNumbers();
}

function escapeHtml(value) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function inlineMarkdown(value) {
  const codeSpans = [];
  let placeholderPrefix = "\u0000CODE";
  while (value.includes(placeholderPrefix)) {
    placeholderPrefix += "X";
  }
  const masked = value.replace(/`([^`]+)`/g, (_, code) => {
    const index = codeSpans.push(`<code>${code}</code>`) - 1;
    return `${placeholderPrefix}${index}\u0000`;
  });
  const formatted = masked
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/__([^_]+)__/g, "<strong>$1</strong>")
    .replace(/(?<!\*)\*([^*\n]+)\*(?!\*)/g, "<em>$1</em>");
  return codeSpans.reduce(
    (result, html, index) => result.replace(`${placeholderPrefix}${index}\u0000`, () => html),
    formatted,
  );
}

function markdownTableCells(line) {
  const cells = [];
  let cell = "";
  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    if (char === "\\" && (line[i + 1] === "\\" || line[i + 1] === "|")) {
      // 成对反斜线不转义后面的列分隔符；\| 在普通文字和代码中都是单元格内容。
      cell += line[i + 1] === "|" ? "|" : "\\\\";
      i++;
    } else if (char === "|") {
      cells.push(cell.trim());
      cell = "";
    } else {
      cell += char;
    }
  }
  if (!cells.length) return null;
  cells.push(cell.trim());
  if (!cells[0] && line.trimStart().startsWith("|")) cells.shift();
  if (!cells.at(-1) && line.trimEnd().endsWith("|")) cells.pop();
  return cells;
}

function markdownToSafeHtml(markdown) {
  const lines = escapeHtml(markdown).replaceAll("\r\n", "\n").split("\n");
  const output = [];
  let inCode = false;
  let codeLines = [];
  let codeStartLine = 1;
  let listType = null;

  const closeList = () => {
    if (listType) output.push(`</${listType}>`);
    listType = null;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineNum = i + 1;
    if (line.trim().startsWith("```")) {
      closeList();
      if (inCode) {
        output.push(`<div class="preview-code-block" data-line="${codeStartLine}"><pre><code>${codeLines.join("\n")}</code></pre></div>`);
        codeLines = [];
      } else {
        codeStartLine = lineNum;
      }
      inCode = !inCode;
      continue;
    }
    if (inCode) {
      codeLines.push(line);
      continue;
    }

    const heading = line.match(/^(#{1,4})\s+(.+)$/);
    const unordered = line.match(/^\s*[-*+]\s+(.+)$/);
    const ordered = line.match(/^\s*\d+[.)]\s+(.+)$/);
    if (heading) {
      closeList();
      const level = heading[1].length;
      output.push(`<h${level} data-line="${lineNum}">${inlineMarkdown(heading[2])}</h${level}>`);
    } else if (unordered || ordered) {
      const nextType = unordered ? "ul" : "ol";
      if (listType !== nextType) {
        closeList();
        listType = nextType;
        output.push(`<${listType}>`);
      }
      output.push(`<li data-line="${lineNum}">${inlineMarkdown((unordered || ordered)[1])}</li>`);
    } else if (/^\s*([-*_])(?:\s*\1){2,}\s*$/.test(line)) {
      closeList();
      output.push(`<hr data-line="${lineNum}">`);
    } else if (line.startsWith("&gt; ")) {
      closeList();
      output.push(`<blockquote data-line="${lineNum}">${inlineMarkdown(line.slice(5))}</blockquote>`);
    } else if (line.trim()) {
      closeList();
      const header = markdownTableCells(line);
      const divider = markdownTableCells(lines[i + 1] ?? "");
      if (header?.length && header.length === divider?.length
        && divider.every((cell) => /^:?-+:?$/.test(cell))) {
        const alignments = divider.map((cell) => cell.endsWith(":")
          ? (cell.startsWith(":") ? "center" : "right") : "left");
        const tableRow = (cells, tag, sourceLine) => `<tr>${header.map((_, column) =>
          `<${tag}${tag === "th" ? ' scope="col"' : ""} data-align="${alignments[column]}"${column === 0 ? ` data-line="${sourceLine}"` : ""}>${inlineMarkdown(cells[column] ?? "")}</${tag}>`,
        ).join("")}</tr>`;
        output.push(`<div class="preview-table" tabindex="0" role="region" aria-label="表格"><table><thead>${tableRow(header, "th", lineNum)}</thead><tbody>`);
        i++; // 分隔行只定义列格式，不显示为数据行。
        while (i + 1 < lines.length) {
          const nextLine = lines[i + 1];
          if (/^\s*(?:#{1,6}\s|[-*+]\s|\d+[.)]\s|&gt;\s|```)/.test(nextLine)) break;
          const cells = markdownTableCells(nextLine);
          if (!cells?.length) break;
          i++;
          output.push(tableRow(cells, "td", i + 1));
        }
        output.push("</tbody></table></div>");
      } else {
        output.push(`<p data-line="${lineNum}">${inlineMarkdown(line)}</p>`);
      }
    } else {
      closeList();
    }
  }
  if (inCode) output.push(`<div class="preview-code-block" data-line="${codeStartLine}"><pre><code>${codeLines.join("\n")}</code></pre></div>`);
  closeList();
  return output.join("");
}

function setMode(mode) {
  if (state.readOnly) mode = "preview";
  state.mode = mode;
  if (!elements.nextChapter.hidden) {
    elements.nextChapter.href = `?${new URLSearchParams({ file: elements.nextChapter.dataset.path, mode: state.mode })}`;
  }
  elements.modeButtons.forEach((button) => {
    button.setAttribute("aria-pressed", String(button.dataset.mode === mode));
  });
  const previewing = mode === "preview";
  elements.editorContainer.hidden = previewing;
  elements.previewPane.hidden = !previewing;
  if (previewing) {
    elements.previewPane.innerHTML = markdownToSafeHtml(elements.editorInput.value);
    renderReviewMarks();
  } else {
    window.requestAnimationFrame(() => elements.editorInput.focus());
  }
  const pane = previewing ? elements.previewPane : elements.editorInput;
  if (state.activeFile && pane.dataset.documentPath !== state.activeFile.path) {
    pane.dataset.documentPath = state.activeFile.path;
    pane.scrollTop = 0;
    pane.scrollLeft = 0;
  }
  scheduleLineNumbers();
  syncViewState();
}

async function saveFile() {
  if (state.readOnly || !state.activeFile || !state.dirty || state.saving || state.deleting) return;
  // 请求发出前就把身份和正文快照下来：保存期间作者可能换文件、也可能接着敲字，
  // 收尾只允许写回这次真正送出去的那份，绝不能落到别的文稿头上。
  const file = state.activeFile;
  const sent = elements.editorInput.value;
  setSaving(true);
  try {
    const saved = await requestJson("/api/file", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        path: file.path,
        content: applyEol(sent, file.eol),
        expectedVersion: file.version,
      }),
    });
    file.mtimeMs = saved.mtimeMs;
    file.version = saved.version;
    file.size = saved.size;
    showToast(`已保存《${file.name}》`);
    if (state.activeFile !== file) return;
    state.originalContent = sent;
    // 保存途中敲进来的字仍是未保存修改，不能被这次结果抹平成「已保存」
    setDirty(elements.editorInput.value !== sent);
    updateDocumentMeta();
  } catch (error) {
    if (state.activeFile !== file) {
      showToast(`《${file.name}》保存失败：${error.message}`, "error");
      return;
    }
    setDirty(true);
    if (error instanceof ApiError && error.status === 409) {
      // 对话框关闭把焦点还给编辑区时，浏览器会把光标重置到开头，先记下来。
      const { selectionStart, selectionEnd } = elements.editorInput;
      conflictSelection = { selectionStart, selectionEnd };
      elements.conflictDialog.showModal();
    } else {
      showToast(error.message, "error");
    }
  } finally {
    setSaving(false);
  }
}

async function deleteFile() {
  if (state.readOnly || !state.activeFile || state.saving || state.deleting) return;
  const file = state.activeFile;
  const warning = state.dirty
    ? `《${file.name}》还有未保存修改。删除会永久移除磁盘文件并丢弃这些修改，且无法撤销。确定删除吗？`
    : `确定永久删除《${file.name}》吗？此操作无法撤销。`;
  if (!window.confirm(warning)) return;

  state.deleting = true;
  syncActionAvailability();
  try {
    await requestJson("/api/file", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        path: file.path,
        expectedVersion: file.version,
      }),
    });
    if (state.activeFile === file) {
      state.activeFile = null;
      state.originalContent = "";
      elements.editorInput.value = "";
      elements.editorWorkspace.hidden = true;
      elements.editorEmpty.hidden = false;
      document.body.classList.remove("document-open");
      state.review = { path: null, version: null, items: [] };
      renderReviews();
      setDirty(false);
      syncViewState();
    }
    await loadWorkspace();
    showToast(`已删除《${file.name}》`);
  } catch (error) {
    showToast(error.message, "error");
  } finally {
    state.deleting = false;
    syncActionAvailability();
  }
}

// 批注：在预览里点一段标「同意」或「要改」，存到 .story/review/，原文不动，之后由写作助手按批注修改。
const REVIEW_VERDICT_LABELS = { agree: "同意", change: "要改" };
const REVIEW_QUOTE_LENGTH = 120;
let reviewComposer = null;
const reviewAnchors = new Map();

function reviewBlockText(block) {
  const clone = block.cloneNode(true);
  clone.querySelectorAll(".review-badges").forEach((node) => node.remove());
  return clone.textContent.replace(/\s+/g, " ").trim();
}

function reviewQuote(block) {
  return [...reviewBlockText(block)].slice(0, REVIEW_QUOTE_LENGTH).join("");
}

async function loadReview(file = state.activeFile) {
  if (!file) return;
  const sequence = ++state.reviewSequence;
  let review;
  try {
    review = await requestJson(`/api/review?path=${encodeURIComponent(file.path)}`);
  } catch (error) {
    if (sequence !== state.reviewSequence || state.activeFile !== file) return;
    review = { path: file.path, version: null, items: [] };
    showToast(`批注读取失败：${error.message}`, "error");
  }
  if (sequence !== state.reviewSequence || state.activeFile !== file) return;
  state.review = review;
  renderReviews();
}

async function sendReview(method, body) {
  const file = state.activeFile;
  if (!file) return null;
  try {
    const result = await requestJson("/api/review", {
      method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: file.path, ...body }),
    });
    if (state.activeFile === file) {
      state.reviewSequence += 1;
      state.review = result;
      renderReviews();
    }
    return result;
  } catch (error) {
    showToast(error.message, "error");
    if (error instanceof ApiError && error.status === 409) await loadReview(file);
    return null;
  }
}

function reviewItems() {
  return Array.isArray(state.review?.items) ? state.review.items : [];
}

// 原文改过后行号会挪：先认行号上的那段，对不上再按引用的开头找最近的一段，都找不到才退回行号附近。
function anchorReviewBlock(item, blocks, texts) {
  const quote = String(item.quote || "").replace(/\s+/g, " ").trim();
  const lineOf = (index) => Number(blocks[index].dataset.line);
  const atLine = blocks.findIndex((_, index) => lineOf(index) === item.line);
  if (quote) {
    if (atLine >= 0 && texts[atLine].startsWith(quote)) return blocks[atLine];
    let best = -1;
    texts.forEach((text, index) => {
      if (text.startsWith(quote) && (best < 0 || Math.abs(lineOf(index) - item.line) < Math.abs(lineOf(best) - item.line))) {
        best = index;
      }
    });
    if (best >= 0) return blocks[best];
  }
  if (atLine >= 0) return blocks[atLine];
  let before = null;
  blocks.forEach((block, index) => {
    if (lineOf(index) <= item.line) before = block;
  });
  return before || blocks[0] || null;
}

function renderReviewMarks() {
  reviewAnchors.clear();
  const pane = elements.previewPane;
  if (pane.hidden) return;
  pane.querySelectorAll(".review-badges").forEach((node) => node.remove());
  pane.querySelectorAll("[data-review]").forEach((node) => delete node.dataset.review);
  const blocks = [...pane.querySelectorAll("[data-line]")];
  const texts = blocks.map(reviewBlockText);
  const grouped = new Map();
  reviewItems().forEach((item) => {
    const block = anchorReviewBlock(item, blocks, texts);
    if (!block) return;
    reviewAnchors.set(item.id, block);
    if (!grouped.has(block)) grouped.set(block, []);
    grouped.get(block).push(item);
  });
  grouped.forEach((items, block) => {
    const open = items.filter((item) => item.status !== "done");
    block.dataset.review = open.some((item) => item.verdict === "change")
      ? "change"
      : open.length ? "agree" : "done";
    const badges = document.createElement("span");
    badges.className = "review-badges";
    items.forEach((item) => {
      const badge = document.createElement("button");
      badge.type = "button";
      badge.className = "review-badge";
      badge.dataset.id = item.id;
      badge.dataset.verdict = item.verdict;
      badge.dataset.status = item.status;
      badge.textContent = item.status === "done" ? "已处理" : REVIEW_VERDICT_LABELS[item.verdict] || "批注";
      badge.title = item.note || badge.textContent;
      badges.append(badge);
    });
    if (block.tagName === "HR") block.after(badges);
    else block.append(badges);
  });
}

function renderReviewList() {
  const items = reviewItems();
  const openCount = items.filter((item) => item.status !== "done").length;
  elements.reviewCount.textContent = String(openCount);
  elements.reviewCount.hidden = openCount === 0;
  elements.reviewButton.title = openCount ? `本文有 ${openCount} 条待处理批注` : "查看本文批注";
  const rows = items.map((item) => {
    const row = document.createElement("li");
    row.className = "review-item";
    row.dataset.id = item.id;
    row.dataset.verdict = item.verdict;
    row.dataset.status = item.status;
    const head = document.createElement("div");
    head.className = "review-item-head";
    const chip = document.createElement("span");
    chip.className = "review-chip";
    chip.textContent = REVIEW_VERDICT_LABELS[item.verdict] || "批注";
    const locate = document.createElement("button");
    locate.type = "button";
    locate.className = "review-locate";
    locate.textContent = `第 ${item.line} 行`;
    locate.title = "在预览里找到这一段";
    locate.addEventListener("click", () => locateReview(item.id));
    const status = document.createElement("span");
    status.className = "review-status";
    status.textContent = item.status === "done" ? "已处理" : "待处理";
    head.append(chip, locate, status);
    row.append(head);
    for (const [className, text] of [
      ["review-quote", item.quote],
      ["review-note", item.note],
      ["review-reply", item.reply ? `处理说明：${item.reply}` : ""],
    ]) {
      if (!text) continue;
      const paragraph = document.createElement("p");
      paragraph.className = className;
      paragraph.textContent = text;
      row.append(paragraph);
    }
    // 其他设备只能改、删自己留下的批注；电脑上的批注在这里只读。
    if (state.readOnly && item.from !== "lan") return row;
    const actions = document.createElement("div");
    actions.className = "review-item-actions";
    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "secondary-button";
    toggle.textContent = item.status === "done" ? "重新打开" : "标为已处理";
    toggle.addEventListener("click", () =>
      sendReview("PUT", {
        id: item.id,
        expectedVersion: state.review.version,
        changes: { status: item.status === "done" ? "open" : "done" },
      }),
    );
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "secondary-button review-remove";
    remove.textContent = "删除";
    remove.addEventListener("click", () => {
      if (!window.confirm("确定删除这条批注吗？")) return;
      void sendReview("DELETE", { id: item.id, expectedVersion: state.review.version });
    });
    actions.append(toggle, remove);
    row.append(actions);
    return row;
  });
  elements.reviewList.replaceChildren(...rows);
}

function renderReviews() {
  renderReviewList();
  if (state.mode === "preview") renderReviewMarks();
}

function setReviewPanelOpen(open) {
  elements.reviewPanel.hidden = !open;
  elements.reviewButton.setAttribute("aria-expanded", String(open));
}

function locateReview(id) {
  if (state.mode !== "preview") setMode("preview");
  const block = reviewAnchors.get(id);
  if (!block) return;
  if (window.matchMedia("(max-width: 720px)").matches) setReviewPanelOpen(false);
  block.scrollIntoView({ block: "center", behavior: "smooth" });
  block.classList.add("review-flash");
  window.setTimeout(() => block.classList.remove("review-flash"), 1600);
}

function closeReviewComposer() {
  elements.previewPane.querySelectorAll(".review-target").forEach((node) => node.classList.remove("review-target"));
  reviewComposer?.remove();
}

function buildReviewComposer() {
  const composer = document.createElement("div");
  composer.className = "review-composer";
  composer.setAttribute("role", "group");
  composer.setAttribute("aria-label", "批注这一段");
  composer.innerHTML = `
    <p class="review-composer-quote"></p>
    <div class="review-verdicts">
      <button type="button" data-verdict="agree" aria-pressed="false">同意</button>
      <button type="button" data-verdict="change" aria-pressed="false">要改</button>
    </div>
    <label class="review-note-field">
      <span>备注（可不填）</span>
      <textarea rows="2" maxlength="2000" placeholder="想怎么改、为什么"></textarea>
    </label>
    <div class="review-composer-actions">
      <button type="button" class="secondary-button" data-action="cancel">取消</button>
      <button type="button" class="save-button" data-action="save" disabled>保存批注</button>
    </div>`;
  const save = composer.querySelector("[data-action='save']");
  composer.querySelectorAll("[data-verdict]").forEach((button) => {
    button.addEventListener("click", () => {
      composer.dataset.verdict = button.dataset.verdict;
      composer.querySelectorAll("[data-verdict]").forEach((other) => {
        other.setAttribute("aria-pressed", String(other === button));
      });
      save.disabled = false;
    });
  });
  composer.querySelector("[data-action='cancel']").addEventListener("click", closeReviewComposer);
  save.addEventListener("click", async () => {
    if (!composer.dataset.verdict) return;
    save.disabled = true;
    const saved = await sendReview("POST", {
      item: {
        line: Number(composer.dataset.line),
        quote: composer.dataset.quote,
        verdict: composer.dataset.verdict,
        note: composer.querySelector("textarea").value.trim(),
      },
    });
    save.disabled = false;
    if (saved) {
      closeReviewComposer();
      showToast("批注已保存");
    }
  });
  return composer;
}

function openReviewComposer(block) {
  closeReviewComposer();
  reviewComposer ||= buildReviewComposer();
  const composer = reviewComposer;
  const quote = reviewQuote(block);
  composer.dataset.line = block.dataset.line;
  composer.dataset.quote = quote;
  delete composer.dataset.verdict;
  composer.querySelectorAll("[data-verdict]").forEach((button) => button.setAttribute("aria-pressed", "false"));
  composer.querySelector("[data-action='save']").disabled = true;
  composer.querySelector("textarea").value = "";
  composer.querySelector(".review-composer-quote").textContent = `第 ${block.dataset.line} 行：${quote || "（空白段落）"}`;
  block.classList.add("review-target");
  // 表格和列表里的批注框放在整块后面，不打断表格行和列表结构。
  const host = block.closest(".preview-table") || block.closest("ul, ol") || block;
  host.after(composer);
  composer.querySelector("[data-verdict]").focus({ preventScroll: true });
  composer.scrollIntoView({ block: "nearest" });
}

elements.previewPane.addEventListener("click", (event) => {
  const target = event.target;
  if (!(target instanceof Element) || target.closest(".review-composer")) return;
  const badge = target.closest(".review-badge");
  if (badge) {
    setReviewPanelOpen(true);
    const row = elements.reviewList.querySelector(`[data-id="${badge.dataset.id}"]`);
    row?.scrollIntoView({ block: "nearest" });
    row?.classList.add("review-flash");
    window.setTimeout(() => row?.classList.remove("review-flash"), 1600);
    return;
  }
  if (!window.getSelection()?.isCollapsed) return;
  const block = target.closest("[data-line]") || target.closest("tr")?.querySelector("[data-line]");
  if (block && elements.previewPane.contains(block)) openReviewComposer(block);
});

elements.reviewButton.addEventListener("click", () => {
  setReviewPanelOpen(elements.reviewPanel.hidden);
});
elements.reviewCloseButton.addEventListener("click", () => setReviewPanelOpen(false));
elements.logoutButton.addEventListener("click", async () => {
  await fetch("/logout", { method: "POST" }).catch(() => {});
  window.location.assign("/");
});

async function searchWorkspace(query, sequence) {
  state.searching = true;
  renderTree();
  try {
    const result = await requestJson(
      `/api/search?q=${encodeURIComponent(query)}&scope=${encodeURIComponent(state.activeView)}`,
    );
    if (sequence !== state.searchSequence) return;
    state.searchResults = result.results;
    state.searchTruncation = result.truncated
      ? {
          ...(result.truncation || {
            byResults: true,
            byNodes: false,
            byDepth: false,
            byReadError: false,
          }),
          scanErrors: result.scanErrors || [],
          limits: result.limits,
        }
      : null;
  } catch (error) {
    if (sequence !== state.searchSequence) return;
    state.searchResults = [];
    state.searchTruncation = null;
    showToast(error.message, "error");
  } finally {
    if (sequence === state.searchSequence) {
      state.searching = false;
      renderTree();
    }
  }
}

function scheduleSearch() {
  window.clearTimeout(state.searchTimer);
  const query = state.filter.trim();
  state.searchSequence += 1;
  const sequence = state.searchSequence;
  if (!query) {
    state.searching = false;
    state.searchResults = [];
    state.searchTruncation = null;
    renderTree();
    return;
  }
  state.searching = true;
  renderTree();
  state.searchTimer = window.setTimeout(() => searchWorkspace(query, sequence), 180);
}

function setActiveView(view) {
  state.activeView = view;
  elements.archiveTabs.forEach((tab) => {
    const selected = tab.dataset.view === view;
    tab.setAttribute("aria-selected", String(selected));
    tab.tabIndex = selected ? 0 : -1;
  });
  elements.treePanel.setAttribute(
    "aria-labelledby",
    view === "libraries" ? "librariesTab" : "projectsTab",
  );
  if (state.filter.trim()) {
    scheduleSearch();
  } else {
    renderTree();
  }
  syncViewState();
}

elements.archiveTabs.forEach((tab) => {
  tab.addEventListener("click", () => setActiveView(tab.dataset.view));
  tab.addEventListener("keydown", (event) => {
    if (!["ArrowLeft", "ArrowRight"].includes(event.key)) return;
    event.preventDefault();
    const direction = event.key === "ArrowRight" ? 1 : -1;
    const current = elements.archiveTabs.indexOf(event.currentTarget);
    const next = elements.archiveTabs.at(
      (current + direction + elements.archiveTabs.length) % elements.archiveTabs.length,
    );
    setActiveView(next.dataset.view);
    next.focus();
  });
});

elements.treeSearch.addEventListener("input", (event) => {
  state.filter = event.currentTarget.value;
  scheduleSearch();
});

elements.treeSearch.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    event.currentTarget.value = "";
    state.filter = "";
    scheduleSearch();
  }
});

elements.refreshButton.addEventListener("click", () => loadWorkspace({ announce: true }));

elements.themeButton.addEventListener("click", () => {
  themeChoice = effectiveTheme() === "dark" ? "light" : "dark";
  try {
    localStorage.setItem(THEME_KEY, themeChoice);
  } catch {}
  applyTheme();
});

systemDark.addEventListener("change", applyTheme);
elements.mobileBackButton.addEventListener("click", () => {
  saveReadingPosition();
  document.body.classList.remove("document-open");
  state.revealTreePath = state.activeFile?.path;
  window.requestAnimationFrame(() => {
    elements.treeSearch.focus({ preventScroll: true });
    revealCurrentRow();
  });
});
elements.nextChapter.addEventListener("click", (event) => {
  if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  if (!state.saving) void openFile(elements.nextChapter.dataset.path);
});
elements.saveButton.addEventListener("click", saveFile);
elements.deleteButton.addEventListener("click", deleteFile);

elements.editorInput.addEventListener("input", () => {
  setDirty(elements.editorInput.value !== state.originalContent);
  updateDocumentMeta();
  updateCursorPosition();
  scheduleLineNumbers();
});

elements.editorInput.addEventListener("scroll", () => {
  elements.lineNumbersGutter.scrollTop = elements.editorInput.scrollTop;
}, { passive: true });

elements.lineNumbersButton.addEventListener("click", () => {
  setLineNumbersVisible(!state.showLineNumbers);
});

new ResizeObserver(scheduleLineNumbers).observe(elements.editorInput);
document.fonts.ready.then(scheduleLineNumbers);

["click", "keyup", "select"].forEach((eventName) => {
  elements.editorInput.addEventListener(eventName, updateCursorPosition);
});

elements.modeButtons.forEach((button) => {
  button.addEventListener("click", () => setMode(button.dataset.mode));
});

let conflictSelection;
elements.conflictDialog.addEventListener("close", () => {
  if (elements.conflictDialog.returnValue === "reload" && state.activeFile) {
    openFile(state.activeFile.path, { force: true, selection: conflictSelection });
  }
});

document.addEventListener("keydown", (event) => {
  const modifier = event.metaKey || event.ctrlKey;
  if (modifier && event.key.toLocaleLowerCase() === "s") {
    event.preventDefault();
    saveFile();
  }
  if (modifier && event.key.toLocaleLowerCase() === "k") {
    event.preventDefault();
    elements.treeSearch.focus();
    elements.treeSearch.select();
  }
});

window.addEventListener("beforeunload", (event) => {
  if (state.dirty) {
    event.preventDefault();
    event.returnValue = "";
  }
});

loadWorkspace();

window.addEventListener("load", () => {
  const desk = document.querySelector(".desk");
  const shell = document.querySelector(".app-shell");
  const divider = document.querySelector("#paneDivider");
  const panel = document.querySelector("#archivePanel");
  const key = "oh-story.directory-width-ratio";
  let ratio;
  try { ratio = Number(localStorage.getItem(key)); } catch {}
  if (ratio > 0 && ratio < 1) shell.style.setProperty("--directory-width", ratio * 100 + "%");

  function updateValue() {
    const width = desk.clientWidth;
    if (width <= 0 || !divider.offsetWidth) return;
    divider.setAttribute("aria-valuemin", Math.round(18000 / width));
    divider.setAttribute("aria-valuemax", Math.round(100 * (width - 330) / width));
    divider.setAttribute("aria-valuenow", Math.round(100 * panel.offsetWidth / width));
  }

  function resize(pixels) {
    const width = desk.clientWidth;
    ratio = Math.max(180, Math.min(width - 330, pixels)) / width;
    shell.style.setProperty("--directory-width", ratio * 100 + "%");
    updateValue();
  }

  function persist() {
    try { localStorage.setItem(key, String(ratio)); } catch {}
  }

  let grabOffset = 0;
  divider.addEventListener("pointerdown", (event) => {
    if (!event.isPrimary || event.button !== 0) return;
    grabOffset = event.clientX - divider.getBoundingClientRect().left;
    divider.setPointerCapture(event.pointerId);
    divider.dataset.dragging = "";
  });
  divider.addEventListener("pointermove", (event) => {
    if (divider.hasPointerCapture(event.pointerId)) {
      resize(event.clientX - desk.getBoundingClientRect().left - grabOffset);
    }
  });
  divider.addEventListener("lostpointercapture", () => {
    delete divider.dataset.dragging;
    if (ratio > 0) persist();
  });
  divider.addEventListener("keydown", (event) => {
    const step = event.shiftKey ? 64 : 16;
    const widths = { ArrowLeft: panel.offsetWidth - step, ArrowRight: panel.offsetWidth + step,
      Home: 180, End: desk.clientWidth - 330 };
    if (!Object.hasOwn(widths, event.key)) return;
    event.preventDefault();
    resize(widths[event.key]);
    persist();
  });
  new ResizeObserver(updateValue).observe(desk);
});
