import { readFile, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { expect, test } from "@playwright/test";
import { createDashboardServer } from "../../skills/story/scripts/dashboard-server.mjs";

const file = "拆文库/盘龙/dashboard-review.md";
const original = "# 批注测试\n\n第一段原文。\n\n第二段原文。\n";
const documentUrl = (mode = "preview") => `/?${new URLSearchParams({ file, mode })}`;
const reviewPath = () => resolve(workspacePath, ".story", "review", `${file}.json`);

let workspacePath;

test.beforeEach(async ({ request }) => {
  const { workspace } = await (await request.get("/api/workspace")).json();
  workspacePath = workspace.path;
  await writeFile(resolve(workspacePath, file), original);
});

test.afterEach(async () => {
  await rm(resolve(workspacePath, file), { force: true });
  await rm(resolve(workspacePath, ".story", "review"), { recursive: true, force: true });
});

async function annotate(page, line, verdict, note) {
  await page.locator(`#previewPane p[data-line='${line}']`).click();
  const composer = page.locator(".review-composer");
  await expect(composer).toBeVisible();
  await composer.getByRole("button", { name: verdict, exact: true }).click();
  if (note) await composer.locator("textarea").fill(note);
  await composer.getByRole("button", { name: "保存批注" }).click();
  await expect(composer).toBeHidden();
}

test("@mobile 预览里给段落标「要改」，批注单独存放，原文改动后仍能找回位置", async ({ page }) => {
  await page.goto(documentUrl());
  await expect(page.locator("#previewPane")).toContainText("第一段原文");

  await annotate(page, 3, "要改", "开头再紧一点");
  const paragraph = page.locator("#previewPane p[data-line='3']");
  await expect(paragraph.locator(".review-badge")).toHaveText("要改");
  await expect(page.locator("#reviewCount")).toHaveText("1");
  const stored = JSON.parse(await readFile(reviewPath(), "utf8"));
  expect(stored.items).toMatchObject([
    { line: 3, quote: "第一段原文。", verdict: "change", note: "开头再紧一点", status: "open", from: "local" },
  ]);
  expect(await readFile(resolve(workspacePath, file), "utf8")).toBe(original);

  // 原文前面插了一段，批注应跟着引用的那段走，而不是停在旧行号上。
  await writeFile(resolve(workspacePath, file), "# 批注测试\n\n新加的一段。\n\n第一段原文。\n\n第二段原文。\n");
  await page.reload();
  await expect(page.locator("#previewPane p[data-line='5'] .review-badge")).toHaveText("要改");
  await expect(page.locator("#previewPane p[data-line='3'] .review-badge")).toHaveCount(0);

  await page.locator("#reviewButton").click();
  const panel = page.locator("#reviewPanel");
  await expect(panel).toBeVisible();
  const item = panel.locator(".review-item");
  await expect(item).toContainText("开头再紧一点");
  await expect(item).toContainText("待处理");
  await item.getByRole("button", { name: "标为已处理" }).click();
  await expect(item).toContainText("已处理");
  await expect(page.locator("#reviewCount")).toBeHidden();

  page.once("dialog", (dialog) => dialog.accept());
  await item.getByRole("button", { name: "删除" }).click();
  await expect(panel.locator(".review-item")).toHaveCount(0);
  await expect(readFile(reviewPath(), "utf8")).rejects.toThrow();
});

test("@mobile 局域网设备先输口令，进来后只能阅读和批注，碰不到电脑上的批注", async ({ browser, request }) => {
  const passphrase = "e2e-lan-pass";
  const authored = await request.post("/api/review", {
    data: { path: file, item: { line: 3, quote: "第一段原文。", verdict: "change", note: "作者留的" } },
  });
  expect(authored.ok()).toBe(true);
  const server = createDashboardServer({
    root: workspacePath,
    lan: true,
    passphrase,
    clientAddress: () => "192.168.1.20",
  });
  await new Promise((accept) => server.listen(0, "127.0.0.1", accept));
  const baseURL = `http://127.0.0.1:${server.address().port}`;
  const { viewport, userAgent, deviceScaleFactor, isMobile, hasTouch } = test.info().project.use;
  const context = await browser.newContext({ viewport, userAgent, deviceScaleFactor, isMobile, hasTouch, baseURL });
  const page = await context.newPage();
  try {
    await page.goto(documentUrl("edit"));
    await expect(page.locator(".login-card")).toBeVisible();
    await page.getByLabel("访问口令").fill("wrong-pass");
    await page.getByRole("button", { name: "进入" }).click();
    await expect(page.locator(".login-error")).toContainText("口令不对");
    await page.getByLabel("访问口令").fill(passphrase);
    await page.getByRole("button", { name: "进入" }).click();
    await expect(page.locator("#connectionStatus")).toContainText("局域网 · 只读");
    // 表单提交后回到原来要看的文稿，地址里不留口令。
    expect(new URL(page.url()).searchParams.get("file")).toBe(file);
    expect(new URL(page.url()).searchParams.has("key")).toBe(false);
    await expect(page.locator("#logoutButton")).toBeVisible();

    await page.goto(documentUrl("edit"));
    await expect(page.locator("#previewPane")).toBeVisible();
    await expect(page.locator("#editorInput")).toBeHidden();
    for (const selector of ["#saveButton", "#deleteButton", ".mode-switch"]) {
      await expect(page.locator(selector)).toBeHidden();
    }

    await annotate(page, 5, "同意");
    await expect(page.locator("#previewPane p[data-line='5'] .review-badge")).toHaveText("同意");
    const stored = JSON.parse(await readFile(reviewPath(), "utf8"));
    expect(stored.items).toMatchObject([
      { line: 3, from: "local" },
      { line: 5, verdict: "agree", from: "lan" },
    ]);

    await page.locator("#reviewButton").click();
    const items = page.locator("#reviewPanel .review-item");
    await expect(items).toHaveCount(2);
    const authoredRow = items.filter({ hasText: "作者留的" });
    await expect(authoredRow.getByRole("button", { name: "删除" })).toHaveCount(0);
    await expect(authoredRow.getByRole("button", { name: "标为已处理" })).toHaveCount(0);
    await expect(items.nth(1).getByRole("button", { name: "删除" })).toBeVisible();
    await page.locator("#reviewCloseButton").click();

    await page.locator("#logoutButton").click();
    await expect(page.locator(".login-card")).toBeVisible();
  } finally {
    await context.close();
    server.closeAllConnections();
    await new Promise((accept) => server.close(accept));
  }
});
