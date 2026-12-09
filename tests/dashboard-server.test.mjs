import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { request as httpRequest } from "node:http";
import { chmod, mkdtemp, mkdir, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { afterEach, describe, test } from "node:test";
import vm from "node:vm";
import {
  DashboardError,
  browserLaunchCommand,
  createDashboardServer,
  isLoopbackAddress,
  isPrivateNetworkAddress,
  lanUrls,
  listWorkspaceDirectory,
  parseCliArguments,
  pathsReferToSameFile,
  resolveWorkspaceDirectory,
  resolveWorkspacePath,
  scanWorkspace,
  searchWorkspace,
} from "../skills/story/scripts/dashboard-server.mjs";
import {
  parseNumber,
  resolutionChapter,
  threadCategory,
} from "../skills/story/scripts/dashboard-overview.mjs";

const temporaryDirectories = [];
const runningServers = [];

afterEach(async () => {
  await Promise.all(
    runningServers.splice(0).map(
      (server) => new Promise((accept) => server.close(accept)),
    ),
  );
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true }),
    ),
  );
});

async function createWorkspace() {
  const root = await mkdtemp(resolve(tmpdir(), "oh-story-dashboard-test-"));
  temporaryDirectories.push(root);
  await mkdir(resolve(root, "拆文库", "盘龙", "章节"), { recursive: true });
  await mkdir(resolve(root, "长篇", "示例书", "大纲"), { recursive: true });
  await mkdir(resolve(root, "长篇", "示例书", "正文"), { recursive: true });
  // 基建目录必须落在被扫描的库/项目内部：放在工作区根下永远进不了树，
  // 断言就成了空转，测不出忽略规则有没有失效。
  await mkdir(resolve(root, "长篇", "示例书", ".git", "objects"), { recursive: true });
  await mkdir(resolve(root, "长篇", "示例书", "正文", "node_modules", "fake-package"), {
    recursive: true,
  });
  await mkdir(resolve(root, "拆文库", "盘龙", ".omc", "state"), { recursive: true });
  await writeFile(resolve(root, "拆文库", "盘龙", "拆文报告.md"), "# 盘龙\n", "utf8");
  await writeFile(resolve(root, "拆文库", "盘龙", "章节", "第1章.md"), "第一章", "utf8");
  await writeFile(resolve(root, "长篇", "示例书", "大纲", "总纲.md"), "# 总纲\n", "utf8");
  await writeFile(resolve(root, "长篇", "示例书", "正文", "第001章.md"), "初稿", "utf8");
  await writeFile(resolve(root, "长篇", "示例书", ".git", "config"), "secret", "utf8");
  await writeFile(
    resolve(root, "长篇", "示例书", "正文", "node_modules", "fake-package", "index.js"),
    "x",
    "utf8",
  );
  await writeFile(resolve(root, "拆文库", "盘龙", ".omc", "state", "secrets.json"), "{}", "utf8");
  await writeFile(resolve(root, "长篇", "示例书", "封面.png"), "not-an-image", "utf8");
  return root;
}

async function createProjectDiscoveryWorkspace() {
  const root = await mkdtemp(resolve(tmpdir(), "oh-story-dashboard-projects-"));
  temporaryDirectories.push(root);

  await mkdir(resolve(root, "长篇", "标准长篇", "正文"), { recursive: true });
  await mkdir(resolve(root, "短篇", "标准短篇"), { recursive: true });
  await writeFile(resolve(root, "短篇", "标准短篇", "正文.md"), "正文", "utf8");
  await writeFile(resolve(root, "短篇", "标准短篇", "小节大纲.md"), "大纲", "utf8");
  await writeFile(resolve(root, "短篇", "标准短篇", "设定.md"), "设定", "utf8");

  await mkdir(resolve(root, "短篇", "构思中短篇"), { recursive: true });
  await writeFile(resolve(root, "短篇", "构思中短篇", "小节大纲.md"), "大纲", "utf8");
  await writeFile(resolve(root, "短篇", "构思中短篇", "设定.md"), "设定", "utf8");

  await mkdir(resolve(root, "普通资料"), { recursive: true });
  await writeFile(resolve(root, "普通资料", "正文.md"), "不是短篇工程", "utf8");
  await mkdir(resolve(root, "孤立设定"), { recursive: true });
  await writeFile(resolve(root, "孤立设定", "设定.md"), "只有单个设定文件", "utf8");

  await mkdir(resolve(root, "拆文库", "伪项目"), { recursive: true });
  await writeFile(resolve(root, "拆文库", "伪项目", "正文.md"), "拆文原文", "utf8");
  await writeFile(resolve(root, "拆文库", "伪项目", "设定.md"), "拆文资料", "utf8");

  return root;
}

// 一个目录超过单页 200 项即可验证分页；不用再造 5000 个文件测试全量树预算。
async function createOversizedWorkspace(fileCount = 205) {
  const root = await mkdtemp(resolve(tmpdir(), "oh-story-dashboard-oversized-"));
  temporaryDirectories.push(root);
  const body = resolve(root, "长篇", "巨书", "正文");
  const library = resolve(root, "拆文库", "盘龙");
  await mkdir(resolve(root, "长篇", "巨书", "大纲"), { recursive: true });
  await mkdir(body, { recursive: true });
  await mkdir(resolve(library, "章节"), { recursive: true });
  await writeFile(resolve(library, "拆文报告.md"), "# 盘龙\n", "utf8");
  for (let start = 0; start < fileCount; start += 200) {
    await Promise.all(
      Array.from({ length: Math.min(200, fileCount - start) }, (_, offset) =>
        writeFile(
          resolve(body, `第${String(start + offset + 1).padStart(5, "0")}章.md`),
          "初稿",
          "utf8",
        ),
      ),
    );
  }
  return root;
}

async function createDeepSearchWorkspace() {
  const root = await mkdtemp(resolve(tmpdir(), "oh-story-dashboard-deep-search-"));
  temporaryDirectories.push(root);
  const deepRoot = resolve(root, "A深项目", "正文");
  const targetRoot = resolve(root, "B目标项目", "正文");
  await mkdir(
    resolve(deepRoot, ...Array.from({ length: 25 }, (_, index) => `第${index + 1}层`)),
    { recursive: true },
  );
  await mkdir(targetRoot, { recursive: true });
  await writeFile(resolve(targetRoot, "第001章.md"), "目标正文", "utf8");
  return root;
}

async function createSearchBudgetWorkspace(fileCount = 5005) {
  const root = await mkdtemp(resolve(tmpdir(), "oh-story-dashboard-search-budget-"));
  temporaryDirectories.push(root);
  const body = resolve(root, "预算项目", "正文");
  await mkdir(body, { recursive: true });
  for (let start = 0; start < fileCount; start += 250) {
    await Promise.all(
      Array.from({ length: Math.min(250, fileCount - start) }, (_, offset) =>
        writeFile(
          resolve(body, `普通文件_${String(start + offset + 1).padStart(5, "0")}.md`),
          "正文",
          "utf8",
        ),
      ),
    );
  }
  return root;
}

async function startServer(root, options = {}) {
  const server = createDashboardServer({ root, ...options });
  await new Promise((accept, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", accept);
  });
  runningServers.push(server);
  const { port } = server.address();
  return `http://127.0.0.1:${port}`;
}

describe("workspace scanning", () => {
  test("recognizes standard long and short projects without treating loose files or libraries as projects", async () => {
    const root = await createProjectDiscoveryWorkspace();
    const workspace = await scanWorkspace(root);

    assert.deepEqual(
      workspace.projects.map((entry) => entry.path),
      ["短篇/标准短篇", "长篇/标准长篇", "短篇/构思中短篇"],
    );
    assert.deepEqual(workspace.libraries.map((entry) => entry.path), ["拆文库/伪项目"]);
    assert.ok(!workspace.projects.some((entry) => entry.path === "普通资料"));
    assert.ok(!workspace.projects.some((entry) => entry.path === "孤立设定"));
    assert.ok(!workspace.projects.some((entry) => entry.path.startsWith("拆文库/")));
  });

  test("does not use symlinked short-story marker files", async (context) => {
    const root = await createProjectDiscoveryWorkspace();
    const candidate = resolve(root, "短篇", "符号链接标记");
    await mkdir(candidate, { recursive: true });
    await writeFile(resolve(candidate, "设定.md"), "设定", "utf8");
    try {
      await symlink(resolve(root, "短篇", "标准短篇", "正文.md"), resolve(candidate, "正文.md"));
    } catch (error) {
      if (error?.code === "EPERM") {
        context.skip("当前平台不允许创建测试符号链接");
        return;
      }
      throw error;
    }

    const workspace = await scanWorkspace(root);
    assert.ok(!workspace.projects.some((entry) => entry.path === "短篇/符号链接标记"));
  });

  test("uses a stable dot path when the workspace itself is a short-story project", async () => {
    const root = await mkdtemp(resolve(tmpdir(), "oh-story-dashboard-root-project-"));
    temporaryDirectories.push(root);
    await writeFile(resolve(root, "正文.md"), "正文", "utf8");
    await writeFile(resolve(root, "小节大纲.md"), "大纲", "utf8");
    await writeFile(resolve(root, "设定.md"), "设定", "utf8");

    const workspace = await scanWorkspace(root);
    assert.deepEqual(workspace.projects.map((entry) => entry.path), ["."]);
    const page = await listWorkspaceDirectory(root, ".");
    assert.equal(page.path, ".");
    assert.deepEqual(
      page.entries.map((entry) => entry.name),
      ["设定.md", "小节大纲.md", "正文.md"],
    );
  });

  test("discovers roots without recursively serializing every manuscript", async () => {
    const workspace = await scanWorkspace(resolve("demo"));
    assert.deepEqual(
      workspace.libraries.map((entry) => entry.path),
      ["拆文库/曾将爱意私藏", "拆文库/盘龙"],
    );
    assert.deepEqual(
      workspace.projects.map((entry) => entry.path),
      ["长篇/让你管账号，你高燃混剪炸全网"],
    );
    assert.equal(workspace.stats.libraries, 2);
    assert.equal(workspace.stats.projects, 1);
    assert.equal(workspace.stats.editableFiles, null);
    assert.equal(workspace.stats.onDemand, true);
    assert.ok(workspace.libraries.every((entry) => entry.loaded === false));
    assert.ok(workspace.projects.every((entry) => entry.children.length === 0));
    assert.doesNotMatch(JSON.stringify(workspace), /第020章_老兵的礼物/);
    assert.equal(workspace.limits.truncated, false);
    assert.equal(workspace.limits.directoryPageSize, 200);
  });

  test("loads only one directory level and keeps infrastructure folders hidden", async () => {
    const root = await createWorkspace();
    const page = await listWorkspaceDirectory(root, "长篇/示例书");
    assert.doesNotMatch(JSON.stringify(page), /\.git/);
    assert.doesNotMatch(JSON.stringify(page), /第001章\.md/);
    assert.deepEqual(
      page.entries.filter((entry) => entry.type === "directory").map((entry) => entry.name),
      ["大纲", "正文"],
    );
    const cover = page.entries.find((entry) => entry.name === "封面.png");
    assert.equal(cover.editable, false);
    assert.equal(page.nextCursor, null);

    const bodyPage = await listWorkspaceDirectory(root, "长篇/示例书/正文");
    assert.deepEqual(bodyPage.entries.map((entry) => entry.name), ["第001章.md"]);
    assert.doesNotMatch(JSON.stringify(bodyPage), /node_modules|fake-package/);

    const libraryPage = await listWorkspaceDirectory(root, "拆文库/盘龙");
    assert.deepEqual(
      libraryPage.entries.map((entry) => entry.name),
      ["章节", "拆文报告.md"],
    );
    assert.doesNotMatch(JSON.stringify(libraryPage), /\.omc|secrets\.json/);
  });

  test("paginates a wide directory without dropping or duplicating files", async () => {
    const root = await createOversizedWorkspace();
    const path = "长篇/巨书/正文";
    const first = await listWorkspaceDirectory(root, path);
    const second = await listWorkspaceDirectory(root, path, first.nextCursor);
    assert.equal(first.entries.length, 200);
    assert.equal(first.nextCursor, "200");
    assert.equal(second.entries.length, 5);
    assert.equal(second.nextCursor, null);
    assert.equal(new Set([...first.entries, ...second.entries].map((entry) => entry.path)).size, 205);
  });

  test("searches unloaded descendants on demand and respects the active collection", async () => {
    const root = await createWorkspace();
    const projects = await searchWorkspace(root, "第001章", "projects");
    assert.deepEqual(projects.results.map((entry) => entry.path), [
      "长篇/示例书/正文/第001章.md",
    ]);
    const libraries = await searchWorkspace(root, "第1章", "libraries");
    assert.deepEqual(libraries.results.map((entry) => entry.path), [
      "拆文库/盘龙/章节/第1章.md",
    ]);
    assert.equal(projects.truncated, false);
    const pathOnly = await searchWorkspace(root, "示例书", "projects");
    assert.deepEqual(pathOnly.results, []);
  });

  test("continues searching later projects after one subtree exceeds the depth limit", async () => {
    const root = await createDeepSearchWorkspace();
    const result = await searchWorkspace(root, "第001章", "projects");
    assert.deepEqual(result.results.map((entry) => entry.path), [
      "B目标项目/正文/第001章.md",
    ]);
    assert.equal(result.truncated, true);
    assert.deepEqual(result.truncation, {
      byResults: false,
      byNodes: false,
      byDepth: true,
      byReadError: false,
    });
  });

  test("reports result-limit and node-budget truncation independently", async () => {
    const resultRoot = await createOversizedWorkspace(205);
    const byResults = await searchWorkspace(resultRoot, "第", "projects");
    assert.equal(byResults.results.length, 100);
    assert.deepEqual(byResults.truncation, {
      byResults: true,
      byNodes: false,
      byDepth: false,
      byReadError: false,
    });

    const budgetRoot = await createSearchBudgetWorkspace();
    const byNodes = await searchWorkspace(budgetRoot, "不存在的文件名", "projects");
    assert.deepEqual(byNodes.results, []);
    assert.deepEqual(byNodes.truncation, {
      byResults: false,
      byNodes: true,
      byDepth: false,
      byReadError: false,
    });
  });

  test("marks search results incomplete when an unloaded descendant is unreadable", async (context) => {
    if (process.platform === "win32" || process.getuid?.() === 0) {
      context.skip("当前平台或用户无法制造不可读目录");
      return;
    }
    const root = await createWorkspace();
    const restricted = resolve(root, "长篇", "示例书", "正文", "受限卷");
    await mkdir(restricted, { recursive: true });
    await writeFile(resolve(restricted, "目标章.md"), "不可读取的正文", "utf8");
    await chmod(restricted, 0o000);
    try {
      const baseUrl = await startServer(root);
      const response = await fetch(
        `${baseUrl}/api/search?q=${encodeURIComponent("目标章")}&scope=projects`,
      );
      assert.equal(response.status, 200);
      const result = await response.json();
      assert.deepEqual(result.results, []);
      assert.equal(result.truncated, true);
      assert.deepEqual(result.truncation, {
        byResults: false,
        byNodes: false,
        byDepth: false,
        byReadError: true,
      });
      assert.deepEqual(
        result.scanErrors.map(({ path, code }) => ({ path, code })),
        [{ path: "长篇/示例书/正文/受限卷", code: "EACCES" }],
      );
    } finally {
      await chmod(restricted, 0o755);
    }
  });
});

describe("path boundary", () => {
  test("rejects traversal and absolute paths", async () => {
    const root = await createWorkspace();
    await assert.rejects(
      resolveWorkspacePath(root, "../outside.md"),
      (error) => error instanceof DashboardError && error.code === "path_outside_workspace",
    );
    await assert.rejects(
      resolveWorkspacePath(root, "/etc/hosts"),
      (error) => error instanceof DashboardError && error.code === "path_outside_workspace",
    );
    await assert.rejects(
      resolveWorkspaceDirectory(root, "../outside"),
      (error) => error instanceof DashboardError && error.code === "path_outside_workspace",
    );
  });

  test("does not follow file symlinks", async (context) => {
    const root = await createWorkspace();
    const outside = resolve(root, "..", `outside-${Date.now()}.md`);
    await writeFile(outside, "outside", "utf8");
    temporaryDirectories.push(outside);
    try {
      await symlink(outside, resolve(root, "逃逸.md"));
    } catch (error) {
      if (error?.code === "EPERM") {
        context.skip("当前平台不允许创建测试符号链接");
        return;
      }
      throw error;
    }
    await assert.rejects(
      resolveWorkspacePath(root, "逃逸.md", { editableOnly: true }),
      (error) => error instanceof DashboardError && error.code === "symlink_not_editable",
    );
  });
});

describe("CLI portability", () => {
  test("uses each operating system's default-browser command", () => {
    const url = "http://127.0.0.1:43110";
    assert.deepEqual(browserLaunchCommand(url, "darwin"), {
      command: "open",
      args: [url],
    });
    assert.deepEqual(browserLaunchCommand(url, "linux"), {
      command: "xdg-open",
      args: [url],
    });
    assert.deepEqual(browserLaunchCommand(url, "win32"), {
      command: "cmd",
      args: ["/c", "start", "", url],
    });
  });

  test("recognizes the CLI entrypoint through a symlinked install path", async (context) => {
    const root = await createWorkspace();
    const alias = `${root}-alias`;
    temporaryDirectories.push(alias);
    try {
      await symlink(root, alias, process.platform === "win32" ? "junction" : "dir");
    } catch (error) {
      if (error?.code === "EPERM") {
        context.skip("当前平台不允许创建测试目录链接");
        return;
      }
      throw error;
    }

    assert.equal(
      pathsReferToSameFile(
        resolve(root, "长篇", "示例书", "正文", "第001章.md"),
        resolve(alias, "长篇", "示例书", "正文", "第001章.md"),
      ),
      true,
    );
  });

  test("rejects missing flag values and empty/non-numeric --port cleanly", () => {
    assert.throws(
      () => parseCliArguments(["--host"]),
      (error) => error instanceof DashboardError && error.code === "missing_host",
    );
    assert.throws(
      () => parseCliArguments(["--root", "--open"]),
      (error) => error instanceof DashboardError && error.code === "missing_root",
    );
    for (const badPort of ["", "   ", "-1", "70000", "43110.5", "abc"]) {
      assert.throws(
        () => parseCliArguments(["--port", badPort]),
        (error) => error instanceof DashboardError && error.code === "invalid_port",
      );
    }
    assert.equal(parseCliArguments(["--port", "0"]).port, 0);
    assert.equal(parseCliArguments(["--port", "65535"]).port, 65535);
  });
});

describe("HTTP API", () => {
  test("serves the bundled page and every asset it references", async () => {
    const baseUrl = await startServer(await createWorkspace());

    const page = await fetch(`${baseUrl}/`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-type"), /^text\/html/);
    const html = await page.text();
    const assetPaths = [...html.matchAll(/(?:href|src)="(\/[^"]+)"/g)].map((match) => match[1]);
    assert.deepEqual(assetPaths.sort(), ["/app.js", "/overview.js", "/styles.css", "/tokens.css"]);

    for (const [assetPath, contentType] of [
      ["/tokens.css", /^text\/css/],
      ["/styles.css", /^text\/css/],
      ["/app.js", /javascript/],
      ["/overview.js", /javascript/],
    ]) {
      const asset = await fetch(`${baseUrl}${assetPath}`);
      assert.equal(asset.status, 200, `${assetPath} must be served from the story skill bundle`);
      assert.match(asset.headers.get("content-type"), contentType);
      assert.ok((await asset.text()).length > 0, `${assetPath} must not be empty`);
    }
  });

  test("serves lazy roots, directory pages, and on-demand search", async () => {
    const root = await createWorkspace();
    const baseUrl = await startServer(root);

    const workspace = await fetch(`${baseUrl}/api/workspace`).then((response) => response.json());
    assert.deepEqual(workspace.projects[0].children, []);
    assert.doesNotMatch(JSON.stringify(workspace), /第001章\.md/);

    const tree = await fetch(
      `${baseUrl}/api/tree?path=${encodeURIComponent("长篇/示例书")}`,
    ).then((response) => response.json());
    assert.deepEqual(
      tree.entries.filter((entry) => entry.type === "directory").map((entry) => entry.name),
      ["大纲", "正文"],
    );

    const search = await fetch(
      `${baseUrl}/api/search?q=${encodeURIComponent("第001章")}&scope=projects`,
    ).then((response) => response.json());
    assert.deepEqual(search.results.map((entry) => entry.path), [
      "长篇/示例书/正文/第001章.md",
    ]);

    const traversal = await fetch(
      `${baseUrl}/api/tree?path=${encodeURIComponent("../outside")}`,
    );
    assert.equal(traversal.status, 403);
    const invalidCursor = await fetch(
      `${baseUrl}/api/tree?path=${encodeURIComponent("长篇/示例书")}&cursor=next`,
    );
    assert.equal(invalidCursor.status, 400);
    const hiddenDirectory = await fetch(
      `${baseUrl}/api/tree?path=${encodeURIComponent("长篇/示例书/.git")}`,
    );
    assert.equal(hiddenDirectory.status, 403);
  });

  test("escapes HTML-significant characters in JSON responses", async () => {
    const root = await createWorkspace();
    const baseUrl = await startServer(root);
    const query = "<script>alert(1)</script>&\u2028\u2029";

    const response = await fetch(
      `${baseUrl}/api/search?q=${encodeURIComponent(query)}&scope=projects`,
    );
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "application/json; charset=utf-8");

    const rawBody = await response.text();
    assert.doesNotMatch(rawBody, /[<>&\u2028\u2029]/u);
    assert.equal(JSON.parse(rawBody).query, query.trim());
  });

  test("loads and atomically saves an editable file", async () => {
    const root = await createWorkspace();
    const baseUrl = await startServer(root);
    const filePath = "长篇/示例书/正文/第001章.md";

    const loadedResponse = await fetch(
      `${baseUrl}/api/file?path=${encodeURIComponent(filePath)}`,
    );
    assert.equal(loadedResponse.status, 200);
    assert.match(loadedResponse.headers.get("content-security-policy"), /default-src 'self'/);
    const loaded = await loadedResponse.json();
    assert.equal(loaded.content, "初稿");

    const savedResponse = await fetch(`${baseUrl}/api/file`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        path: filePath,
        content: "修改后的正文",
        expectedVersion: loaded.version,
      }),
    });
    assert.equal(savedResponse.status, 200);
    const saved = await savedResponse.json();
    assert.equal(saved.ok, true);
    assert.equal(await readFile(resolve(root, filePath), "utf8"), "修改后的正文");
  });

  test("returns 409 instead of overwriting an externally changed file", async () => {
    const root = await createWorkspace();
    const baseUrl = await startServer(root);
    const filePath = "长篇/示例书/正文/第001章.md";
    const loaded = await fetch(
      `${baseUrl}/api/file?path=${encodeURIComponent(filePath)}`,
    ).then((response) => response.json());

    await new Promise((accept) => setTimeout(accept, 20));
    await writeFile(resolve(root, filePath), "外部程序的新内容", "utf8");

    const response = await fetch(`${baseUrl}/api/file`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        path: filePath,
        content: "Dashboard 里的旧内容",
        expectedVersion: loaded.version,
      }),
    });
    assert.equal(response.status, 409);
    const payload = await response.json();
    assert.equal(payload.error.code, "file_changed");
    assert.equal(await readFile(resolve(root, filePath), "utf8"), "外部程序的新内容");
  });

  test("deletes an unchanged editable file but rejects cross-origin deletion", async () => {
    const root = await createWorkspace();
    const baseUrl = await startServer(root);
    const filePath = "长篇/示例书/正文/第001章.md";
    const loaded = await fetch(
      `${baseUrl}/api/file?path=${encodeURIComponent(filePath)}`,
    ).then((response) => response.json());

    const rejected = await fetch(`${baseUrl}/api/file`, {
      method: "DELETE",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://example.com",
      },
      body: JSON.stringify({
        path: filePath,
        expectedVersion: loaded.version,
      }),
    });
    assert.equal(rejected.status, 403);
    assert.equal((await rejected.json()).error.code, "invalid_origin");
    assert.equal(await readFile(resolve(root, filePath), "utf8"), "初稿");

    const deletedResponse = await fetch(`${baseUrl}/api/file`, {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        path: filePath,
        expectedVersion: loaded.version,
      }),
    });
    assert.equal(deletedResponse.status, 200);
    const deleted = await deletedResponse.json();
    assert.deepEqual(deleted, { ok: true, path: filePath });
    await assert.rejects(
      readFile(resolve(root, filePath), "utf8"),
      (error) => error?.code === "ENOENT",
    );
  });

  test("does not delete a file changed after it was opened", async () => {
    const root = await createWorkspace();
    const baseUrl = await startServer(root);
    const filePath = "长篇/示例书/正文/第001章.md";
    const loaded = await fetch(
      `${baseUrl}/api/file?path=${encodeURIComponent(filePath)}`,
    ).then((response) => response.json());

    await new Promise((accept) => setTimeout(accept, 20));
    await writeFile(resolve(root, filePath), "外部程序的新内容", "utf8");

    const response = await fetch(`${baseUrl}/api/file`, {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        path: filePath,
        expectedVersion: loaded.version,
      }),
    });
    assert.equal(response.status, 409);
    assert.equal((await response.json()).error.code, "file_changed");
    assert.equal(await readFile(resolve(root, filePath), "utf8"), "外部程序的新内容");
  });

  test("accepts only one of several simultaneous saves based on the same version", async () => {
    const root = await createWorkspace();
    const baseUrl = await startServer(root);
    const filePath = "长篇/示例书/正文/第001章.md";
    const loaded = await fetch(
      `${baseUrl}/api/file?path=${encodeURIComponent(filePath)}`,
    ).then((response) => response.json());

    const responses = await Promise.all(
      Array.from({ length: 8 }, (_, index) =>
        fetch(`${baseUrl}/api/file`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            path: filePath,
            content: `并发写入-${index}`,
            expectedVersion: loaded.version,
          }),
        }),
      ),
    );
    const statuses = responses.map((response) => response.status);
    assert.equal(statuses.filter((status) => status === 200).length, 1, statuses);
    assert.equal(statuses.filter((status) => status === 409).length, 7, statuses);
    assert.match(await readFile(resolve(root, filePath), "utf8"), /^并发写入-[0-7]$/);
  });

  test("serializes simultaneous save and delete operations on the same version", async () => {
    const root = await createWorkspace();
    const baseUrl = await startServer(root);
    const filePath = "长篇/示例书/正文/第001章.md";
    const loaded = await fetch(
      `${baseUrl}/api/file?path=${encodeURIComponent(filePath)}`,
    ).then((response) => response.json());
    const versionedPath = { path: filePath, expectedVersion: loaded.version };

    const [saved, deleted] = await Promise.all([
      fetch(`${baseUrl}/api/file`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...versionedPath, content: "保存胜出时的正文" }),
      }),
      fetch(`${baseUrl}/api/file`, {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(versionedPath),
      }),
    ]);
    assert.deepEqual([saved.status, deleted.status].sort(), [200, 409]);
    if (saved.status === 200) {
      assert.equal(await readFile(resolve(root, filePath), "utf8"), "保存胜出时的正文");
    } else {
      await assert.rejects(
        readFile(resolve(root, filePath), "utf8"),
        (error) => error?.code === "ENOENT",
      );
    }
  });

  test("rejects unsupported files, traversal, and malformed JSON", async () => {
    const root = await createWorkspace();
    const baseUrl = await startServer(root);

    const unsupported = await fetch(
      `${baseUrl}/api/file?path=${encodeURIComponent("长篇/示例书/封面.png")}`,
    );
    assert.equal(unsupported.status, 415);

    const traversal = await fetch(
      `${baseUrl}/api/file?path=${encodeURIComponent("../outside.md")}`,
    );
    assert.equal(traversal.status, 403);

    const malformed = await fetch(`${baseUrl}/api/file`, {
      method: "PUT",
      body: "{bad",
    });
    assert.equal(malformed.status, 400);
    assert.equal((await malformed.json()).error.code, "invalid_json");

    const versionless = await fetch(`${baseUrl}/api/file`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        path: "长篇/示例书/正文/第001章.md",
        content: "不能无版本覆盖",
      }),
    });
    assert.equal(versionless.status, 400);
    assert.equal((await versionless.json()).error.code, "missing_file_version");

    // 删除同样必须带版本号：409 那道比较挡不住它（NaN > 0.5 恒为 false），
    // 少了这条断言，去掉守卫也能一路绿灯把章节删干净。
    const chapterPath = "长篇/示例书/正文/第001章.md";
    const versionlessDelete = await fetch(`${baseUrl}/api/file`, {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: chapterPath }),
    });
    assert.equal(versionlessDelete.status, 400);
    assert.equal((await versionlessDelete.json()).error.code, "missing_file_version");
    assert.equal(await readFile(resolve(root, chapterPath), "utf8"), "初稿");
  });

  test("keeps the saved file's permission bits instead of letting umask narrow them", async (context) => {
    if (process.platform === "win32") {
      context.skip("Windows 不使用 POSIX 权限位");
      return;
    }
    const root = await createWorkspace();
    const baseUrl = await startServer(root);
    const filePath = "长篇/示例书/正文/第001章.md";
    const absolutePath = resolve(root, filePath);
    await chmod(absolutePath, 0o664);

    const previousUmask = process.umask(0o022);
    try {
      const loaded = await fetch(
        `${baseUrl}/api/file?path=${encodeURIComponent(filePath)}`,
      ).then((response) => response.json());
      const saved = await fetch(`${baseUrl}/api/file`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          path: filePath,
          content: "改过的正文",
          expectedVersion: loaded.version,
        }),
      });
      assert.equal(saved.status, 200);
      assert.equal((await stat(absolutePath)).mode & 0o777, 0o664);
    } finally {
      process.umask(previousUmask);
    }
  });

  test("still serves the rest of the workspace when one library directory is unreadable", async (context) => {
    if (process.platform === "win32" || process.getuid?.() === 0) {
      context.skip("当前平台或用户无法制造不可读目录");
      return;
    }
    const root = await createWorkspace();
    const baseUrl = await startServer(root);
    const libraryRoot = resolve(root, "拆文库");
    await chmod(libraryRoot, 0o000);
    try {
      const response = await fetch(`${baseUrl}/api/workspace`);
      assert.equal(response.status, 200);
      const payload = await response.json();
      assert.deepEqual(payload.libraries, []);
      assert.equal(payload.limits.truncated, true);
      assert.equal(payload.limits.truncatedByReadError, true);
      assert.deepEqual(
        payload.scanErrors.map(({ path, code }) => ({ path, code })),
        [{ path: "拆文库", code: "EACCES" }],
      );
      assert.deepEqual(
        payload.projects.map((entry) => entry.path),
        ["长篇/示例书"],
      );
    } finally {
      await chmod(libraryRoot, 0o755);
    }
  });

  test("reports an actionable error when the workspace root itself is unreadable", async (context) => {
    if (process.platform === "win32" || process.getuid?.() === 0) {
      context.skip("当前平台或用户无法制造不可读目录");
      return;
    }
    const root = await createWorkspace();
    const baseUrl = await startServer(root);
    await chmod(root, 0o000);
    try {
      const response = await fetch(`${baseUrl}/api/workspace`);
      assert.equal(response.status, 403);
      const payload = await response.json();
      assert.equal(payload.error.code, "workspace_unreadable");
      assert.match(payload.error.message, /工作区目录无法读取/);
    } finally {
      await chmod(root, 0o755);
    }
  });

  test("rejects hidden/infrastructure directory files on GET/PUT/DELETE while allowing ./book lookup and .story", async () => {
    const root = await createWorkspace();
    await mkdir(resolve(root, ".claude"), { recursive: true });
    await mkdir(resolve(root, ".codex"), { recursive: true });
    await mkdir(resolve(root, ".story"), { recursive: true });
    await mkdir(resolve(root, "book", "正文"), { recursive: true });
    const claudeContent = '{"hooks":{}}';
    const codexContent = '{"hooks":{}}';
    const claudeVersion = createHash("sha256").update(claudeContent, "utf8").digest("hex");
    const codexVersion = createHash("sha256").update(codexContent, "utf8").digest("hex");
    await writeFile(resolve(root, ".claude", "settings.local.json"), claudeContent, "utf8");
    await writeFile(resolve(root, ".codex", "hooks.json"), codexContent, "utf8");
    await writeFile(resolve(root, ".story", "notes.md"), "作者记忆", "utf8");
    await writeFile(resolve(root, "book", "正文", "第1章.md"), "第一章", "utf8");

    const baseUrl = await startServer(root);

    for (const [hiddenPath, version, original] of [
      [".claude/settings.local.json", claudeVersion, claudeContent],
      [".codex/hooks.json", codexVersion, codexContent],
      ["拆文库/盘龙/.omc/state/secrets.json", createHash("sha256").update("{}", "utf8").digest("hex"), "{}"],
    ]) {
      const getRes = await fetch(`${baseUrl}/api/file?path=${encodeURIComponent(hiddenPath)}`);
      assert.equal(getRes.status, 403, `GET ${hiddenPath} must 403`);
      assert.equal((await getRes.json()).error.code, "directory_hidden");

      const putRes = await fetch(`${baseUrl}/api/file`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: hiddenPath, content: "pwned", expectedVersion: version }),
      });
      assert.equal(putRes.status, 403, `PUT ${hiddenPath} must 403`);
      assert.equal((await putRes.json()).error.code, "directory_hidden");

      const delRes = await fetch(`${baseUrl}/api/file`, {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: hiddenPath, expectedVersion: version }),
      });
      assert.equal(delRes.status, 403, `DELETE ${hiddenPath} must 403`);
      assert.equal((await delRes.json()).error.code, "directory_hidden");
      assert.equal(await readFile(resolve(root, hiddenPath), "utf8"), original);
    }

    // Leading ./ prefix on a visible directory must succeed (not be rejected as hidden ".")
    const dotSlashTree = await fetch(`${baseUrl}/api/tree?path=${encodeURIComponent("./book")}`);
    assert.equal(dotSlashTree.status, 200);
    const dotSlashPayload = await dotSlashTree.json();
    assert.equal(dotSlashPayload.path, "book");
    assert.deepEqual(dotSlashPayload.entries.map((entry) => entry.name), ["正文"]);

    const dotSlashFile = await fetch(`${baseUrl}/api/file?path=${encodeURIComponent("./book/正文/第1章.md")}`);
    assert.equal(dotSlashFile.status, 200);
    assert.equal((await dotSlashFile.json()).content, "第一章");

    // .story is explicitly allowed by shouldIgnoreDirectory
    const storyFile = await fetch(`${baseUrl}/api/file?path=${encodeURIComponent(".story/notes.md")}`);
    assert.equal(storyFile.status, 200);
    assert.equal((await storyFile.json()).content, "作者记忆");

    // Symlinked directory pointing into a hidden dir must also be rejected on file access
    let linked = false;
    try {
      await symlink(resolve(root, ".claude"), resolve(root, "visible-link"), "dir");
      linked = true;
    } catch {}
    if (linked) {
      const symlinkFileRes = await fetch(
        `${baseUrl}/api/file?path=${encodeURIComponent("visible-link/settings.local.json")}`,
      );
      assert.equal(symlinkFileRes.status, 403);
      assert.equal((await symlinkFileRes.json()).error.code, "directory_hidden");
    }
  });
});

const PASSPHRASE = "test-pass-2345";

function startLanServer(root, address = "192.168.1.20") {
  return startServer(root, { lan: true, passphrase: PASSPHRASE, clientAddress: () => address });
}

function rawRequest(baseUrl, path, { method = "GET", headers = {}, body } = {}) {
  return new Promise((accept, reject) => {
    const request = httpRequest(new URL(path, baseUrl), { method, headers }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () =>
        accept({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks).toString("utf8") }),
      );
    });
    request.on("error", reject);
    request.end(body);
  });
}

async function lanLogin(baseUrl) {
  const response = await fetch(`${baseUrl}/?key=${PASSPHRASE}`, { redirect: "manual" });
  assert.equal(response.status, 200);
  const cookie = response.headers.get("set-cookie");
  return cookie.split(";")[0];
}

const jsonHeaders = (cookie) => ({ "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) });

describe("LAN access", () => {
  test("network mode never starts without a passphrase, and --allow-network now means --lan", async () => {
    const root = await createWorkspace();
    for (const options of [{ allowNetwork: true }, { lan: true }, { lan: true, passphrase: "short" }, { lan: true, passphrase: "elevenchars" }]) {
      assert.throws(
        () => createDashboardServer({ root, ...options }),
        (error) => error instanceof DashboardError && error.code === "passphrase_required",
      );
    }
    assert.deepEqual(
      [parseCliArguments(["--lan"]).host, parseCliArguments(["--lan"]).lan],
      ["0.0.0.0", true],
    );
    assert.equal(parseCliArguments(["--allow-network"]).lan, true);
    assert.equal(parseCliArguments(["--allow-network", "--host", "0.0.0.0"]).lan, true);
    assert.equal(parseCliArguments(["--lan", "--host", "127.0.0.1"]).host, "127.0.0.1");
    assert.throws(
      () => parseCliArguments(["--host", "0.0.0.0"]),
      (error) => error instanceof DashboardError && error.code === "network_binding_requires_opt_in",
    );

    // 旧参数下的远程请求也必须先输口令。
    const baseUrl = await startServer(root, {
      allowNetwork: true,
      passphrase: PASSPHRASE,
      clientAddress: () => "10.0.0.8",
    });
    assert.equal((await fetch(`${baseUrl}/api/workspace`)).status, 401);
  });

  test("--no-passphrase opens LAN reading without a key but keeps the network and read-only limits", async () => {
    assert.equal(parseCliArguments(["--lan", "--no-passphrase"]).noPassphrase, true);
    assert.throws(
      () => parseCliArguments(["--no-passphrase"]),
      (error) => error instanceof DashboardError && error.code === "no_passphrase_requires_lan",
    );
    assert.deepEqual(lanUrls("192.168.1.5", 1, undefined, {}), ["http://192.168.1.5:1/"]);

    const root = await createWorkspace();
    const baseUrl = await startServer(root, { lan: true, openAccess: true, clientAddress: () => "192.168.1.20" });
    const workspace = await fetch(`${baseUrl}/api/workspace`);
    assert.equal(workspace.status, 200);
    assert.deepEqual((await workspace.json()).access, { readOnly: true, network: true, passphrase: false });
    const page = await fetch(`${baseUrl}/`);
    assert.match(await page.text(), /app\.js/);
    const write = await fetch(`${baseUrl}/api/file`, {
      method: "PUT",
      headers: jsonHeaders(),
      body: JSON.stringify({ path: "长篇/示例书/大纲/总纲.md", content: "x" }),
    });
    assert.equal(write.status, 403);

    const publicUrl = await startServer(root, { lan: true, openAccess: true, clientAddress: () => "8.8.8.8" });
    assert.equal((await fetch(`${publicUrl}/api/workspace`)).status, 403);
  });

  test("classifies clients by socket address and prints one URL per external IPv4 interface", () => {
    for (const address of ["127.0.0.1", "127.8.9.10", "::1", "::ffff:127.0.0.1"]) {
      assert.equal(isLoopbackAddress(address), true, address);
    }
    for (const address of ["192.168.1.2", "::ffff:192.168.1.2", "fe80::1", "", undefined]) {
      assert.equal(isLoopbackAddress(address), false, String(address));
    }
    const interfaces = {
      lo: [{ address: "127.0.0.1", family: "IPv4", internal: true }],
      wlan0: [
        { address: "192.168.1.5", family: "IPv4", internal: false },
        { address: "fe80::5", family: "IPv6", internal: false },
      ],
      eth0: [{ address: "10.0.0.5", family: "IPv4", internal: false }],
    };
    assert.deepEqual(lanUrls("0.0.0.0", 43110, "abc def", interfaces), [
      "http://192.168.1.5:43110/?key=abc%20def",
      "http://10.0.0.5:43110/?key=abc%20def",
    ]);
    assert.deepEqual(lanUrls("192.168.1.5", 1, "k", interfaces), ["http://192.168.1.5:1/?key=k"]);
  });

  test("remote clients see a passphrase page, get 401 from the API, and log in through ?key=", async () => {
    const root = await createWorkspace();
    const baseUrl = await startLanServer(root);

    const page = await fetch(`${baseUrl}/`);
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /访问口令/);
    assert.doesNotMatch(html, /app\.js/);
    assert.equal((await fetch(`${baseUrl}/styles.css`)).status, 200);
    for (const path of ["/app.js", "/api/workspace", "/api/reviews", `/api/file?path=${encodeURIComponent("长篇/示例书/大纲/总纲.md")}`]) {
      const response = await fetch(`${baseUrl}${path}`);
      assert.equal(response.status, 401, path);
    }
    const unauthorized = await fetch(`${baseUrl}/api/workspace`);
    assert.equal((await unauthorized.json()).error.code, "passphrase_required");
    assert.equal(
      (await fetch(`${baseUrl}/api/workspace`, { headers: { Cookie: `story_session_0=${PASSPHRASE}` } })).status,
      401,
    );

    const login = await fetch(`${baseUrl}/?key=${PASSPHRASE}&file=${encodeURIComponent("长篇/示例书/大纲/总纲.md")}`, {
      redirect: "manual",
    });
    assert.equal(login.status, 200);
    const setCookie = login.headers.get("set-cookie");
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, /SameSite=Strict/);
    assert.doesNotMatch(setCookie, new RegExp(PASSPHRASE));
    const body = await login.text();
    assert.doesNotMatch(body, new RegExp(PASSPHRASE));
    assert.match(body, /http-equiv="refresh"/);
    assert.match(body, /url=\/\?file=/);

    const cookie = setCookie.split(";")[0];
    const workspace = await fetch(`${baseUrl}/api/workspace`, { headers: { Cookie: cookie } });
    assert.equal(workspace.status, 200);
    assert.deepEqual((await workspace.json()).access, { readOnly: true, network: true, passphrase: true });
    const file = await fetch(
      `${baseUrl}/api/file?path=${encodeURIComponent("长篇/示例书/大纲/总纲.md")}`,
      { headers: { Cookie: cookie } },
    );
    assert.equal((await file.json()).content, "# 总纲\n");
    assert.equal((await fetch(`${baseUrl}/app.js`, { headers: { Cookie: cookie } })).status, 200);
  });

  test("locks out repeated wrong passphrases for a while", async () => {
    const baseUrl = await startLanServer(await createWorkspace());
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const wrong = await fetch(`${baseUrl}/?key=wrong-guess-${attempt}`);
      assert.equal(wrong.status, 401);
      assert.match(await wrong.text(), /口令不对/);
    }
    const locked = await fetch(`${baseUrl}/?key=${PASSPHRASE}`, { redirect: "manual" });
    assert.equal(locked.status, 429);
    assert.equal(locked.headers.get("set-cookie"), null);
  });

  test("remote clients cannot save or delete originals, and writes need a same-origin page", async () => {
    const root = await createWorkspace();
    const baseUrl = await startLanServer(root);
    const cookie = await lanLogin(baseUrl);
    const filePath = "长篇/示例书/正文/第001章.md";
    const loaded = await fetch(`${baseUrl}/api/file?path=${encodeURIComponent(filePath)}`, {
      headers: { Cookie: cookie },
    }).then((response) => response.json());

    for (const method of ["PUT", "DELETE"]) {
      const response = await fetch(`${baseUrl}/api/file`, {
        method,
        headers: jsonHeaders(cookie),
        body: JSON.stringify({ path: filePath, content: "远程改写", expectedVersion: loaded.version }),
      });
      assert.equal(response.status, 403, method);
      assert.equal((await response.json()).error.code, "read_only");
    }
    assert.equal(await readFile(resolve(root, filePath), "utf8"), "初稿");

    const crossSite = await fetch(`${baseUrl}/api/review`, {
      method: "POST",
      headers: { ...jsonHeaders(cookie), Origin: "http://evil.example" },
      body: JSON.stringify({ path: filePath, item: { line: 1, quote: "初稿", verdict: "change" } }),
    });
    assert.equal(crossSite.status, 403);
    assert.equal((await crossSite.json()).error.code, "invalid_origin");

    const added = await fetch(`${baseUrl}/api/review`, {
      method: "POST",
      headers: { ...jsonHeaders(cookie), Origin: baseUrl },
      body: JSON.stringify({ path: filePath, item: { line: 1, quote: "初稿", verdict: "change", note: "开头再紧一点" } }),
    });
    assert.equal(added.status, 200);
    const payload = await added.json();
    assert.equal(payload.item.from, "lan");
    assert.equal(payload.item.note, "开头再紧一点");
  });

  test("loopback clients keep full access in LAN mode, but a foreign Host header is treated as remote", async () => {
    const root = await createWorkspace();
    const baseUrl = await startServer(root, { lan: true, passphrase: PASSPHRASE });
    const filePath = "长篇/示例书/正文/第001章.md";
    const workspace = await fetch(`${baseUrl}/api/workspace`).then((response) => response.json());
    assert.deepEqual(workspace.access, { readOnly: false, network: true, passphrase: true });
    const loaded = await fetch(`${baseUrl}/api/file?path=${encodeURIComponent(filePath)}`).then((response) =>
      response.json(),
    );
    const saved = await fetch(`${baseUrl}/api/file`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Origin: baseUrl },
      body: JSON.stringify({ path: filePath, content: "本机改稿", expectedVersion: loaded.version }),
    });
    assert.equal(saved.status, 200);

    const rebinding = await rawRequest(baseUrl, "/api/workspace", { headers: { Host: "evil.example:43110" } });
    assert.equal(rebinding.status, 401);
  });

  test("the default loopback server still rejects foreign Host headers", async () => {
    const baseUrl = await startServer(await createWorkspace());
    const response = await rawRequest(baseUrl, "/api/workspace", { headers: { Host: "192.168.1.5:43110" } });
    assert.equal(response.status, 403);
    assert.equal(JSON.parse(response.body).error.code, "invalid_host");
    const workspace = await fetch(`${baseUrl}/api/workspace`).then((result) => result.json());
    assert.deepEqual(workspace.access, { readOnly: false, network: false, passphrase: false });
  });
});

describe("Review annotations", () => {
  const filePath = "长篇/示例书/大纲/总纲.md";
  const review = (baseUrl, method, body) =>
    fetch(`${baseUrl}/api/review`, { method, headers: jsonHeaders(), body: JSON.stringify(body) });

  test("adds, updates, lists, and deletes items stored beside the workspace, never in the original", async () => {
    const root = await createWorkspace();
    const baseUrl = await startServer(root);

    const empty = await fetch(`${baseUrl}/api/review?path=${encodeURIComponent(filePath)}`).then((r) => r.json());
    assert.deepEqual(empty.items, []);

    const added = await review(baseUrl, "POST", {
      path: filePath,
      item: { line: 1, quote: `  ${"总纲".repeat(100)}  `, verdict: "agree" },
    }).then((r) => r.json());
    assert.equal(added.item.status, "open");
    assert.equal(added.item.from, "local");
    assert.equal(added.item.quote.length, 120);
    assert.ok(added.item.createdAt && added.item.updatedAt);
    const second = await review(baseUrl, "POST", {
      path: filePath,
      item: { line: 1, quote: "总纲", verdict: "change", note: "补一条主线" },
    }).then((r) => r.json());

    const stored = JSON.parse(await readFile(resolve(root, ".story", "review", `${filePath}.json`), "utf8"));
    assert.equal(stored.path, filePath);
    assert.equal(stored.items.length, 2);
    assert.equal(await readFile(resolve(root, filePath), "utf8"), "# 总纲\n");

    const stale = await review(baseUrl, "PUT", {
      path: filePath,
      id: second.item.id,
      expectedVersion: added.version,
      changes: { status: "done" },
    });
    assert.equal(stale.status, 409);
    assert.equal((await stale.json()).error.code, "review_changed");
    const missingVersion = await review(baseUrl, "DELETE", { path: filePath, id: second.item.id });
    assert.equal(missingVersion.status, 409);

    const done = await review(baseUrl, "PUT", {
      path: filePath,
      id: second.item.id,
      expectedVersion: second.version,
      changes: { status: "done", reply: "已在总纲补上主线" },
    }).then((r) => r.json());
    const updated = done.items.find((item) => item.id === second.item.id);
    assert.equal(updated.status, "done");
    assert.equal(updated.reply, "已在总纲补上主线");
    assert.equal(updated.verdict, "change");

    const listing = await fetch(`${baseUrl}/api/reviews`).then((r) => r.json());
    assert.deepEqual(listing.files, [{ path: filePath, open: 1, total: 2 }]);

    let version = done.version;
    for (const id of [added.item.id, second.item.id]) {
      const removed = await review(baseUrl, "DELETE", { path: filePath, id, expectedVersion: version });
      assert.equal(removed.status, 200);
      version = (await removed.json()).version;
    }
    await assert.rejects(
      readFile(resolve(root, ".story", "review", `${filePath}.json`), "utf8"),
      (error) => error?.code === "ENOENT",
    );
    assert.deepEqual((await fetch(`${baseUrl}/api/reviews`).then((r) => r.json())).files, []);
  });

  test("serializes simultaneous additions without losing any", async () => {
    const root = await createWorkspace();
    const baseUrl = await startServer(root);
    const responses = await Promise.all(
      Array.from({ length: 8 }, (_, index) =>
        review(baseUrl, "POST", { path: filePath, item: { line: 1, quote: `第${index}条`, verdict: "change" } }),
      ),
    );
    assert.deepEqual(responses.map((response) => response.status), Array(8).fill(200));
    const current = await fetch(`${baseUrl}/api/review?path=${encodeURIComponent(filePath)}`).then((r) => r.json());
    assert.equal(current.items.length, 8);
  });

  test("rejects invalid items and unsafe or hidden paths, and keeps .story/review out of the tree", async () => {
    const root = await createWorkspace();
    await mkdir(resolve(root, ".claude"), { recursive: true });
    await writeFile(resolve(root, ".claude", "settings.json"), "{}", "utf8");
    await mkdir(resolve(root, ".story", "review"), { recursive: true });
    await writeFile(resolve(root, ".story", "notes.md"), "作者记忆", "utf8");
    await writeFile(resolve(root, ".story", "review", "a.md.json"), '{"items":[]}', "utf8");
    await writeFile(resolve(root, "正文.md"), "正文", "utf8");
    await writeFile(resolve(root, "设定.md"), "设定", "utf8");
    const baseUrl = await startServer(root);

    for (const [path, status] of [
      ["../outside.md", 403],
      [".claude/settings.json", 403],
      [".story/review/a.md.json", 403],
      ["长篇/示例书/不存在.md", 404],
      ["长篇/示例书/封面.png", 415],
    ]) {
      const read = await fetch(`${baseUrl}/api/review?path=${encodeURIComponent(path)}`);
      assert.equal(read.status, status, `GET ${path}`);
      const write = await review(baseUrl, "POST", { path, item: { line: 1, quote: "", verdict: "agree" } });
      assert.equal(write.status, status, `POST ${path}`);
    }
    for (const item of [
      { line: 1, verdict: "maybe" },
      { line: 0, verdict: "agree" },
      { line: 1, verdict: "agree", note: "长".repeat(2001) },
      { line: 1, verdict: "agree", note: 3 },
    ]) {
      const response = await review(baseUrl, "POST", { path: filePath, item });
      assert.equal(response.status, 400, JSON.stringify(item).slice(0, 60));
    }
    const added = await review(baseUrl, "POST", { path: filePath, item: { line: 1, verdict: "agree" } }).then((r) => r.json());
    const badStatus = await review(baseUrl, "PUT", {
      path: filePath,
      id: added.item.id,
      expectedVersion: added.version,
      changes: { status: "closed" },
    });
    assert.equal(badStatus.status, 400);
    const unknown = await review(baseUrl, "PUT", {
      path: filePath,
      id: "missing",
      expectedVersion: added.version,
      changes: { status: "done" },
    });
    assert.equal(unknown.status, 404);

    const storyTree = await fetch(`${baseUrl}/api/tree?path=.story`).then((r) => r.json());
    assert.deepEqual(storyTree.entries.map((entry) => entry.name), ["notes.md"]);
    assert.equal((await fetch(`${baseUrl}/api/tree?path=${encodeURIComponent(".story/review")}`)).status, 403);
    assert.equal(
      (await fetch(`${baseUrl}/api/file?path=${encodeURIComponent(".story/review/a.md.json")}`)).status,
      403,
    );
    const search = await fetch(`${baseUrl}/api/search?q=${encodeURIComponent("a.md")}&scope=projects`).then((r) =>
      r.json(),
    );
    assert.deepEqual(search.results, []);
  });

  test("refuses a review directory that escapes the workspace through a symlink", async (context) => {
    const root = await createWorkspace();
    const outside = await mkdtemp(resolve(tmpdir(), "oh-story-dashboard-outside-"));
    temporaryDirectories.push(outside);
    await mkdir(resolve(root, ".story"), { recursive: true });
    try {
      await symlink(outside, resolve(root, ".story", "review"), "dir");
    } catch (error) {
      if (error?.code === "EPERM") {
        context.skip("当前平台不允许创建测试符号链接");
        return;
      }
      throw error;
    }
    const baseUrl = await startServer(root);
    const response = await review(baseUrl, "POST", { path: filePath, item: { line: 1, verdict: "agree" } });
    assert.equal(response.status, 403);
    assert.deepEqual(await readdir(outside), []);
    assert.deepEqual((await fetch(`${baseUrl}/api/reviews`).then((r) => r.json())).files, []);
  });
});

describe("LAN hardening", () => {
  const manuscript = "长篇/示例书/大纲/总纲.md";
  const form = (fields) => new URLSearchParams(fields).toString();
  const formHeaders = { "Content-Type": "application/x-www-form-urlencoded" };

  test("accepts only private-network peers and lists only private addresses", async () => {
    for (const address of [
      "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.0.9", "169.254.1.1", "100.64.0.1",
      "100.127.255.254", "::ffff:10.0.0.1", "fd12::1", "fc00::1", "fe80::1", "fe80::1%eth0",
    ]) {
      assert.equal(isPrivateNetworkAddress(address), true, address);
    }
    for (const address of [
      "8.8.8.8", "172.32.0.1", "100.128.0.1", "11.0.0.1", "::ffff:8.8.8.8", "2001:db8::1", "::1", "127.0.0.1", "",
    ]) {
      assert.equal(isPrivateNetworkAddress(address), false, address);
    }
    const interfaces = {
      eth0: [{ address: "203.0.113.7", family: "IPv4", internal: false }],
      tailscale0: [{ address: "100.100.1.2", family: "IPv4", internal: false }],
    };
    assert.deepEqual(lanUrls("0.0.0.0", 1, "k", interfaces), ["http://100.100.1.2:1/?key=k"]);
    assert.deepEqual(lanUrls("203.0.113.7", 1, "k", interfaces), []);

    const root = await createWorkspace();
    for (const address of ["8.8.8.8", "::ffff:203.0.113.7"]) {
      const baseUrl = await startLanServer(root, address);
      for (const path of ["/", `/?key=${PASSPHRASE}`, "/api/workspace"]) {
        const response = await fetch(`${baseUrl}${path}`);
        assert.equal(response.status, 403, `${address} ${path}`);
        assert.equal((await response.json()).error.code, "network_not_allowed");
      }
    }
  });

  test("remote clients cannot read dotfiles or non-manuscript files, and do not see them in tree or search", async () => {
    const root = await createWorkspace();
    await writeFile(resolve(root, ".mcp.json"), '{"token":"secret"}', "utf8");
    await mkdir(resolve(root, ".story"), { recursive: true });
    await writeFile(resolve(root, ".story", "notes.md"), "作者记忆", "utf8");
    await writeFile(resolve(root, "长篇", "示例书", ".草稿.md"), "隐藏", "utf8");
    await writeFile(resolve(root, "长篇", "示例书", "数据.json"), "{}", "utf8");
    const baseUrl = await startLanServer(root);
    const cookie = await lanLogin(baseUrl);
    const get = (path) => fetch(`${baseUrl}${path}`, { headers: { Cookie: cookie } });

    for (const [path, status] of [
      [".mcp.json", 403],
      [".story/notes.md", 403],
      ["长篇/示例书/.草稿.md", 403],
      ["长篇/示例书/数据.json", 415],
    ]) {
      const response = await get(`/api/file?path=${encodeURIComponent(path)}`);
      assert.equal(response.status, status, path);
      assert.doesNotMatch(await response.text(), /secret|作者记忆|隐藏/);
    }
    assert.equal((await get(`/api/tree?path=.story`)).status, 403);
    const tree = await get(`/api/tree?path=${encodeURIComponent("长篇/示例书")}`).then((r) => r.json());
    assert.ok(!tree.entries.some((entry) => entry.name.startsWith(".")));
    assert.equal(tree.entries.find((entry) => entry.name === "数据.json").editable, false);
    const search = await get(`/api/search?q=${encodeURIComponent("草稿")}&scope=projects`).then((r) => r.json());
    assert.deepEqual(search.results, []);

    // 本机仍可读这些文件，行为不变。
    const local = await startServer(root);
    assert.equal((await fetch(`${local}/api/file?path=${encodeURIComponent(".story/notes.md")}`)).status, 200);
  });

  test("a passphrase in a third-party image request is neither checked nor counted", async () => {
    const baseUrl = await startLanServer(await createWorkspace());
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const response = await fetch(`${baseUrl}/?key=wrong-${attempt}`, {
        headers: { "Sec-Fetch-Dest": "image", "Sec-Fetch-Site": "cross-site" },
      });
      assert.equal(response.status, 401);
    }
    const embedded = await fetch(`${baseUrl}/?key=${PASSPHRASE}`, {
      headers: { "Sec-Fetch-Dest": "image", "Sec-Fetch-Site": "cross-site" },
    });
    assert.equal(embedded.headers.get("set-cookie"), null);
    const opened = await fetch(`${baseUrl}/?key=${PASSPHRASE}`, {
      headers: { "Sec-Fetch-Dest": "document", "Sec-Fetch-Site": "none" },
    });
    assert.equal(opened.status, 200);
    assert.match(opened.headers.get("set-cookie"), /story_session_/);
  });

  test("caps failed attempts across all devices and only evicts expired records", async () => {
    let time = 1_000_000;
    const root = await createWorkspace();
    let address = "192.168.1.1";
    const baseUrl = await startServer(root, {
      lan: true,
      passphrase: PASSPHRASE,
      clientAddress: () => address,
      now: () => time,
    });
    for (let index = 0; index < 30; index += 1) {
      address = `192.168.2.${index + 1}`;
      assert.equal((await fetch(`${baseUrl}/?key=wrong`)).status, 401);
    }
    address = "192.168.3.1";
    assert.equal((await fetch(`${baseUrl}/?key=${PASSPHRASE}`)).status, 429);
    time += 61_000;
    assert.equal((await fetch(`${baseUrl}/?key=${PASSPHRASE}`)).status, 200);

    address = "192.168.4.4";
    for (let attempt = 0; attempt < 5; attempt += 1) await fetch(`${baseUrl}/?key=wrong`);
    assert.equal((await fetch(`${baseUrl}/?key=${PASSPHRASE}`)).status, 429);
    time += 61_000;
    assert.equal((await fetch(`${baseUrl}/?key=${PASSPHRASE}`)).status, 200);
  });

  test("the passphrase form posts to /login and redirects with 303; cross-site posts are refused", async () => {
    const baseUrl = await startLanServer(await createWorkspace());
    const page = await fetch(`${baseUrl}/?file=${encodeURIComponent(manuscript)}`).then((r) => r.text());
    assert.match(page, /method="post" action="\/login"/);
    assert.match(page, /name="next" value="\?file=/);

    const wrong = await fetch(`${baseUrl}/login`, {
      method: "POST",
      headers: { ...formHeaders, Origin: baseUrl },
      body: form({ key: "wrong-guess", next: "" }),
      redirect: "manual",
    });
    assert.equal(wrong.status, 401);
    assert.match(await wrong.text(), /口令不对/);

    const crossSite = await fetch(`${baseUrl}/login`, {
      method: "POST",
      headers: { ...formHeaders, Origin: "http://evil.example" },
      body: form({ key: PASSPHRASE }),
      redirect: "manual",
    });
    assert.equal(crossSite.status, 403);

    const ok = await fetch(`${baseUrl}/login`, {
      method: "POST",
      headers: { ...formHeaders, Origin: baseUrl },
      body: form({ key: PASSPHRASE, next: `?file=${encodeURIComponent(manuscript)}&key=leak` }),
      redirect: "manual",
    });
    assert.equal(ok.status, 303);
    assert.equal(ok.headers.get("location"), `/?file=${encodeURIComponent(manuscript)}`);
    const cookie = ok.headers.get("set-cookie").split(";")[0];
    assert.equal((await fetch(`${baseUrl}/api/workspace`, { headers: { Cookie: cookie } })).status, 200);
  });

  test("sessions expire after 12 idle hours and can log out", async () => {
    let time = 5_000_000;
    const baseUrl = await startServer(await createWorkspace(), {
      lan: true,
      passphrase: PASSPHRASE,
      clientAddress: () => "192.168.1.20",
      now: () => time,
    });
    const workspace = (cookie) => fetch(`${baseUrl}/api/workspace`, { headers: { Cookie: cookie } });
    const idle = await lanLogin(baseUrl);
    time += 11 * 60 * 60 * 1000;
    assert.equal((await workspace(idle)).status, 200);
    time += 11 * 60 * 60 * 1000;
    assert.equal((await workspace(idle)).status, 200, "使用过就重新计时");
    time += 12 * 60 * 60 * 1000 + 1;
    assert.equal((await workspace(idle)).status, 401);

    const active = await lanLogin(baseUrl);
    const logout = await fetch(`${baseUrl}/logout`, {
      method: "POST",
      headers: { Cookie: active, Origin: baseUrl },
      redirect: "manual",
    });
    assert.equal(logout.status, 303);
    assert.match(logout.headers.get("set-cookie"), /Max-Age=0/);
    assert.equal((await workspace(active)).status, 401);
  });

  test("the default loopback server compares Origin host and port", async () => {
    const root = await createWorkspace();
    const baseUrl = await startServer(root);
    const response = await fetch(`${baseUrl}/api/review`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "http://127.0.0.1:1" },
      body: JSON.stringify({ path: manuscript, item: { line: 1, verdict: "agree" } }),
    });
    assert.equal(response.status, 403);
    assert.equal((await response.json()).error.code, "invalid_origin");
  });

  test("treats Windows-style trailing dots and spaces as the same hidden directory", async () => {
    const root = await createWorkspace();
    await mkdir(resolve(root, "长篇", "示例书", "node_modules. "), { recursive: true });
    await writeFile(resolve(root, "长篇", "示例书", "node_modules. ", "a.md"), "x", "utf8");
    await assert.rejects(
      resolveWorkspacePath(root, "长篇/示例书/node_modules. /a.md"),
      (error) => error instanceof DashboardError && error.code === "directory_hidden",
    );
  });
});

describe("Review targets and ownership", () => {
  const manuscript = "长篇/示例书/大纲/总纲.md";
  const send = (baseUrl, method, body, cookie) =>
    fetch(`${baseUrl}/api/review`, { method, headers: jsonHeaders(cookie), body: JSON.stringify(body) });

  test("only manuscript files inside libraries or projects can be annotated", async () => {
    const root = await createWorkspace();
    await writeFile(resolve(root, "AGENTS.md"), "# 指令", "utf8");
    await writeFile(resolve(root, "长篇", "示例书", "CLAUDE.md"), "# 指令", "utf8");
    await writeFile(resolve(root, "长篇", "示例书", "Gemini.md"), "# 指令", "utf8");
    await writeFile(resolve(root, "长篇", "示例书", "设定.json"), "{}", "utf8");
    await mkdir(resolve(root, "杂项"), { recursive: true });
    await writeFile(resolve(root, "杂项", "笔记.md"), "笔记", "utf8");
    await writeFile(resolve(root, "拆文库", "盘龙", "笔记.txt"), "笔记", "utf8");
    const baseUrl = await startServer(root);

    for (const path of [
      "AGENTS.md",
      "长篇/示例书/CLAUDE.md",
      "长篇/示例书/Gemini.md",
      "长篇/示例书/设定.json",
      "杂项/笔记.md",
    ]) {
      const response = await send(baseUrl, "POST", { path, item: { line: 1, verdict: "change" } });
      assert.equal(response.status, 403, path);
      assert.equal((await response.json()).error.code, "not_reviewable");
    }
    for (const path of [manuscript, "拆文库/盘龙/笔记.txt"]) {
      assert.equal((await send(baseUrl, "POST", { path, item: { line: 1, verdict: "change" } })).status, 200, path);
    }

    // 工作区根本身是项目时，根目录的指令文件也不能被批注。
    const projectRoot = await mkdtemp(resolve(tmpdir(), "oh-story-dashboard-root-review-"));
    temporaryDirectories.push(projectRoot);
    await writeFile(resolve(projectRoot, "正文.md"), "正文", "utf8");
    await writeFile(resolve(projectRoot, "设定.md"), "设定", "utf8");
    await writeFile(resolve(projectRoot, "claude.md"), "指令", "utf8");
    const rootUrl = await startServer(projectRoot);
    assert.equal((await send(rootUrl, "POST", { path: "claude.md", item: { line: 1, verdict: "change" } })).status, 403);
    assert.equal((await send(rootUrl, "POST", { path: "正文.md", item: { line: 1, verdict: "change" } })).status, 200);
  });

  test("LAN devices can change only their own items and never write the handling reply", async () => {
    const root = await createWorkspace();
    const local = await startServer(root);
    const lan = await startLanServer(root);
    const cookie = await lanLogin(lan);

    const authored = await send(local, "POST", { path: manuscript, item: { line: 1, verdict: "change", note: "作者的" } }).then((r) => r.json());
    const mine = await send(lan, "POST", { path: manuscript, item: { line: 1, verdict: "agree" } }, cookie).then((r) => r.json());
    let version = mine.version;

    for (const [method, body] of [
      ["PUT", { id: authored.item.id, changes: { status: "done" } }],
      ["DELETE", { id: authored.item.id }],
      ["PUT", { id: mine.item.id, changes: { reply: "假装处理过了" } }],
    ]) {
      const response = await send(lan, method, { path: manuscript, expectedVersion: version, ...body }, cookie);
      assert.equal(response.status, 403, `${method} ${JSON.stringify(body)}`);
      assert.equal((await response.json()).error.code, "review_not_yours");
    }

    const done = await send(lan, "PUT", { path: manuscript, expectedVersion: version, id: mine.item.id, changes: { status: "done", note: "改成已读" } }, cookie);
    assert.equal(done.status, 200);
    version = (await done.json()).version;
    const removed = await send(lan, "DELETE", { path: manuscript, expectedVersion: version, id: mine.item.id }, cookie);
    assert.equal(removed.status, 200);
    const remaining = (await removed.json()).items;
    assert.deepEqual(remaining.map((item) => [item.id, item.status]), [[authored.item.id, "open"]]);
  });

  test("refuses review writes when .story or .story/review is a symlink, even inside the workspace", async (context) => {
    const root = await createWorkspace();
    await mkdir(resolve(root, "别处"), { recursive: true });
    try {
      await symlink(resolve(root, "别处"), resolve(root, ".story"), "dir");
    } catch (error) {
      if (error?.code === "EPERM") {
        context.skip("当前平台不允许创建测试符号链接");
        return;
      }
      throw error;
    }
    const baseUrl = await startServer(root);
    const response = await send(baseUrl, "POST", { path: manuscript, item: { line: 1, verdict: "agree" } });
    assert.equal(response.status, 403);
    assert.deepEqual(await readdir(resolve(root, "别处")), []);
  });
});

describe("Frontend app.js helpers", () => {
  async function loadAppHarness(fetchImpl) {
    const appSource = await readFile(
      new URL("../skills/story/assets/app.js", import.meta.url),
      "utf8",
    );
    const makeElement = (extra = {}) => {
      const classes = new Set();
      const attrs = new Map();
      return {
        hidden: false,
        disabled: false,
        value: "",
        textContent: "",
        innerHTML: "",
        title: "",
        dataset: {},
        style: {},
        children: [],
        selectionStart: 0,
        setSelectionRange(start, end) {
          this.selectionStart = start;
          this.selectionEnd = end;
        },
        scrollTop: 0,
        clientWidth: 400,
        classList: {
          add: (...names) => names.forEach((name) => classes.add(name)),
          remove: (...names) => names.forEach((name) => classes.delete(name)),
          toggle: (name, force) => (force ? classes.add(name) : classes.delete(name)),
          contains: (name) => classes.has(name),
        },
        setAttribute: (k, v) => attrs.set(k, String(v)),
        removeAttribute: (k) => attrs.delete(k),
        getAttribute: (k) => attrs.get(k) ?? null,
        addEventListener: () => {},
        append: () => {},
        appendChild: () => {},
        replaceChildren: () => {},
        querySelector: () => makeElement(),
        querySelectorAll: () => [],
        focus: () => {},
        select: () => {},
        remove: () => {},
        showModal: () => {},
        getBoundingClientRect: () => ({ height: 20 }),
        ...extra,
      };
    };

    const bySelector = new Map();
    const getEl = (selector) => {
      if (!bySelector.has(selector)) bySelector.set(selector, makeElement());
      return bySelector.get(selector);
    };
    const body = makeElement();
    const documentElement = makeElement();
    const document = {
      body,
      documentElement,
      fonts: { ready: Promise.resolve() },
      querySelector: (selector) => getEl(selector),
      querySelectorAll: () => [],
      createElement: () => makeElement(),
      createDocumentFragment: () => makeElement(),
      addEventListener: () => {},
    };
    const windowObj = {
      location: { href: "http://127.0.0.1:43110/", search: "" },
      history: { replaceState: () => {} },
      matchMedia: () => ({ matches: false, addEventListener: () => {} }),
      addEventListener: () => {},
      requestAnimationFrame: () => 1,
      setTimeout: () => 1,
      clearTimeout: () => {},
      confirm: () => true,
      getComputedStyle: () => ({
        fontFamily: "sans-serif",
        fontSize: "16px",
        fontWeight: "400",
        fontStyle: "normal",
        lineHeight: "24px",
        letterSpacing: "normal",
        wordSpacing: "normal",
        textTransform: "none",
        textIndent: "0px",
        wordBreak: "normal",
        tabSize: "4",
        paddingLeft: "0px",
        paddingRight: "0px",
        paddingTop: "0px",
        paddingBottom: "0px",
      }),
    };
    const storage = new Map();
    const context = vm.createContext({
      window: windowObj,
      document,
      localStorage: {
        getItem: (k) => storage.get(k) ?? null,
        setItem: (k, v) => storage.set(k, String(v)),
      },
      ResizeObserver: class {
        observe() {}
      },
      fetch: fetchImpl,
      URL,
      URLSearchParams,
      TextEncoder,
      Intl,
      Promise,
      Set,
      Map,
      console,
    });
    vm.runInContext(
      `${appSource}\nglobalThis.__test = { state, elements, inlineMarkdown, openFile, deleteFile };`,
      context,
    );
    return { ...context.__test, getEl, document };
  }

  test("inlineMarkdown preserves wildcards and underscores inside inline code spans", async () => {
    const { inlineMarkdown } = await loadAppHarness(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ workspace: { name: "w", path: "/w" }, libraries: [], projects: [], scanErrors: [], limits: {} }),
    }));

    assert.equal(
      inlineMarkdown("`大纲/细纲_第N章*.md` 和 `正文/*.md`"),
      "<code>大纲/细纲_第N章*.md</code> 和 <code>正文/*.md</code>",
    );
    assert.equal(inlineMarkdown("`__pycache__`"), "<code>__pycache__</code>");
    assert.equal(
      inlineMarkdown("**加粗** 与 *斜体* 与 `$1` 与 `__init__`"),
      "<strong>加粗</strong> 与 <em>斜体</em> 与 <code>$1</code> 与 <code>__init__</code>",
    );
  });

  test("openFile updates encodingLabel for LF, CRLF, and CR files", async () => {
    const files = {
      "a-crlf.md": { path: "a-crlf.md", name: "a-crlf.md", content: "第一行\r\n第二行\r\n", version: "a".repeat(64), mtimeMs: 1, size: 10 },
      "b-cr.md": { path: "b-cr.md", name: "b-cr.md", content: "第一行\r第二行\r", version: "b".repeat(64), mtimeMs: 1, size: 10 },
      "c-lf.md": { path: "c-lf.md", name: "c-lf.md", content: "第一行\n第二行\n", version: "c".repeat(64), mtimeMs: 1, size: 10 },
    };
    const { elements, openFile } = await loadAppHarness(async (url) => {
      if (url.startsWith("/api/workspace")) {
        return { ok: true, status: 200, json: async () => ({ workspace: { name: "w", path: "/w" }, libraries: [], projects: [], scanErrors: [], limits: {} }) };
      }
      const requested = new URL(url, "http://127.0.0.1").searchParams.get("path");
      return { ok: true, status: 200, json: async () => ({ ...files[requested] }) };
    });

    await openFile("a-crlf.md", { force: true });
    assert.equal(elements.encodingLabel.textContent, "UTF-8 · CRLF");

    await openFile("b-cr.md", { force: true });
    assert.equal(elements.encodingLabel.textContent, "UTF-8 · CR");

    await openFile("c-lf.md", { force: true });
    assert.equal(elements.encodingLabel.textContent, "UTF-8 · LF");
  });

  test("openFile is blocked during in-flight delete and deleteFile guards activeFile cleanup", async () => {
    let releaseDelete;
    const deleteGate = new Promise((accept) => {
      releaseDelete = accept;
    });
    const fileA = { path: "a.md", name: "a.md", content: "A", version: "a".repeat(64), mtimeMs: 1, size: 1 };
    const fileB = { path: "b.md", name: "b.md", content: "B", version: "b".repeat(64), mtimeMs: 1, size: 1 };
    let fetchedB = 0;

    const { state, elements, openFile, deleteFile } = await loadAppHarness(async (url, options = {}) => {
      if (url.startsWith("/api/workspace")) {
        return { ok: true, status: 200, json: async () => ({ workspace: { name: "w", path: "/w" }, libraries: [], projects: [], scanErrors: [], limits: {} }) };
      }
      if (options.method === "DELETE") {
        await deleteGate;
        return { ok: true, status: 200, json: async () => ({ ok: true, path: "a.md" }) };
      }
      const requested = new URL(url, "http://127.0.0.1").searchParams.get("path");
      if (requested === "b.md") fetchedB += 1;
      return { ok: true, status: 200, json: async () => ({ ...(requested === "a.md" ? fileA : fileB) }) };
    });

    await openFile("a.md", { force: true });
    const deletePromise = deleteFile();
    assert.equal(state.deleting, true);

    // Clicking another file while delete is in flight must be ignored
    await openFile("b.md", { force: true });
    assert.equal(fetchedB, 0);
    assert.equal(state.activeFile.path, "a.md");

    // Even if activeFile changed via another path before DELETE resolved, cleanup must not wipe it
    state.activeFile = fileB;
    elements.editorInput.value = "B";
    elements.editorWorkspace.hidden = false;
    releaseDelete();
    await deletePromise;
    assert.equal(state.deleting, false);
    assert.equal(state.activeFile, fileB);
    assert.equal(elements.editorInput.value, "B");
    assert.equal(elements.editorWorkspace.hidden, false);
  });
});

describe("Story overview", () => {
  const book = "长篇/雾港来信";
  const overviewUrl = (baseUrl, project = book) => `${baseUrl}/api/overview?project=${encodeURIComponent(project)}`;

  async function writeText(root, path, content) {
    await mkdir(resolve(root, path, ".."), { recursive: true });
    await writeFile(resolve(root, path), content, "utf8");
  }

  async function createOverviewWorkspace() {
    const root = await mkdtemp(resolve(tmpdir(), "oh-story-dashboard-overview-"));
    temporaryDirectories.push(root);
    const at = (path) => `${book}/${path}`;
    await writeText(root, at("设定/角色/林舟.md"), [
      "姓名：林舟（暂定）",
      "性别：男",
      "角色定位：主角。港口夜班巡查员",
      "身份标签：替人背锅的老实人",
      "说话风格（作者已定）：客气，话少",
      "",
      "## 来历",
      "- 第一份力量：落水后醒来能听见旧物说话",
    ].join("\n"));
    await writeText(root, at("设定/角色/沈月·白.md"), [
      "---",
      "name: 沈月·白",
      "---",
      "",
      "# 沈月·白",
      "",
      "## 基本信息",
      "- **身份**：报馆记者",
      "- 角色功能：盟友，主角的「眼睛」",
      "",
      "## 后续",
      "- 退场：未定",
    ].join("\n"));
    await writeText(root, at("设定/角色/_旧稿/赵三.md"), "姓名：赵三\n角色定位：主角\n");
    await writeText(root, at("设定/角色/_草稿.md"), "姓名：草稿人\n");
    await writeText(root, at("设定/角色/.藏起来.md"), "姓名：藏起来的人\n");
    await writeText(root, at("设定/关系.md"), [
      "# 角色关系图",
      "",
      "## 关系总览",
      "| 角色 A | 角色 B | 关系类型 | 当前状态 | 变化节点 |",
      "|---|---|---|---|---|",
      "| 林舟 | 沈月 | 盟友 | 互相试探 | 第3章：交换线索 |",
      "| 林舟 | 老周 | 师徒 | 老周失踪 | 第1章 |",
      "| {名} | {名} | {关系} | {现状} | 第{N}章 |",
      "",
      "## 核心冲突关系",
      "- **林舟 ↔ 沈月**：一个要真相，一个要独家，顺带牵出老周。",
    ].join("\n"));
    await writeText(root, at("大纲/大纲.md"), [
      "# 大纲",
      "## 分卷表",
      "| 卷 | 卷名 | 字数区间 | 核心事件与兑现 | 起始状态 → 结束状态 |",
      "|---|---|---|---|---|",
      "| 1 | 雾港 | 20-25万字 | 第 1-30 章。查清落水案 | 巡查员 → 探长 |",
      "| 2 | （暂定，未起名） | 30万字 | 第 31-60 章前后（暂定） | 未定 |",
    ].join("\n"));
    await writeText(root, at("大纲/卷纲_第1卷.md"), [
      "# 雾港 卷纲",
      "",
      "## 核心信息",
      "- 章节范围：第1-30章 ｜ 字数目标：22万字",
      "",
      "## 本卷剧情",
      "",
      "### 第一段剧情：落水 <!-- L1-01 -->",
      "- 章节范围：第1-5章",
      "",
      "### 第二段剧情：旧物开口 <!-- L1-02 -->",
      "- 章节范围：第6-12章",
      "",
      "### 第三段剧情：报馆的火 <!-- L1-03 -->",
      "- 章节范围：第13-30章",
      "",
      "## 情绪弧线",
      "| 章节 | 情绪 | 触发事件 |",
      "|---|---|---|",
      "| 第5章 | 爽 | 当众翻案 |",
      "| 第20章 | 虐 | 报馆起火 |",
      "",
      "## 本卷伏笔",
      "| 编号 | 伏笔 | 埋在第几章 | 预计第几章收 |",
      "|---|---|---|---|",
      "| F001 | 老周留下的怀表 | 第2章 | 第5章（当众翻案时用上） |",
      "| F002 | 报馆的匿名来信 | 第3章 | 后续卷待定 |",
      "| F003 | 港务局的旧账 | 第20章 | 第28章 |",
      "| F004 | 沈月的真名 | 第1章 | 第2卷起（暂定） |",
    ].join("\n"));
    for (let chapter = 1; chapter <= 8; chapter += 1) {
      await writeText(root, at(`正文/第${String(chapter).padStart(3, "0")}章_标题.md`), "正文");
    }
    await writeText(root, "短篇/一封信/正文.md", "正文");
    await writeText(root, "短篇/一封信/设定.md", "设定");
    return root;
  }

  test("builds characters, relations, progress and threads from the outline files", async () => {
    const root = await createOverviewWorkspace();
    const baseUrl = await startServer(root);
    const response = await fetch(overviewUrl(baseUrl));
    assert.equal(response.status, 200);
    const overview = await response.json();
    assert.equal(overview.project, book);
    assert.equal(overview.title, "雾港来信");
    assert.equal(overview.truncated, false);

    const names = overview.characters.map((character) => character.name);
    assert.deepEqual(names.sort(), ["林舟", "沈月·白", "老周"].sort());
    const lead = overview.characters.find((character) => character.lead);
    assert.equal(lead.name, "林舟");
    assert.equal(lead.path, `${book}/设定/角色/林舟.md`);
    assert.equal(lead.identity, "替人背锅的老实人");
    assert.ok(lead.fields.some((field) => field.label === "说话风格" && field.note === "作者已定"));
    assert.ok(!lead.fields.some((field) => field.label === "第一份力量"), "free sections are not card fields");
    const ally = overview.characters.find((character) => character.name === "沈月·白");
    assert.equal(ally.identity, "报馆记者");
    assert.equal(ally.role, "盟友，主角的「眼睛」");
    assert.equal(ally.lead, false);
    const mentor = overview.characters.find((character) => character.name === "老周");
    assert.equal(mentor.hasCard, false);
    assert.equal(mentor.path, null);

    assert.equal(overview.relations.length, 2);
    const allyRelation = overview.relations.find((relation) => [relation.from, relation.to].includes(ally.id));
    assert.equal(allyRelation.type, "盟友");
    assert.equal(allyRelation.core, true);
    assert.deepEqual(allyRelation.rows[0], {
      type: "盟友", state: "互相试探", change: "第3章：交换线索", path: `${book}/设定/关系.md`, line: 6,
    });
    assert.equal(overview.relations.find((relation) => relation !== allyRelation).core, false);
    assert.deepEqual(overview.conflicts[0].characters.sort(), [lead.id, ally.id].sort());

    const { progress } = overview;
    assert.equal(progress.currentChapter, 8);
    assert.equal(progress.chapterSource, "chapters");
    assert.equal(progress.currentVolume, 1);
    assert.deepEqual(progress.volumes.map((volume) => [volume.number, volume.name, volume.range, volume.stage]), [
      [1, "雾港", { start: 1, end: 30 }, "current"],
      [2, "（暂定，未起名）", { start: 31, end: 60 }, "upcoming"],
    ]);
    assert.equal(progress.volumes[0].file, `${book}/大纲/卷纲_第1卷.md`);
    assert.deepEqual(progress.segments.map((segment) => [segment.name, segment.code, segment.stage, segment.line]), [
      ["落水", "L1-01", "done", 8],
      ["旧物开口", "L1-02", "current", 11],
      ["报馆的火", "L1-03", "upcoming", 14],
    ]);
    assert.deepEqual(progress.segments[0].beats.map((beat) => [beat.chapter, beat.mood]), [[5, "爽"]]);

    const threads = Object.fromEntries(overview.threads.map((thread) => [thread.id, thread]));
    assert.equal(threads.F001.category, "overdue");
    assert.equal(threads.F001.plannedChapter, 5);
    assert.equal(threads.F001.plannedText, "第5章（当众翻案时用上）");
    assert.equal(threads.F002.category, "unscheduled");
    assert.equal(threads.F003.category, "unplanted");
    assert.equal(threads.F004.category, "unscheduled");
    assert.equal(threads.F004.plannedText, "第2卷起（暂定）");
    assert.equal(overview.threads[0].id, "F001", "overdue threads come first");
    assert.deepEqual([threads.F001.path, threads.F001.line], [`${book}/大纲/卷纲_第1卷.md`, 26]);
  });

  test("prefers the writing record for the current chapter, thread status and character state", async () => {
    const root = await createOverviewWorkspace();
    await writeText(root, `${book}/追踪/_tracking-state.json`, JSON.stringify({
      schema_version: 1,
      book_title: "雾港来信（正式名）",
      last_committed_chapter: 6,
      characters: { 林舟: { identity: "巡查员", location: "报馆后巷", goal: "找到老周", state: "受了轻伤" } },
      foreshadow: {
        F001: { id: "F001", summary: "怀表", planted_chapter: 2, planned_resolution_chapter: 5, status: "已回收", importance: "高", updated_chapter: 5 },
        F005: { id: "F005", summary: "码头的哨声", planted_chapter: 4, planned_resolution_chapter: 7, status: "已埋", importance: "中", updated_chapter: 4 },
        F006: { id: "F006", summary: "被放弃的支线", planted_chapter: 1, planned_resolution_chapter: null, status: "放弃", importance: "低", updated_chapter: 3 },
        F007: { id: "F007", summary: "本该在第6章收的灯塔", planted_chapter: 2, planned_resolution_chapter: 6, status: "已埋", updated_chapter: 5 },
        F008: { summary: "记录里漏写编号的一条", planted_chapter: 3, planned_resolution_chapter: 9, status: "已埋", updated_chapter: 3 },
      },
    }));
    const baseUrl = await startServer(root);
    const overview = await (await fetch(overviewUrl(baseUrl))).json();
    assert.equal(overview.title, "雾港来信（正式名）");
    assert.equal(overview.progress.currentChapter, 6);
    assert.equal(overview.progress.chapterSource, "tracking");
    const threads = Object.fromEntries(overview.threads.map((thread) => [thread.id, thread]));
    assert.equal(threads.F001.category, "closed");
    assert.equal(threads.F001.importance, "高");
    // 写作记录里也有的伏笔，跳转仍指向卷纲里的那一行，其他设备也能打开。
    assert.deepEqual([threads.F001.path, threads.F001.line], [`${book}/大纲/卷纲_第1卷.md`, 26]);
    assert.equal(threads.F001.plannedText, "第5章");
    assert.equal(threads.F001.plannedNote, "第5章（当众翻案时用上）");
    assert.equal(threads.F005.category, "open");
    assert.equal(threads.F005.path, `${book}/追踪/_tracking-state.json`);
    assert.equal(threads.F006.category, "closed");
    assert.equal(threads.F003.category, "unplanted");
    // 写作记录说第6章已经写完，预计第6章收而没收就是该收没收。
    assert.equal(threads.F007.category, "overdue");
    assert.equal(threads.F008.summary, "记录里漏写编号的一条", "a tracking row without id falls back to its key");
    assert.equal(threads.F008.category, "open");
    const lead = overview.characters.find((character) => character.lead);
    assert.deepEqual(lead.snapshot, { identity: "巡查员", location: "报馆后巷", goal: "找到老周", state: "受了轻伤" });
  });

  test("tolerates missing and malformed files with a partial, empty result", async () => {
    const root = await mkdtemp(resolve(tmpdir(), "oh-story-dashboard-overview-empty-"));
    temporaryDirectories.push(root);
    await writeText(root, "新书/大纲/大纲.md", "# 大纲\n\n| 卷 | 卷名 |\n|---|\n| 乱写 |\n");
    await writeText(root, "新书/追踪/_tracking-state.json", "{ 不是 JSON");
    await writeText(root, "新书/设定/关系.md", "| 角色 A | 角色 B |\n|---|---|\n| 只有一列 |\n");
    const baseUrl = await startServer(root);
    const response = await fetch(overviewUrl(baseUrl, "新书"));
    assert.equal(response.status, 200);
    const overview = await response.json();
    assert.deepEqual(
      [overview.characters, overview.relations, overview.threads, overview.progress.volumes, overview.progress.segments],
      [[], [], [], [], []],
    );
    assert.equal(overview.progress.currentChapter, 0);
    assert.equal(overview.progress.chapterSource, "none");
    assert.equal(overview.sources.tracking, undefined);
  });

  test("refuses non-projects, short projects, escapes and symlinked cards", async () => {
    const root = await createOverviewWorkspace();
    if (process.platform !== "win32") {
      const outside = await mkdtemp(resolve(tmpdir(), "oh-story-dashboard-overview-outside-"));
      temporaryDirectories.push(outside);
      await writeFile(resolve(outside, "外人.md"), "姓名：外人\n角色定位：主角\n", "utf8");
      await symlink(resolve(outside, "外人.md"), resolve(root, book, "设定", "角色", "外链.md"));
    }
    const baseUrl = await startServer(root);
    const cases = [
      ["长篇", 404, "project_not_found"],
      ["短篇/一封信", 400, "not_long_project"],
      ["../", 403, "path_outside_workspace"],
      ["", 400, "invalid_path"],
      [`${book}/.story`, 404, "directory_not_found"],
    ];
    for (const [project, status, code] of cases) {
      const response = await fetch(overviewUrl(baseUrl, project));
      assert.equal(response.status, status, project);
      assert.equal((await response.json()).error.code, code, project);
    }
    const overview = await (await fetch(overviewUrl(baseUrl))).json();
    assert.ok(!overview.characters.some((character) => character.name === "外人"));
    assert.equal(overview.characters.find((character) => character.lead).name, "林舟");
  });

  test("LAN devices can read the overview but not hidden projects", async () => {
    const root = await createOverviewWorkspace();
    await writeText(root, ".私密/暗稿/正文/第001章.md", "正文");
    await writeText(root, `${book}/追踪/_tracking-state.json`, JSON.stringify({ last_committed_chapter: 3, foreshadow: {} }));
    const baseUrl = await startLanServer(root);
    assert.equal((await fetch(overviewUrl(baseUrl))).status, 401);
    const cookie = await lanLogin(baseUrl);
    const response = await fetch(overviewUrl(baseUrl), { headers: { Cookie: cookie } });
    assert.equal(response.status, 200);
    const overview = await response.json();
    assert.equal(overview.progress.currentChapter, 3);
    assert.equal(overview.characters.length, 3);
    const hidden = await fetch(overviewUrl(baseUrl, ".私密/暗稿"), { headers: { Cookie: cookie } });
    assert.equal(hidden.status, 403);
    // 总览只给整理结果；写作记录 JSON 原文仍然不对其他设备开放。
    const raw = await fetch(`${baseUrl}/api/file?path=${encodeURIComponent(`${book}/追踪/_tracking-state.json`)}`, {
      headers: { Cookie: cookie },
    });
    assert.equal(raw.status, 415);
  });
});

describe("Story overview parsing rules", () => {
  test("Chinese numerals must be well-formed", () => {
    for (const [text, value] of [
      ["12", 12], ["十", 10], ["十二", 12], ["二十", 20], ["一百零五", 105], ["两千", 2000], ["零", 0],
      ["九九", null], ["百百", null], ["十十", null], ["二二十", null], ["abc", null], ["", null],
    ]) {
      assert.equal(parseNumber(text), value, text);
    }
  });

  test("resolution text ignores planting marks and chapter numbers inside a volume", () => {
    assert.equal(resolutionChapter("第72章（举报人问的是那一管）"), 72);
    assert.equal(resolutionChapter("第23章埋，第26章以长文认错回收"), 26);
    assert.equal(resolutionChapter("第三卷第10章"), null);
    assert.equal(resolutionChapter("第 2 卷 第10章收"), null);
    assert.equal(resolutionChapter("第2卷起（暂定）"), null);
    assert.equal(resolutionChapter("第十二章"), 12);
  });

  test("status words are matched by pattern, and the committed chapter itself counts as overdue", () => {
    const base = { planted: 1, plannedChapter: 5, tracked: true, notPlanted: false };
    for (const status of ["已回收", "回收", "已收", "已兑现", "已回收（第5章）", "放弃", "已放弃", "已过期", "过期作废"]) {
      assert.equal(threadCategory({ ...base, status }, 8), "closed", status);
    }
    for (const status of ["已埋", "未回收", "待回收", "没回收", ""]) {
      assert.equal(threadCategory({ ...base, status }, 8), "overdue", status);
    }
    assert.equal(threadCategory({ ...base, status: "已埋" }, 5), "open");
    assert.equal(threadCategory({ ...base, status: "已埋" }, 5, { committed: true }), "overdue");
  });

  test("per-volume thread numbers that restart at F001 stay separate", async () => {
    const root = await mkdtemp(resolve(tmpdir(), "oh-story-dashboard-overview-volumes-"));
    temporaryDirectories.push(root);
    const table = (rows) => ["## 本卷伏笔", "| 编号 | 伏笔 | 埋在第几章 | 预计第几章收 |", "|---|---|---|---|", ...rows].join("\n");
    await mkdir(resolve(root, "书", "大纲"), { recursive: true });
    await writeFile(resolve(root, "书", "大纲", "卷纲_第1卷.md"), `# 一卷\n\n${table(["| F001 | 第一卷的钥匙 | 第1章 | 第5章 |"])}\n`, "utf8");
    await writeFile(resolve(root, "书", "大纲", "卷纲_第2卷.md"), `# 二卷\n\n${table(["| F001 | 第二卷的信 | 第40章 | 第50章 |"])}\n`, "utf8");
    const baseUrl = await startServer(root);
    const overview = await (await fetch(`${baseUrl}/api/overview?project=${encodeURIComponent("书")}`)).json();
    assert.deepEqual(overview.threads.map((thread) => thread.summary).sort(), ["第一卷的钥匙", "第二卷的信"]);
    assert.deepEqual(overview.threads.map((thread) => thread.path).sort(), ["书/大纲/卷纲_第1卷.md", "书/大纲/卷纲_第2卷.md"]);
  });

  test("a planned thread that only shares its number with a recorded one is listed separately", async () => {
    const root = await mkdtemp(resolve(tmpdir(), "oh-story-dashboard-overview-clash-"));
    temporaryDirectories.push(root);
    await mkdir(resolve(root, "书", "大纲"), { recursive: true });
    await mkdir(resolve(root, "书", "追踪"), { recursive: true });
    await writeFile(
      resolve(root, "书", "大纲", "卷纲_第1卷.md"),
      [
        "# 一卷", "", "## 本卷伏笔", "| 编号 | 伏笔 | 埋在第几章 | 预计第几章收 |", "|---|---|---|---|",
        "| F001 | 塔底那把生锈的铁锁 | 第2章 | 第9章 |",
        "| F002 | 镇长暗中资助走私船队 | 第30章 | 第40章 |",
        "| F003 | 钟楼的守夜人换过人 | 约第31-35章 | 待定 |",
        "| F004 | 玉佩来历 | 第3章 | 第9章 |",
        "| F005 | 船票 | 第20章 | 第30章 |",
        "| F006 | 镇长资助走私船队 | 第4章 | 第20章 |",
      ].join("\n"),
      "utf8",
    );
    const row = (id, summary, planted) => ({ id, summary, planted_chapter: planted, planned_resolution_chapter: null, status: "已埋", importance: "中", updated_chapter: planted });
    await writeFile(
      resolve(root, "书", "追踪", "_tracking-state.json"),
      JSON.stringify({
        last_committed_chapter: 5,
        foreshadow: {
          F001: row("F001", "塔底的生锈铁锁被人撬过", 3), // 推迟一章才埋，还是同一条
          F002: row("F002", "罗兰口袋里的半截船票", 4),
          F003: row("F003", "厨娘左手缺一根手指", 5),
          F004: row("F004", "母亲留下的玉佩遇血发热", 5), // 只差两章，有共同字眼就算同一条
          F005: row("F005", "船票", 5), // 内容很短也能对上
          F006: row("F006", "罗兰口袋里的半截船票", 5), // 只差一章，但毫不相干
        },
      }),
      "utf8",
    );
    const baseUrl = await startServer(root);
    const overview = await (await fetch(`${baseUrl}/api/overview?project=${encodeURIComponent("书")}`)).json();
    const listed = overview.threads.map((thread) => `${thread.id} ${thread.summary} ${thread.category}`).sort();
    assert.deepEqual(listed, [
      "F001 塔底的生锈铁锁被人撬过 open",
      "F002 罗兰口袋里的半截船票 unscheduled",
      "F002 镇长暗中资助走私船队 unplanted",
      "F003 厨娘左手缺一根手指 unscheduled",
      "F003 钟楼的守夜人换过人 unplanted",
      "F004 母亲留下的玉佩遇血发热 open",
      "F006 罗兰口袋里的半截船票 unscheduled",
      "F006 镇长资助走私船队 open",
      "F005 船票 open",
    ].sort());
    assert.equal(overview.threads.find((thread) => thread.summary.startsWith("罗兰")).plannedText, "");
  });

  test("oversized relation and thread tables are capped and flagged as truncated", async () => {
    const root = await mkdtemp(resolve(tmpdir(), "oh-story-dashboard-overview-huge-"));
    temporaryDirectories.push(root);
    await mkdir(resolve(root, "书", "设定"), { recursive: true });
    await mkdir(resolve(root, "书", "大纲"), { recursive: true });
    const relationTable = (start) => [
      "| 角色 A | 角色 B | 关系类型 | 当前状态 | 变化节点 |",
      "|---|---|---|---|---|",
      ...Array.from({ length: 300 }, (_, index) => `| 人物${start + index} | 人物${start + index + 1000} | 同乡 | 认识 | 第1章 |`),
    ].join("\n");
    const conflicts = Array.from({ length: 150 }, (_, index) => `- 人物${index} ↔ 人物${index + 1000}：冲突${index}`).join("\n");
    await writeFile(
      resolve(root, "书", "设定", "关系.md"),
      `# 关系\n\n${relationTable(0)}\n\n${relationTable(300)}\n\n## 核心冲突关系\n${conflicts}\n`,
      "utf8",
    );
    const threadTable = (start) => [
      "## 本卷伏笔",
      "| 编号 | 伏笔 | 埋在第几章 | 预计第几章收 |",
      "|---|---|---|---|",
      ...Array.from({ length: 350 }, (_, index) => `| F${start + index} | 伏笔${start + index} | 第1章 | 第9章 |`),
    ].join("\n");
    await writeFile(resolve(root, "书", "大纲", "卷纲_第1卷.md"), `# 一卷\n\n${threadTable(1)}\n\n${threadTable(351)}\n`, "utf8");
    const baseUrl = await startServer(root);
    const started = Date.now();
    const overview = await (await fetch(`${baseUrl}/api/overview?project=${encodeURIComponent("书")}`)).json();
    assert.ok(Date.now() - started < 5000, "a capped overview stays fast");
    assert.equal(overview.truncated, true);
    assert.ok(overview.relations.length <= 400, `relations ${overview.relations.length}`);
    assert.ok(overview.characters.length <= 300, `characters ${overview.characters.length}`);
    assert.ok(overview.conflicts.length <= 100, `conflicts ${overview.conflicts.length}`);
    assert.equal(overview.threads.length, 500);
  });
});
