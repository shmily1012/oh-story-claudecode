#!/usr/bin/env node

import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { createServer } from "node:http";
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { extname, basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { networkInterfaces } from "node:os";
import { fileURLToPath } from "node:url";
import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import { buildStoryOverview } from "./dashboard-overview.mjs";

const MODULE_PATH = fileURLToPath(import.meta.url);
const ASSET_DIR = fileURLToPath(new URL("../assets/", import.meta.url));
const EDITABLE_EXTENSIONS = new Set([".md", ".txt", ".json", ".yaml", ".yml", ".toml"]);
const LONG_PROJECT_DIRECTORY_MARKERS = new Set(["正文", "大纲", "设定", "追踪"]);
const SHORT_PROJECT_BODY_FILE = "正文.md";
const SHORT_PROJECT_COMPANION_FILES = new Set(["小节大纲.md", "设定.md"]);
const IGNORED_DIRECTORIES = new Set([
  ".git",
  ".omc",
  ".omx",
  ".claude",
  ".codex",
  ".opencode",
  ".zcode",
  ".agents",
  "node_modules",
  "test-results",
  "playwright-report",
  "__pycache__",
]);
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_REQUEST_BYTES = MAX_FILE_BYTES + 64 * 1024;
const DIRECTORY_PAGE_SIZE = 200;
const MAX_SEARCH_RESULTS = 100;
const MAX_SEARCH_NODES = 5000;
const MAX_SEARCH_DEPTH = 20;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);
const FILE_MUTATION_TAILS = new Map();
const REVIEW_VERDICTS = new Set(["agree", "change"]);
const REVIEW_STATUSES = new Set(["open", "done"]);
const MAX_REVIEW_ITEMS = 500;
const MAX_REVIEW_TEXT = 2000;
const MAX_REVIEW_QUOTE = 120;
const MAX_REVIEW_FILES = 5000;
// 去掉 0/o/1/l/i 这类手机上容易看错的字符。
const PASSPHRASE_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";
const MIN_PASSPHRASE_LENGTH = 12;
const MAX_FAILED_LOGINS = 5;
const MAX_GLOBAL_FAILED_LOGINS = 30;
const LOGIN_LOCK_MS = 60_000;
const SESSION_IDLE_MS = 12 * 60 * 60 * 1000;
const MAX_SESSIONS = 100;

const CONTENT_TYPES = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml; charset=utf-8",
};

export class DashboardError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = "DashboardError";
    this.status = status;
    this.code = code;
  }
}

function isPathInside(candidate, root) {
  const relation = relative(root, candidate);
  return relation === "" || (!relation.startsWith(`..${sep}`) && relation !== ".." && !isAbsolute(relation));
}

function toPosixPath(value) {
  return value.split(sep).join("/");
}

function isEditableFile(name) {
  return EDITABLE_EXTENSIONS.has(extname(name).toLowerCase());
}

function fileVersion(content) {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

async function withSerializedFileMutation(absolutePath, operation) {
  const previous = FILE_MUTATION_TAILS.get(absolutePath) || Promise.resolve();
  let release;
  const gate = new Promise((accept) => {
    release = accept;
  });
  const tail = previous.catch(() => {}).then(() => gate);
  FILE_MUTATION_TAILS.set(absolutePath, tail);
  await previous.catch(() => {});
  try {
    return await operation();
  } finally {
    release();
    if (FILE_MUTATION_TAILS.get(absolutePath) === tail) {
      FILE_MUTATION_TAILS.delete(absolutePath);
    }
  }
}

function recordScanError(scanErrors, root, absolutePath, error) {
  const errorPath = toPosixPath(relative(root, absolutePath)) || ".";
  if (scanErrors.some((entry) => entry.path === errorPath)) {
    return;
  }
  scanErrors.push({
    path: errorPath,
    code: typeof error?.code === "string" ? error.code : "READ_ERROR",
    message: `目录无法读取，请检查访问权限或挂载状态：${errorPath}`,
  });
}

function shouldIgnoreDirectory(name) {
  return IGNORED_DIRECTORIES.has(name) || (name.startsWith(".") && name !== ".story");
}

function hasIgnoredDirectorySegment(realRoot, targetDirectory) {
  const relation = relative(realRoot, targetDirectory);
  if (!relation || relation === ".") {
    return false;
  }
  // Windows 会忽略名字末尾的点和空格（".git." 就是 ".git"），比对前先去掉。
  const segments = relation
    .split(sep)
    .filter((segment) => segment && segment !== ".")
    .map((segment) => segment.replace(/[. ]+$/, "") || segment);
  // .story/review 只经批注接口读写，目录树、搜索和文件接口都不暴露它。
  return (
    segments.some((segment) => shouldIgnoreDirectory(segment)) ||
    (segments[0] === ".story" && segments[1]?.toLowerCase() === "review")
  );
}

function compareTreeEntries(left, right) {
  if (left.type !== right.type) {
    return left.type === "directory" ? -1 : 1;
  }
  return left.name.localeCompare(right.name, "zh-CN", { numeric: true, sensitivity: "base" });
}

async function existingRealRoot(root) {
  const absolute = resolve(root);
  const info = await stat(absolute).catch(() => null);
  if (!info?.isDirectory()) {
    throw new DashboardError(400, "invalid_workspace", `工作区不存在或不是目录：${absolute}`);
  }
  return realpath(absolute);
}

export async function resolveWorkspacePath(root, requestedPath, options = {}) {
  const { editableOnly = false } = options;
  if (typeof requestedPath !== "string" || requestedPath.length === 0) {
    throw new DashboardError(400, "invalid_path", "文件路径不能为空");
  }
  if (
    requestedPath.includes("\0") ||
    isAbsolute(requestedPath) ||
    /^[A-Za-z]:[\\/]/.test(requestedPath)
  ) {
    throw new DashboardError(403, "path_outside_workspace", "只允许访问工作区内的相对路径");
  }

  const realRoot = await existingRealRoot(root);
  const candidate = resolve(realRoot, requestedPath);
  if (!isPathInside(candidate, realRoot)) {
    throw new DashboardError(403, "path_outside_workspace", "路径超出工作区");
  }
  if (hasIgnoredDirectorySegment(realRoot, dirname(candidate))) {
    throw new DashboardError(403, "directory_hidden", "该目录不会显示在 Dashboard 中");
  }

  const info = await lstat(candidate).catch((error) => {
    if (error?.code === "ENOENT") {
      throw new DashboardError(404, "file_not_found", "文件不存在");
    }
    throw error;
  });
  if (info.isSymbolicLink()) {
    throw new DashboardError(403, "symlink_not_editable", "Dashboard 不读写符号链接文件");
  }
  if (!info.isFile()) {
    throw new DashboardError(400, "not_a_file", "目标不是普通文件");
  }

  const resolvedFile = await realpath(candidate);
  if (!isPathInside(resolvedFile, realRoot)) {
    throw new DashboardError(403, "path_outside_workspace", "符号链接指向工作区外部");
  }
  if (hasIgnoredDirectorySegment(realRoot, dirname(resolvedFile))) {
    throw new DashboardError(403, "directory_hidden", "该目录不会显示在 Dashboard 中");
  }
  if (editableOnly && !isEditableFile(candidate)) {
    throw new DashboardError(415, "unsupported_file_type", "该文件类型不支持在线编辑");
  }

  return { absolutePath: candidate, resolvedFile, realRoot, info };
}

function directoryNode(absolutePath, relativePath) {
  return {
    name: basename(absolutePath),
    path: relativePath ? toPosixPath(relativePath) : ".",
    type: "directory",
    children: [],
    loaded: false,
  };
}

function assertRelativeWorkspacePath(requestedPath, label = "路径") {
  if (typeof requestedPath !== "string" || requestedPath.length === 0) {
    throw new DashboardError(400, "invalid_path", `${label}不能为空`);
  }
  if (
    requestedPath.includes("\0") ||
    isAbsolute(requestedPath) ||
    /^[A-Za-z]:[\\/]/.test(requestedPath)
  ) {
    throw new DashboardError(403, "path_outside_workspace", "只允许访问工作区内的相对路径");
  }
}

export async function resolveWorkspaceDirectory(root, requestedPath) {
  assertRelativeWorkspacePath(requestedPath, "目录路径");
  const realRoot = await existingRealRoot(root);
  const candidate = resolve(realRoot, requestedPath);
  if (!isPathInside(candidate, realRoot)) {
    throw new DashboardError(403, "path_outside_workspace", "路径超出工作区");
  }
  if (hasIgnoredDirectorySegment(realRoot, candidate)) {
    throw new DashboardError(403, "directory_hidden", "该目录不会显示在 Dashboard 中");
  }

  const info = await lstat(candidate).catch((error) => {
    if (error?.code === "ENOENT") {
      throw new DashboardError(404, "directory_not_found", "目录不存在");
    }
    throw error;
  });
  if (info.isSymbolicLink()) {
    throw new DashboardError(403, "symlink_not_readable", "Dashboard 不读取符号链接目录");
  }
  if (!info.isDirectory()) {
    throw new DashboardError(400, "not_a_directory", "目标不是目录");
  }

  const resolvedDirectory = await realpath(candidate);
  if (!isPathInside(resolvedDirectory, realRoot)) {
    throw new DashboardError(403, "path_outside_workspace", "符号链接指向工作区外部");
  }
  if (hasIgnoredDirectorySegment(realRoot, resolvedDirectory)) {
    throw new DashboardError(403, "directory_hidden", "该目录不会显示在 Dashboard 中");
  }
  return { absolutePath: candidate, realRoot };
}

function parseDirectoryCursor(value) {
  if (value === null || value === "") return 0;
  if (!/^\d+$/.test(value)) {
    throw new DashboardError(400, "invalid_cursor", "目录游标无效");
  }
  const cursor = Number(value);
  if (!Number.isSafeInteger(cursor)) {
    throw new DashboardError(400, "invalid_cursor", "目录游标无效");
  }
  return cursor;
}

function visibleDirectoryEntries(entries) {
  return entries
    .filter(
      (entry) =>
        !entry.isSymbolicLink() &&
        (!entry.isDirectory() || !shouldIgnoreDirectory(entry.name)),
    )
    .sort((left, right) =>
      compareTreeEntries(
        { name: left.name, type: left.isDirectory() ? "directory" : "file" },
        { name: right.name, type: right.isDirectory() ? "directory" : "file" },
      ),
    );
}

// 其他设备（局域网只读）只看得到不带点号的目录和 Markdown/TXT 文稿，根目录的 .mcp.json 之类一律不给。
function remoteVisible(name) {
  return !name.startsWith(".");
}

function remoteReadable(name) {
  return remoteVisible(name) && REVIEWABLE_EXTENSIONS.has(extname(name).toLowerCase());
}

export async function listWorkspaceDirectory(root, requestedPath, cursorValue = null, { remote = false } = {}) {
  const { absolutePath, realRoot } = await resolveWorkspaceDirectory(root, requestedPath);
  if (remote && hasDotSegment(relative(realRoot, absolutePath))) {
    throw new DashboardError(403, "directory_hidden", "该目录不会显示在 Dashboard 中");
  }
  const cursor = parseDirectoryCursor(cursorValue);
  const entries = await readdir(absolutePath, { withFileTypes: true }).catch(() => {
    throw new DashboardError(
      403,
      "directory_unreadable",
      `目录无法读取，请检查访问权限或挂载状态：${toPosixPath(requestedPath)}`,
    );
  });
  const visibleEntries = visibleDirectoryEntries(entries).filter(
    (entry) =>
      (!remote || remoteVisible(entry.name)) &&
      (!entry.isDirectory() || !hasIgnoredDirectorySegment(realRoot, resolve(absolutePath, entry.name))),
  );
  const page = visibleEntries.slice(cursor, cursor + DIRECTORY_PAGE_SIZE);
  const nodes = (
    await Promise.all(
      page.map(async (entry) => {
        const childAbsolute = resolve(absolutePath, entry.name);
        const childRelative = relative(realRoot, childAbsolute);
        if (entry.isDirectory()) {
          return directoryNode(childAbsolute, childRelative);
        }
        const info = await lstat(childAbsolute).catch(() => null);
        if (!info?.isFile() || info.isSymbolicLink()) return null;
        return {
          name: entry.name,
          path: toPosixPath(childRelative),
          type: "file",
          editable:
            isEditableFile(childAbsolute) && info.size <= MAX_FILE_BYTES && (!remote || remoteReadable(entry.name)),
          size: info.size,
        };
      }),
    )
  ).filter(Boolean);
  const nextOffset = cursor + page.length;
  return {
    path: toPosixPath(relative(realRoot, absolutePath)) || ".",
    entries: nodes,
    nextCursor: nextOffset < visibleEntries.length ? String(nextOffset) : null,
  };
}

async function listLibraryRoots(root, scanErrors) {
  const roots = [];
  const standardRoot = resolve(root, "拆文库");
  const standardInfo = await lstat(standardRoot).catch(() => null);
  if (standardInfo?.isDirectory() && !standardInfo.isSymbolicLink()) {
    // 单个拆文库读不动时保留其他项目，但把残缺扫描显式带回前端；空数组只能表达“确实为空”，
    // 不能再同时承担权限错误/外挂盘掉线，否则作者会把不可见文稿误当成不存在。
    const entries = await readdir(standardRoot, { withFileTypes: true }).catch((error) => {
      recordScanError(scanErrors, root, standardRoot, error);
      return [];
    });
    for (const entry of entries) {
      if (entry.isDirectory() && !entry.isSymbolicLink()) {
        roots.push({ absolutePath: resolve(standardRoot, entry.name), relativePath: `拆文库${sep}${entry.name}` });
      }
    }
  }

  // 工作区根目录读不动就没有任何可展示的树，直接给出可执行的报错，而不是静默返回空树。
  const rootEntries = await readdir(root, { withFileTypes: true }).catch(() => {
    throw new DashboardError(
      403,
      "workspace_unreadable",
      `工作区目录无法读取，请检查访问权限：${root}`,
    );
  });
  for (const entry of rootEntries) {
    if (
      entry.name.startsWith("拆文库-") &&
      entry.isDirectory() &&
      !entry.isSymbolicLink()
    ) {
      roots.push({ absolutePath: resolve(root, entry.name), relativePath: entry.name });
    }
  }

  return roots.sort((left, right) =>
    left.relativePath.localeCompare(right.relativePath, "zh-CN", { numeric: true }),
  );
}

function isUnderAnyPath(candidate, blockedPaths) {
  return blockedPaths.some((blocked) => isPathInside(candidate, blocked));
}

async function findProjectRoots(
  root,
  libraryPaths,
  scanErrors,
  currentPath = root,
  depth = 0,
  projects = [],
) {
  if (depth > 3 || isUnderAnyPath(currentPath, libraryPaths)) {
    return projects;
  }

  const entries = await readdir(currentPath, { withFileTypes: true }).catch((error) => {
    recordScanError(scanErrors, root, currentPath, error);
    return [];
  });
  const childDirectoryNames = new Set(
    entries.filter((entry) => entry.isDirectory() && !entry.isSymbolicLink()).map((entry) => entry.name),
  );
  const childFileNames = new Set(
    entries.filter((entry) => entry.isFile() && !entry.isSymbolicLink()).map((entry) => entry.name),
  );
  const isLongProject = [...LONG_PROJECT_DIRECTORY_MARKERS].some((marker) =>
    childDirectoryNames.has(marker),
  );
  const isShortProject =
    (childFileNames.has(SHORT_PROJECT_BODY_FILE) &&
      [...SHORT_PROJECT_COMPANION_FILES].some((marker) => childFileNames.has(marker))) ||
    [...SHORT_PROJECT_COMPANION_FILES].every((marker) => childFileNames.has(marker));
  if (isLongProject || isShortProject) {
    projects.push({
      absolutePath: currentPath,
      relativePath: relative(root, currentPath),
      kind: isLongProject ? "long" : "short",
    });
    return projects;
  }

  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink() || shouldIgnoreDirectory(entry.name)) {
      continue;
    }
    await findProjectRoots(
      root,
      libraryPaths,
      scanErrors,
      resolve(currentPath, entry.name),
      depth + 1,
      projects,
    );
  }
  return projects;
}

async function discoverWorkspaceRoots(realRoot) {
  const scanErrors = [];
  const libraryRoots = await listLibraryRoots(realRoot, scanErrors);
  const libraryPaths = libraryRoots.map((entry) => entry.absolutePath);
  const projectRoots = await findProjectRoots(realRoot, libraryPaths, scanErrors);
  return { libraryRoots, projectRoots, scanErrors };
}

export async function scanWorkspace(root) {
  const realRoot = await existingRealRoot(root);
  const { libraryRoots, projectRoots, scanErrors } = await discoverWorkspaceRoots(realRoot);
  const libraries = libraryRoots.map((entry) =>
    directoryNode(entry.absolutePath, entry.relativePath),
  );
  const projects = projectRoots.map((entry) => ({
    ...directoryNode(entry.absolutePath, entry.relativePath),
    kind: entry.kind,
  }));
  libraries.sort(compareTreeEntries);
  projects.sort(compareTreeEntries);

  return {
    workspace: {
      name: basename(realRoot),
      path: realRoot,
    },
    libraries,
    projects,
    scanErrors,
    stats: {
      libraries: libraries.length,
      projects: projects.length,
      files: null,
      editableFiles: null,
      onDemand: true,
    },
    limits: {
      maxFileBytes: MAX_FILE_BYTES,
      editableExtensions: [...EDITABLE_EXTENSIONS],
      directoryPageSize: DIRECTORY_PAGE_SIZE,
      maxSearchResults: MAX_SEARCH_RESULTS,
      truncated: scanErrors.length > 0,
      truncatedByReadError: scanErrors.length > 0,
    },
  };
}

export async function searchWorkspace(root, queryValue, scopeValue, { remote = false } = {}) {
  const query = typeof queryValue === "string" ? queryValue.trim() : "";
  if (!query || query.length > 100) {
    throw new DashboardError(400, "invalid_query", "搜索词长度必须在 1–100 个字符之间");
  }
  if (!["libraries", "projects"].includes(scopeValue)) {
    throw new DashboardError(400, "invalid_scope", "搜索范围必须是拆文库或写作项目");
  }

  const realRoot = await existingRealRoot(root);
  const { libraryRoots, projectRoots, scanErrors } = await discoverWorkspaceRoots(realRoot);
  const roots = scopeValue === "libraries" ? libraryRoots : projectRoots;
  const normalizedQuery = query.toLocaleLowerCase("zh-CN");
  const state = {
    nodes: 0,
    truncatedByResults: false,
    truncatedByNodes: false,
    truncatedByDepth: false,
    results: [],
    scanErrors,
  };

  async function visit(absolutePath, relativePath, depth) {
    if (state.results.length >= MAX_SEARCH_RESULTS) {
      state.truncatedByResults = true;
      return;
    }
    if (state.nodes >= MAX_SEARCH_NODES) {
      state.truncatedByNodes = true;
      return;
    }
    if (depth > MAX_SEARCH_DEPTH) {
      state.truncatedByDepth = true;
      return;
    }
    state.nodes += 1;

    const info = await lstat(absolutePath).catch((error) => {
      recordScanError(state.scanErrors, realRoot, absolutePath, error);
      return null;
    });
    if (!info || info.isSymbolicLink()) return;
    if (info.isFile()) {
      const path = toPosixPath(relativePath);
      if (basename(absolutePath).toLocaleLowerCase("zh-CN").includes(normalizedQuery)) {
        state.results.push({
          name: basename(absolutePath),
          path,
          type: "file",
          editable:
            isEditableFile(absolutePath) &&
            info.size <= MAX_FILE_BYTES &&
            (!remote || remoteReadable(basename(absolutePath))),
          size: info.size,
        });
      }
      return;
    }
    if (!info.isDirectory() || hasIgnoredDirectorySegment(realRoot, absolutePath)) return;

    const entries = await readdir(absolutePath, { withFileTypes: true }).catch((error) => {
      recordScanError(state.scanErrors, realRoot, absolutePath, error);
      return [];
    });
    for (const entry of visibleDirectoryEntries(entries)) {
      if (remote && !remoteVisible(entry.name)) continue;
      if (state.results.length >= MAX_SEARCH_RESULTS) {
        state.truncatedByResults = true;
        break;
      }
      if (state.nodes >= MAX_SEARCH_NODES) {
        state.truncatedByNodes = true;
        break;
      }
      await visit(
        resolve(absolutePath, entry.name),
        relativePath ? `${relativePath}${sep}${entry.name}` : entry.name,
        depth + 1,
      );
    }
  }

  for (const entry of roots) {
    await visit(entry.absolutePath, entry.relativePath, 0);
    if (state.truncatedByResults || state.truncatedByNodes) break;
  }
  state.results.sort(compareTreeEntries);
  const truncated =
    state.truncatedByResults ||
    state.truncatedByNodes ||
    state.truncatedByDepth ||
    state.scanErrors.length > 0;
  return {
    query,
    scope: scopeValue,
    results: state.results,
    truncated,
    truncation: {
      byResults: state.truncatedByResults,
      byNodes: state.truncatedByNodes,
      byDepth: state.truncatedByDepth,
      byReadError: state.scanErrors.length > 0,
    },
    scanErrors,
    limits: {
      maxResults: MAX_SEARCH_RESULTS,
      maxNodes: MAX_SEARCH_NODES,
      maxDepth: MAX_SEARCH_DEPTH,
    },
  };
}

async function readJsonBody(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_REQUEST_BYTES) {
      throw new DashboardError(413, "request_too_large", "保存内容超过 2 MiB 限制");
    }
    chunks.push(chunk);
  }

  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new DashboardError(400, "invalid_json", "请求正文不是有效 JSON");
  }
}

function responseHeaders(contentType) {
  return {
    "Cache-Control": "no-store",
    "Content-Security-Policy":
      "default-src 'self'; base-uri 'none'; connect-src 'self'; img-src 'self' data:; object-src 'none'; script-src 'self'; style-src 'self'",
    "Content-Type": contentType,
    "Cross-Origin-Resource-Policy": "same-origin",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
  };
}

function sendJson(response, status, payload) {
  response.writeHead(status, responseHeaders("application/json; charset=utf-8"));
  // Keep JSON safe even if a response is ever embedded in an HTML context.
  // The endpoint already sends application/json with nosniff and a strict CSP;
  // escaping HTML-significant characters adds defense in depth for user input.
  const body = JSON.stringify(payload).replace(/[<>&\u2028\u2029]/g, (character) => {
    switch (character) {
      case "<":
        return "\\u003c";
      case ">":
        return "\\u003e";
      case "&":
        return "\\u0026";
      case "\u2028":
        return "\\u2028";
      default:
        return "\\u2029";
    }
  });
  response.end(body);
}

async function readWorkspaceFile(root, requestedPath, { remote = false } = {}) {
  const { absolutePath, info, realRoot } = await resolveWorkspacePath(root, requestedPath, {
    editableOnly: true,
  });
  if (remote) {
    const relation = relative(realRoot, absolutePath);
    if (hasDotSegment(relation)) {
      throw new DashboardError(403, "directory_hidden", "该文件不会显示在 Dashboard 中");
    }
    if (!remoteReadable(basename(relation))) {
      throw new DashboardError(415, "unsupported_file_type", "其他设备只能打开 Markdown 和 TXT 文稿");
    }
  }
  if (info.size > MAX_FILE_BYTES) {
    throw new DashboardError(413, "file_too_large", "文件超过 2 MiB，无法在 Dashboard 中打开");
  }
  const content = await readFile(absolutePath, "utf8");
  return {
    path: toPosixPath(relative(await existingRealRoot(root), absolutePath)),
    name: basename(absolutePath),
    content,
    size: Buffer.byteLength(content),
    mtimeMs: info.mtimeMs,
    version: fileVersion(content),
  };
}

async function replaceFileAtomically(target, content, mode) {
  const temporary = resolve(dirname(target), `.${basename(target)}.story-dashboard-${randomUUID()}.tmp`);
  await writeFile(temporary, content, { encoding: "utf8", mode });
  // open(2) 的 mode 会被进程 umask 削掉，光靠 writeFile 保不住原文件权限，
  // 所以改名前显式补一次；个别文件系统不支持权限位，失败就按原样落盘。
  await chmod(temporary, mode & 0o7777).catch(() => {});
  try {
    await rename(temporary, target);
  } catch (error) {
    if (process.platform !== "win32" || !["EACCES", "EPERM", "EEXIST"].includes(error?.code)) {
      await unlink(temporary).catch(() => {});
      throw error;
    }
    await copyFile(temporary, target);
    await unlink(temporary).catch(() => {});
  }
}

async function saveWorkspaceFile(root, payload) {
  if (!payload || typeof payload !== "object") {
    throw new DashboardError(400, "invalid_payload", "缺少保存参数");
  }
  const initial = await resolveWorkspacePath(root, payload.path, {
    editableOnly: true,
  });
  if (typeof payload.content !== "string") {
    throw new DashboardError(400, "invalid_content", "文件内容必须是文本");
  }
  if (Buffer.byteLength(payload.content) > MAX_FILE_BYTES) {
    throw new DashboardError(413, "file_too_large", "文件超过 2 MiB，无法保存");
  }
  if (!/^[a-f0-9]{64}$/.test(payload.expectedVersion || "")) {
    throw new DashboardError(400, "missing_file_version", "保存请求缺少文件版本，请重新载入后再试");
  }

  return withSerializedFileMutation(initial.resolvedFile, async () => {
    let current;
    try {
      current = await resolveWorkspacePath(root, payload.path, { editableOnly: true });
    } catch (error) {
      if (error instanceof DashboardError && error.code === "file_not_found") {
        throw new DashboardError(409, "file_changed", "文件已被其他程序删除。请刷新目录后再保存。");
      }
      throw error;
    }
    const currentContent = await readFile(current.absolutePath, "utf8");
    if (fileVersion(currentContent) !== payload.expectedVersion) {
      throw new DashboardError(
        409,
        "file_changed",
        "文件已被其他程序修改。请重新载入后再保存，避免覆盖新内容。",
      );
    }

    await replaceFileAtomically(current.absolutePath, payload.content, current.info.mode);
    const updated = await stat(current.absolutePath);
    return {
      ok: true,
      path: toPosixPath(relative(current.realRoot, current.absolutePath)),
      size: updated.size,
      mtimeMs: updated.mtimeMs,
      version: fileVersion(payload.content),
    };
  });
}

async function deleteWorkspaceFile(root, payload) {
  if (!payload || typeof payload !== "object") {
    throw new DashboardError(400, "invalid_payload", "缺少删除参数");
  }
  const initial = await resolveWorkspacePath(root, payload.path, {
    editableOnly: true,
  });
  if (!/^[a-f0-9]{64}$/.test(payload.expectedVersion || "")) {
    throw new DashboardError(400, "missing_file_version", "删除请求缺少文件版本，请重新载入后再试");
  }

  return withSerializedFileMutation(initial.resolvedFile, async () => {
    let current;
    try {
      current = await resolveWorkspacePath(root, payload.path, { editableOnly: true });
    } catch (error) {
      if (error instanceof DashboardError && error.code === "file_not_found") {
        throw new DashboardError(409, "file_changed", "文件已被其他程序删除。请刷新目录后再操作。");
      }
      throw error;
    }
    const currentContent = await readFile(current.absolutePath, "utf8");
    if (fileVersion(currentContent) !== payload.expectedVersion) {
      throw new DashboardError(
        409,
        "file_changed",
        "文件已被其他程序修改。请重新载入后再删除，避免误删新版本。",
      );
    }

    await unlink(current.absolutePath);
    return {
      ok: true,
      path: toPosixPath(relative(current.realRoot, current.absolutePath)),
    };
  });
}

const REVIEWABLE_EXTENSIONS = new Set([".md", ".txt"]);
const OVERVIEW_EXTENSIONS = new Set([".md", ".txt", ".json"]);
const AGENT_INSTRUCTION_FILES = new Set(["agents.md", "claude.md", "gemini.md"]);

function hasDotSegment(relation) {
  return relation.split(/[\\/]/).some((segment) => segment.startsWith("."));
}

// 批注与原文分开存放：.story/review/<原文相对路径>.json。
// 批注会被写作助手读来改稿，所以只允许落在拆文库和写作项目里的正文类文稿上：
// 不碰隐藏目录、配置和 AGENTS.md/CLAUDE.md 这类给助手看的指令文件。
async function resolveReviewTarget(root, requestedPath) {
  const source = await resolveWorkspacePath(root, requestedPath, { editableOnly: true });
  const relation = relative(source.realRoot, source.absolutePath);
  if (
    hasDotSegment(relation) ||
    !REVIEWABLE_EXTENSIONS.has(extname(relation).toLowerCase()) ||
    AGENT_INSTRUCTION_FILES.has(basename(relation).replace(/[. ]+$/, "").toLowerCase())
  ) {
    throw new DashboardError(403, "not_reviewable", "只能给拆文库和写作项目里的 Markdown 或 TXT 文稿留批注");
  }
  const { libraryRoots, projectRoots } = await discoverWorkspaceRoots(source.realRoot);
  if (![...libraryRoots, ...projectRoots].some((entry) => isPathInside(source.absolutePath, entry.absolutePath))) {
    throw new DashboardError(403, "not_reviewable", "只能给拆文库和写作项目里的 Markdown 或 TXT 文稿留批注");
  }
  return {
    realRoot: source.realRoot,
    sourcePath: toPosixPath(relation),
    reviewFile: resolve(source.realRoot, ".story", "review", `${relation}.json`),
  };
}

async function assertReviewLocation(realRoot, reviewFile) {
  // .story、.story/review 以及下面每一层目录都不能是符号链接。
  let cursor = realRoot;
  for (const segment of relative(realRoot, dirname(reviewFile)).split(sep).filter(Boolean)) {
    cursor = resolve(cursor, segment);
    const segmentInfo = await lstat(cursor).catch((error) => {
      if (error?.code === "ENOENT") return null;
      throw error;
    });
    if (!segmentInfo) break;
    if (segmentInfo.isSymbolicLink() || !segmentInfo.isDirectory()) {
      throw new DashboardError(403, "symlink_not_editable", "批注目录不能是符号链接");
    }
  }
  // 目录还没建时检查最近一层已存在的上级，免得 mkdir 顺着符号链接在工作区外建目录。
  let directory = dirname(reviewFile);
  let realDirectory = null;
  while (!realDirectory) {
    realDirectory = await realpath(directory).catch((error) => {
      if (error?.code !== "ENOENT") throw error;
      return null;
    });
    if (!realDirectory) directory = dirname(directory);
  }
  if (!isPathInside(realDirectory, realRoot)) {
    throw new DashboardError(403, "path_outside_workspace", "批注目录指向工作区外部");
  }
  const info = await lstat(reviewFile).catch((error) => {
    if (error?.code === "ENOENT") return null;
    throw error;
  });
  if (info && (info.isSymbolicLink() || !info.isFile())) {
    throw new DashboardError(403, "symlink_not_editable", "批注文件不能是符号链接或目录");
  }
}

async function readReviewDocument(reviewFile) {
  let raw = "";
  try {
    raw = await readFile(reviewFile, "utf8");
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  let items = [];
  if (raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      items = Array.isArray(parsed?.items)
        ? parsed.items.filter((item) => item && typeof item === "object" && typeof item.id === "string")
        : [];
    } catch {
      throw new DashboardError(422, "review_corrupt", "这份文稿的批注记录格式损坏，请检查 .story/review 下的对应文件");
    }
  }
  return { items, version: fileVersion(raw) };
}

function reviewText(value, label, limit = MAX_REVIEW_TEXT) {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") {
    throw new DashboardError(400, "invalid_review", `${label}必须是文本`);
  }
  if (value.length > limit) {
    throw new DashboardError(400, "invalid_review", `${label}不能超过 ${limit} 个字符`);
  }
  return value;
}

function reviewChanges(input, { creating }) {
  if (!input || typeof input !== "object") {
    throw new DashboardError(400, "invalid_review", "缺少批注内容");
  }
  const changes = {};
  if (creating || input.verdict !== undefined) {
    if (!REVIEW_VERDICTS.has(input.verdict)) {
      throw new DashboardError(400, "invalid_review", "批注结论只能是同意或要改");
    }
    changes.verdict = input.verdict;
  }
  if (creating) {
    if (!Number.isSafeInteger(input.line) || input.line < 1) {
      throw new DashboardError(400, "invalid_review", "批注需要对应原文的行号");
    }
    changes.line = input.line;
    changes.quote = [...reviewText(input.quote, "引用原文", 4 * MAX_REVIEW_QUOTE).trim()]
      .slice(0, MAX_REVIEW_QUOTE)
      .join("");
  }
  if (creating || input.note !== undefined) changes.note = reviewText(input.note, "备注");
  if (!creating && input.status !== undefined) {
    if (!REVIEW_STATUSES.has(input.status)) {
      throw new DashboardError(400, "invalid_review", "批注状态只能是待处理或已处理");
    }
    changes.status = input.status;
  }
  if (!creating && input.reply !== undefined) changes.reply = reviewText(input.reply, "处理说明");
  return changes;
}

export async function readFileReview(root, requestedPath) {
  const target = await resolveReviewTarget(root, requestedPath);
  await assertReviewLocation(target.realRoot, target.reviewFile);
  const { items, version } = await readReviewDocument(target.reviewFile);
  return { path: target.sourcePath, version, items };
}

export async function mutateFileReview(root, method, payload, from) {
  if (!payload || typeof payload !== "object") {
    throw new DashboardError(400, "invalid_payload", "缺少批注参数");
  }
  const target = await resolveReviewTarget(root, payload.path);
  return withSerializedFileMutation(target.reviewFile, async () => {
    await assertReviewLocation(target.realRoot, target.reviewFile);
    const current = await readReviewDocument(target.reviewFile);
    // 新增只是追加，不会盖掉别人的修改；改和删必须基于最新版本，避免手机和代理互相覆盖。
    if ((method !== "POST" || payload.expectedVersion !== undefined) && payload.expectedVersion !== current.version) {
      throw new DashboardError(409, "review_changed", "批注刚在别处更新过，已为你刷新，请再操作一次");
    }
    const items = [...current.items];
    const now = new Date().toISOString();
    let item = null;
    if (method === "POST") {
      if (items.length >= MAX_REVIEW_ITEMS) {
        throw new DashboardError(413, "too_many_reviews", `一份文稿最多保留 ${MAX_REVIEW_ITEMS} 条批注`);
      }
      item = {
        id: randomUUID(),
        ...reviewChanges(payload.item, { creating: true }),
        status: "open",
        createdAt: now,
        updatedAt: now,
        from,
      };
      items.push(item);
    } else {
      const index = items.findIndex((entry) => entry.id === payload.id);
      if (index < 0) {
        throw new DashboardError(404, "review_not_found", "这条批注已经不存在，请刷新后再看");
      }
      // 局域网设备只能改、删自己留下的批注，也不能写处理说明；本机作者的批注和处理结果它碰不到。
      if (from === "lan" && items[index].from !== "lan") {
        throw new DashboardError(403, "review_not_yours", "这条批注是在电脑上留下的，这台设备不能修改或删除");
      }
      if (method === "PUT") {
        const changes = reviewChanges(payload.changes, { creating: false });
        if (from === "lan" && changes.reply !== undefined) {
          throw new DashboardError(403, "review_not_yours", "处理说明只能由电脑上的写作助手填写");
        }
        item = { ...items[index], ...changes, updatedAt: now };
        items[index] = item;
      } else {
        items.splice(index, 1);
      }
    }

    let content = "";
    if (items.length) {
      content = `${JSON.stringify({ path: target.sourcePath, items }, null, 2)}\n`;
      await mkdir(dirname(target.reviewFile), { recursive: true });
      await assertReviewLocation(target.realRoot, target.reviewFile);
      await replaceFileAtomically(target.reviewFile, content, 0o644);
    } else {
      await unlink(target.reviewFile).catch((error) => {
        if (error?.code !== "ENOENT") throw error;
      });
    }
    return { ok: true, path: target.sourcePath, version: fileVersion(content), items, item };
  });
}

export async function listReviews(root) {
  const realRoot = await existingRealRoot(root);
  const reviewRoot = resolve(realRoot, ".story", "review");
  const files = [];
  const storyInfo = await lstat(resolve(realRoot, ".story")).catch(() => null);
  const info = storyInfo?.isDirectory() && !storyInfo.isSymbolicLink()
    ? await lstat(reviewRoot).catch(() => null)
    : null;
  const realReviewRoot = info?.isDirectory() && !info.isSymbolicLink()
    ? await realpath(reviewRoot).catch(() => null)
    : null;
  if (!realReviewRoot || !isPathInside(realReviewRoot, realRoot)) return { files };

  let visited = 0;
  async function visit(directory, depth) {
    if (depth > MAX_SEARCH_DEPTH) return;
    const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (++visited > MAX_REVIEW_FILES) return;
      const absolutePath = resolve(directory, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        await visit(absolutePath, depth + 1);
      } else if (entry.isFile() && entry.name.endsWith(".json")) {
        const path = toPosixPath(relative(reviewRoot, absolutePath)).slice(0, -".json".length);
        try {
          const { items } = await readReviewDocument(absolutePath);
          if (!items.length) continue;
          files.push({
            path,
            open: items.filter((item) => item.status !== "done").length,
            total: items.length,
          });
        } catch {
          files.push({ path, open: 0, total: 0, corrupt: true });
        }
      }
    }
  }
  await visit(reviewRoot, 0);
  files.sort((left, right) => left.path.localeCompare(right.path, "zh-CN", { numeric: true }));
  return { files };
}

// 故事总览只读项目里固定位置的 Markdown/TXT 和写作记录 JSON：不跟符号链接、不进隐藏目录和点号开头的文件，
// 读不到就当没有。其他设备同样只拿到整理后的结果，拿不到 JSON 原文。
export async function readStoryOverview(root, requestedPath, { remote = false } = {}) {
  const { absolutePath, realRoot } = await resolveWorkspaceDirectory(root, requestedPath);
  const projectRelation = relative(realRoot, absolutePath);
  if (remote && hasDotSegment(projectRelation)) {
    throw new DashboardError(403, "directory_hidden", "该目录不会显示在 Dashboard 中");
  }
  const { projectRoots } = await discoverWorkspaceRoots(realRoot);
  const project = projectRoots.find((entry) => entry.absolutePath === absolutePath);
  if (!project) {
    throw new DashboardError(404, "project_not_found", "这里不是写作项目");
  }
  if (project.kind !== "long") {
    throw new DashboardError(400, "not_long_project", "故事总览只支持长篇项目");
  }
  const inside = (relativePath) => {
    const target = resolve(absolutePath, relativePath);
    if (!isPathInside(target, absolutePath) || hasIgnoredDirectorySegment(realRoot, target)) return null;
    if (relative(absolutePath, target).split(sep).some((segment) => segment.startsWith("."))) return null;
    return target;
  };
  // 解析后的真实路径也必须留在这个项目里，且不经过点号开头的目录（比如被换成指向 .story 的上级目录）。
  const realProject = await realpath(absolutePath);
  const resolvedInside = async (target) => {
    const resolved = await realpath(target);
    return (
      isPathInside(resolved, realProject) &&
      !hasIgnoredDirectorySegment(realRoot, resolved) &&
      !hasDotSegment(relative(realProject, resolved))
    );
  };
  const io = {
    async readText(relativePath) {
      const target = inside(relativePath);
      if (!target || !OVERVIEW_EXTENSIONS.has(extname(target).toLowerCase())) return null;
      try {
        const info = await lstat(target);
        if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_FILE_BYTES) return null;
        if (!(await resolvedInside(target))) return null;
        return await readFile(target, "utf8");
      } catch {
        return null;
      }
    },
    async listDirectory(relativePath) {
      const target = inside(relativePath);
      if (!target) return null;
      try {
        const info = await lstat(target);
        if (!info.isDirectory() || info.isSymbolicLink() || !(await resolvedInside(target))) return null;
        const entries = await readdir(target, { withFileTypes: true });
        return entries
          .filter((entry) => !entry.isSymbolicLink() && (entry.isFile() || entry.isDirectory()))
          .filter((entry) => !entry.isDirectory() || !shouldIgnoreDirectory(entry.name))
          .map((entry) => ({ name: entry.name, type: entry.isDirectory() ? "directory" : "file" }));
      } catch {
        return null;
      }
    },
  };
  return buildStoryOverview({
    project: toPosixPath(projectRelation) || ".",
    name: basename(absolutePath),
    io,
  });
}

async function serveStaticFile(requestPath, response) {
  const assetName = requestPath === "/" ? "index.html" : requestPath.slice(1);
  if (!["index.html", "tokens.css", "styles.css", "app.js", "overview.js"].includes(assetName)) {
    sendJson(response, 404, { error: { code: "not_found", message: "页面不存在" } });
    return;
  }
  const assetPath = resolve(ASSET_DIR, assetName);
  const body = await readFile(assetPath);
  response.writeHead(200, responseHeaders(CONTENT_TYPES[extname(assetName)] || "application/octet-stream"));
  response.end(body);
}

function normalizedHostname(hostHeader) {
  if (!hostHeader) return "";
  try {
    return new URL(`http://${hostHeader}`).hostname.replace(/^\[|\]$/g, "").toLowerCase();
  } catch {
    return "";
  }
}

function normalizedOriginHostname(origin) {
  try {
    return new URL(origin).hostname.replace(/^\[|\]$/g, "").toLowerCase();
  } catch {
    return "";
  }
}

function originHost(origin) {
  try {
    return new URL(origin).host.toLowerCase();
  } catch {
    return "";
  }
}

function assertLocalRequest(request) {
  const hostname = normalizedHostname(request.headers.host);
  if (!LOOPBACK_HOSTS.has(hostname)) {
    throw new DashboardError(403, "invalid_host", "Dashboard 只接受本机回环地址请求");
  }
  if (["POST", "PUT", "DELETE"].includes(request.method) && request.headers.origin) {
    // 端口也要一致：同一台电脑上别的本地网页不能借浏览器改稿。
    if (
      !LOOPBACK_HOSTS.has(normalizedOriginHostname(request.headers.origin)) ||
      originHost(request.headers.origin) !== String(request.headers.host || "").toLowerCase()
    ) {
      throw new DashboardError(403, "invalid_origin", "拒绝来自非本机页面的写入请求");
    }
  }
}

// 局域网模式下，改动类请求只接受本页面发出的：浏览器带了 Origin 就必须和 Host 一致。
function assertSameOrigin(request) {
  if (["GET", "HEAD"].includes(request.method) || request.headers.origin === undefined) return;
  const host = originHost(request.headers.origin);
  if (!host || host !== String(request.headers.host || "").toLowerCase()) {
    throw new DashboardError(403, "invalid_origin", "拒绝来自其他页面的写入请求");
  }
}

export function isLoopbackAddress(address) {
  if (typeof address !== "string") return false;
  const value = address.toLowerCase();
  return value === "::1" || value.startsWith("127.") || value.startsWith("::ffff:127.");
}

// 只放行局域网私有地址：10/8、172.16/12、192.168/16、169.254/16、100.64/10（运营商 NAT 与 Tailscale 等组网），
// 以及 IPv6 的 fc00::/7、fe80::/10；公网地址一律拒绝。
export function isPrivateNetworkAddress(address) {
  if (typeof address !== "string") return false;
  let value = address.toLowerCase().replace(/%.*$/, "");
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(value);
  if (mapped) value = mapped[1];
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(value);
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
    return (
      a === 10 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 169 && b === 254) ||
      (a === 100 && b >= 64 && b <= 127)
    );
  }
  if (!value.includes(":") || value.startsWith("::")) return false;
  const hextet = Number.parseInt(value.split(":")[0], 16);
  return (hextet & 0xfe00) === 0xfc00 || (hextet & 0xffc0) === 0xfe80;
}

export function generatePassphrase(length = MIN_PASSPHRASE_LENGTH) {
  return Array.from({ length }, () => PASSPHRASE_ALPHABET[randomInt(PASSPHRASE_ALPHABET.length)]).join("");
}

function secretsEqual(left, right) {
  const digest = (value) => createHash("sha256").update(String(value), "utf8").digest();
  return timingSafeEqual(digest(left), digest(right));
}

function readCookie(request, name) {
  for (const part of String(request.headers.cookie || "").split(";")) {
    const index = part.indexOf("=");
    if (index > 0 && part.slice(0, index).trim() === name) return part.slice(index + 1).trim();
  }
  return null;
}

async function readFormBody(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 4096) throw new DashboardError(413, "request_too_large", "请求内容过长");
    chunks.push(chunk);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (character) => `&#${character.charCodeAt(0)};`);
}

function sendHtml(response, status, body, headers = {}) {
  response.writeHead(status, { ...responseHeaders("text/html; charset=utf-8"), ...headers });
  response.end(body);
}

// 登录后要回到的页面：只保留查询参数，并去掉口令。
function nextSearch(value) {
  const params = new URLSearchParams(typeof value === "string" && value.startsWith("?") ? value.slice(1) : "");
  params.delete("key");
  const search = params.toString();
  return search ? `?${search}` : "";
}

// 口令页单独放宽为 same-origin：全站的 no-referrer 会让浏览器把表单 POST 的 Origin 发成 "null"，被同源检查拦下。
function sendLogin(response, status, message = "", next = "") {
  sendHtml(response, status, loginPage(message, next), { "Referrer-Policy": "same-origin" });
}

function loginPage(message = "", next = "") {
  return `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta name="color-scheme" content="light dark">
    <title>OH STORY · 输入访问口令</title>
    <link rel="stylesheet" href="/tokens.css">
    <link rel="stylesheet" href="/styles.css">
  </head>
  <body class="login-page">
    <form class="login-card" method="post" action="/login">
      <span class="zs-mark" aria-hidden="true">文</span>
      <h1>打开写作台</h1>
      <p>请输入电脑上启动写作台时显示的访问口令。用这台设备只能阅读和批注，不能修改原文。</p>
      ${message ? `<p class="login-error" role="alert">${escapeHtml(message)}</p>` : ""}
      <label for="key">访问口令</label>
      <input id="key" name="key" type="password" autocomplete="current-password" autocapitalize="none" spellcheck="false" required autofocus>
      <input type="hidden" name="next" value="${escapeHtml(nextSearch(next))}">
      <button class="save-button" type="submit">进入</button>
    </form>
  </body>
</html>
`;
}

// 局域网访问控制：按连接的对端地址区分本机与其他设备，Host 头只用来降级（防 DNS 重绑定），从不用来放行。
function createAccessControl({ passphrase, openAccess = false, clientAddress, now }) {
  const sessions = new Map();
  const failures = new Map();
  let recentFailures = [];

  function cookieName(request) {
    return `story_session_${request.socket.localPort || 0}`;
  }

  function currentSession(request) {
    const session = readCookie(request, cookieName(request));
    const lastSeen = session ? sessions.get(session) : undefined;
    if (lastSeen === undefined) return null;
    if (now() - lastSeen > SESSION_IDLE_MS) {
      sessions.delete(session);
      return null;
    }
    sessions.delete(session);
    sessions.set(session, now());
    return session;
  }

  function pruneFailures(time) {
    recentFailures = recentFailures.filter((at) => time - at < LOGIN_LOCK_MS);
    if (failures.size <= 1000) return;
    for (const [address, record] of failures) {
      if (record.lockedUntil <= time && time - record.firstAt >= LOGIN_LOCK_MS) failures.delete(address);
    }
  }

  // 核对口令。返回新会话 id；口令不对或被限流时已经回了登录页，返回 null。
  function checkPassphrase(request, response, key, address, next) {
    const dest = request.headers["sec-fetch-dest"];
    const site = request.headers["sec-fetch-site"];
    // 只有顶层打开页面（地址栏、分享出去的链接、本站表单）才核对和计数；
    // 别的网站嵌一张 <img src="?key=..."> 既拿不到结果，也不能把这台设备锁在门外。
    const topLevel = (!dest || dest === "document") && (!site || site === "none" || site === "same-origin");
    if (!topLevel) {
      sendLogin(response, 401, "", next);
      return null;
    }
    const time = now();
    pruneFailures(time);
    const record = failures.get(address);
    if (record?.lockedUntil > time || recentFailures.length >= MAX_GLOBAL_FAILED_LOGINS) {
      sendLogin(response, 429, "尝试次数太多，请一分钟后再试。", next);
      return null;
    }
    if (!secretsEqual(key, passphrase)) {
      recentFailures.push(time);
      const fresh = !record || time - record.firstAt >= LOGIN_LOCK_MS;
      const count = fresh ? 1 : record.count + 1;
      if (failures.size < 2000 || record) {
        failures.set(address, {
          count: count >= MAX_FAILED_LOGINS ? 0 : count,
          firstAt: fresh ? time : record.firstAt,
          lockedUntil: count >= MAX_FAILED_LOGINS ? time + LOGIN_LOCK_MS : 0,
        });
      }
      sendLogin(response, 401, "口令不对，请核对后重试。", next);
      return null;
    }
    failures.delete(address);
    const session = randomBytes(32).toString("base64url");
    sessions.set(session, time);
    if (sessions.size > MAX_SESSIONS) sessions.delete(sessions.keys().next().value);
    return `${cookieName(request)}=${session}; Path=/; HttpOnly; SameSite=Strict`;
  }

  // 返回 null 表示已经回了登录页、跳转或口令结果，路由不必再处理。
  return async function authorize(request, response, url) {
    assertSameOrigin(request);
    const address = String(clientAddress(request) || "");
    const loopbackPeer = isLoopbackAddress(address);
    if (!loopbackPeer && !isPrivateNetworkAddress(address)) {
      throw new DashboardError(403, "network_not_allowed", "写作台只接受同一局域网里的设备访问");
    }
    if (request.method === "POST" && url.pathname === "/logout") {
      const session = readCookie(request, cookieName(request));
      if (session) sessions.delete(session);
      response.writeHead(303, {
        ...responseHeaders("text/plain; charset=utf-8"),
        Location: "/",
        "Set-Cookie": `${cookieName(request)}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`,
      });
      response.end();
      return null;
    }
    if (loopbackPeer && LOOPBACK_HOSTS.has(normalizedHostname(request.headers.host))) {
      return { remote: false };
    }
    // 免口令：局域网设备直接以只读身份进入，网段限制和只读限制照旧。
    if (openAccess) return { remote: true };
    const isGet = request.method === "GET" || request.method === "HEAD";
    if (isGet && ["/health", "/tokens.css", "/styles.css"].includes(url.pathname)) {
      return { remote: true };
    }
    if (request.method === "POST" && url.pathname === "/login") {
      const form = await readFormBody(request);
      const next = nextSearch(form.get("next"));
      const cookie = checkPassphrase(request, response, form.get("key"), address, next);
      if (cookie) {
        response.writeHead(303, { ...responseHeaders("text/plain; charset=utf-8"), Location: `/${next}`, "Set-Cookie": cookie });
        response.end();
      }
      return null;
    }
    // 分享出去的带口令链接：用页面内跳转去掉 key，而不是 302——从聊天软件等外部入口打开时，
    // SameSite=Strict 的 Cookie 才能在下一跳带上。
    if (isGet && url.searchParams.has("key")) {
      const next = nextSearch(url.search);
      const cookie = checkPassphrase(request, response, url.searchParams.get("key"), address, next);
      if (cookie) {
        const target = escapeHtml(`/${next}`);
        sendHtml(
          response,
          200,
          `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=${target}"><title>正在进入写作台</title></head><body><p><a href="${target}">进入写作台</a></p></body></html>`,
          { "Set-Cookie": cookie },
        );
      }
      return null;
    }
    if (currentSession(request)) return { remote: true };
    if (isGet && (url.pathname === "/" || url.pathname === "/index.html")) {
      sendLogin(response, 200, "", url.search);
      return null;
    }
    throw new DashboardError(401, "passphrase_required", "需要先输入访问口令");
  };
}

export function createDashboardServer({
  root,
  lan = false,
  allowNetwork = false,
  passphrase,
  openAccess = false,
  clientAddress = (request) => request.socket.remoteAddress,
  now = Date.now,
}) {
  const workspaceRoot = resolve(root);
  // allowNetwork 是旧名字，和 lan 一样进入口令保护模式；不再存在免口令的网络访问。
  const networkMode = lan || allowNetwork;
  if (networkMode && !openAccess && (typeof passphrase !== "string" || passphrase.length < MIN_PASSPHRASE_LENGTH)) {
    throw new DashboardError(400, "passphrase_required", `局域网模式需要至少 ${MIN_PASSPHRASE_LENGTH} 位访问口令`);
  }
  const authorize = networkMode ? createAccessControl({ passphrase, openAccess, clientAddress, now }) : null;
  return createServer(async (request, response) => {
    try {
      const url = new URL(request.url || "/", "http://127.0.0.1");
      let access = { remote: false };
      if (authorize) {
        access = await authorize(request, response, url);
        if (!access) return;
      } else {
        assertLocalRequest(request);
      }
      const remote = { remote: access.remote };
      if (request.method === "GET" && url.pathname === "/health") {
        sendJson(response, 200, { ok: true });
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/workspace") {
        sendJson(response, 200, {
          ...(await scanWorkspace(workspaceRoot)),
          access: { readOnly: access.remote, network: networkMode, passphrase: networkMode && !openAccess },
        });
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/tree") {
        sendJson(
          response,
          200,
          await listWorkspaceDirectory(
            workspaceRoot,
            url.searchParams.get("path") || "",
            url.searchParams.get("cursor"),
            remote,
          ),
        );
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/search") {
        sendJson(
          response,
          200,
          await searchWorkspace(
            workspaceRoot,
            url.searchParams.get("q") || "",
            url.searchParams.get("scope") || "",
            remote,
          ),
        );
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/file") {
        sendJson(response, 200, await readWorkspaceFile(workspaceRoot, url.searchParams.get("path") || "", remote));
        return;
      }
      if (["PUT", "DELETE"].includes(request.method) && url.pathname === "/api/file" && access.remote) {
        throw new DashboardError(403, "read_only", "其他设备只能阅读和批注，不能修改或删除原文");
      }
      if (request.method === "PUT" && url.pathname === "/api/file") {
        sendJson(response, 200, await saveWorkspaceFile(workspaceRoot, await readJsonBody(request)));
        return;
      }
      if (request.method === "DELETE" && url.pathname === "/api/file") {
        sendJson(response, 200, await deleteWorkspaceFile(workspaceRoot, await readJsonBody(request)));
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/overview") {
        sendJson(response, 200, await readStoryOverview(workspaceRoot, url.searchParams.get("project") || "", remote));
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/reviews") {
        sendJson(response, 200, await listReviews(workspaceRoot));
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/review") {
        sendJson(response, 200, await readFileReview(workspaceRoot, url.searchParams.get("path") || ""));
        return;
      }
      if (["POST", "PUT", "DELETE"].includes(request.method) && url.pathname === "/api/review") {
        sendJson(
          response,
          200,
          await mutateFileReview(
            workspaceRoot,
            request.method,
            await readJsonBody(request),
            access.remote ? "lan" : "local",
          ),
        );
        return;
      }
      if (request.method === "GET") {
        await serveStaticFile(url.pathname, response);
        return;
      }
      sendJson(response, 405, {
        error: { code: "method_not_allowed", message: "请求方法不支持" },
      });
    } catch (error) {
      const known = error instanceof DashboardError;
      if (!known) {
        console.error("[story-dashboard]", error);
      }
      sendJson(response, known ? error.status : 500, {
        error: {
          code: known ? error.code : "internal_error",
          message: known ? error.message : "Dashboard 处理请求时发生错误",
        },
      });
    }
  });
}

export function parseCliArguments(argv) {
  const envPort = process.env.STORY_DASHBOARD_PORT;
  const options = {
    root: process.cwd(),
    host: process.env.STORY_DASHBOARD_HOST || "127.0.0.1",
    port: envPort !== undefined && envPort !== "" ? Number(envPort) : 43110,
    open: false,
    lan: false,
    noPassphrase: false,
  };
  let hostGiven = Boolean(process.env.STORY_DASHBOARD_HOST);
  let rawPort = envPort !== undefined && envPort !== "" ? String(envPort) : "43110";

  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (value === "--root") {
      const next = argv[++index];
      if (!next || next.startsWith("-")) {
        throw new DashboardError(400, "missing_root", "--root 需要目录参数");
      }
      options.root = next;
    } else if (value === "--host") {
      const next = argv[++index];
      if (!next || next.startsWith("-")) {
        throw new DashboardError(400, "missing_host", "--host 需要地址参数");
      }
      options.host = next;
      hostGiven = true;
    } else if (value === "--port") {
      const next = argv[++index];
      if (next === undefined || next.startsWith("-")) {
        throw new DashboardError(400, "invalid_port", "--port 需要 0–65535 的整数");
      }
      rawPort = next;
      options.port = Number(next);
    } else if (value === "--open") {
      options.open = true;
    } else if (value === "--lan" || value === "--allow-network") {
      // --allow-network 是旧参数，现在等同于 --lan：其他设备要输口令，且只能阅读和批注。
      options.lan = true;
    } else if (value === "--no-passphrase") {
      options.noPassphrase = true;
    } else if (value === "--help" || value === "-h") {
      options.help = true;
    } else {
      throw new DashboardError(400, "unknown_argument", `未知参数：${value}`);
    }
  }

  if (!options.root) {
    throw new DashboardError(400, "missing_root", "--root 需要目录参数");
  }
  if (!/^\d+$/.test(rawPort) || !Number.isInteger(options.port) || options.port < 0 || options.port > 65535) {
    throw new DashboardError(400, "invalid_port", "端口必须是 0–65535 的整数");
  }
  if (options.noPassphrase && !options.lan) {
    throw new DashboardError(400, "no_passphrase_requires_lan", "--no-passphrase 只能和 --lan 一起用");
  }
  if (options.lan && !hostGiven) {
    options.host = "0.0.0.0";
  }
  if (!LOOPBACK_HOSTS.has(options.host) && !options.lan) {
    throw new DashboardError(
      400,
      "network_binding_requires_opt_in",
      "非本机地址需要显式增加 --lan（其他设备凭口令只能阅读和批注）",
    );
  }
  return options;
}

async function listen(server, host, preferredPort) {
  const attempts =
    preferredPort === 0
      ? [0]
      : Array.from({ length: 11 }, (_, index) => preferredPort + index).filter((port) => port <= 65535);
  for (const port of attempts) {
    try {
      await new Promise((accept, reject) => {
        const onError = (error) => {
          server.off("listening", onListening);
          reject(error);
        };
        const onListening = () => {
          server.off("error", onError);
          accept();
        };
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen(port, host);
      });
      return server.address().port;
    } catch (error) {
      if (error?.code !== "EADDRINUSE" || port === attempts.at(-1)) {
        throw error;
      }
    }
  }
  throw new Error("No available port");
}

function openBrowser(url) {
  const { command, args } = browserLaunchCommand(url);
  const child = spawn(command, args, { detached: true, stdio: "ignore" });
  child.on("error", () => {});
  child.unref();
}

export function browserLaunchCommand(url, platform = process.platform) {
  if (platform === "darwin") {
    return { command: "open", args: [url] };
  }
  if (platform === "win32") {
    return { command: "cmd", args: ["/c", "start", "", url] };
  }
  return { command: "xdg-open", args: [url] };
}

export function pathsReferToSameFile(left, right) {
  if (!left || !right) return false;
  try {
    return realpathSync(left) === realpathSync(right);
  } catch {
    return false;
  }
}

export function lanUrls(host, port, passphrase, interfaces = networkInterfaces()) {
  const query = passphrase ? `/?key=${encodeURIComponent(passphrase)}` : "/";
  const hosts = ["0.0.0.0", "::"].includes(host)
    ? Object.values(interfaces)
        .flat()
        .filter((entry) => entry && !entry.internal && (entry.family === "IPv4" || entry.family === 4))
        .map((entry) => entry.address)
    : [host];
  // 只列出会被放行的局域网私有地址；公网和回环地址不列。
  return [...new Set(hosts)]
    .filter((address) => isPrivateNetworkAddress(address))
    .map((address) => `http://${address.includes(":") ? `[${address}]` : address}:${port}${query}`);
}

function printHelp() {
  console.log(`Story Dashboard

Usage:
  node dashboard-server.mjs [--root <dir>] [--host 127.0.0.1] [--port 43110] [--open] [--lan]

Options:
  --root <dir>       写作工作区，默认当前目录
  --host <host>      监听地址，默认 127.0.0.1；加 --lan 时默认 0.0.0.0
  --port <port>      首选端口，默认 43110；0 表示随机端口
  --open             启动后用系统默认浏览器打开
  --lan              允许同一局域网的手机/平板凭口令阅读和批注（不能改原文）
  --allow-network    旧参数，等同于 --lan
  --no-passphrase    配合 --lan：局域网设备免口令直接阅读和批注（只在信得过的家庭网络里用）

Environment:
  STORY_DASHBOARD_PASSPHRASE  局域网模式的固定口令（至少 12 位）；不设则每次启动随机生成
  局域网模式只接受私有网段（含 100.64.0.0/10，即运营商 NAT 和 Tailscale 等组网）的设备
`);
}

async function main() {
  const options = parseCliArguments(process.argv.slice(2));
  if (options.help) {
    printHelp();
    return;
  }

  const workspace = await existingRealRoot(options.root);
  let passphrase;
  if (options.lan && !options.noPassphrase) {
    passphrase = process.env.STORY_DASHBOARD_PASSPHRASE || generatePassphrase();
    if (passphrase.length < MIN_PASSPHRASE_LENGTH) {
      throw new DashboardError(400, "passphrase_too_short", `STORY_DASHBOARD_PASSPHRASE 至少需要 ${MIN_PASSPHRASE_LENGTH} 位`);
    }
  }
  const server = createDashboardServer({ root: workspace, lan: options.lan, passphrase, openAccess: Boolean(options.noPassphrase) });
  const port = await listen(server, options.host, options.port);
  const wildcard = ["0.0.0.0", "::"].includes(options.host);
  const displayHost = wildcard ? "127.0.0.1" : options.host.includes(":") ? `[${options.host}]` : options.host;
  const url = `http://${displayHost}:${port}`;

  console.log(options.lan ? "Story Dashboard 已启动（局域网模式）" : "Story Dashboard 已启动");
  console.log(`工作区：${workspace}`);
  console.log(`本机地址：${url}`);
  if (options.lan) {
    const addresses = lanUrls(options.host, port, passphrase);
    for (const address of addresses) {
      console.log(`局域网地址：${address}`);
    }
    if (!addresses.length) {
      console.log("没有找到可用的局域网地址：请确认电脑已连上家里或办公室的网络（只接受私有网段的设备）。");
    }
    if (passphrase) {
      console.log(`访问口令：${passphrase}`);
    } else {
      console.log("访问口令：无（已关闭口令，同一网络里的设备都能直接打开）");
    }
    console.log(`提醒：同一网络里${passphrase ? "拿到口令的人" : "的任何设备"}都能阅读工作区里的文稿并留下批注，但不能修改或删除原文。用完请关闭服务。`);
  }
  if (options.open) {
    openBrowser(url);
  }

  const shutdown = () => {
    server.close(() => process.exit(0));
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

const isMain = pathsReferToSameFile(process.argv[1], MODULE_PATH);
if (isMain) {
  main().catch((error) => {
    const message = error instanceof DashboardError ? error.message : error?.stack || String(error);
    console.error(`Story Dashboard 启动失败：${message}`);
    process.exitCode = 1;
  });
}
