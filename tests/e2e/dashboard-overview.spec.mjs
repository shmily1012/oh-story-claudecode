import { expect, test } from "@playwright/test";

const project = "长篇/让你管账号，你高燃混剪炸全网";

test("@mobile 故事总览：从目录打开，切换标签，点人物看关系，点伏笔跳到原文再后退回来", async ({ page }) => {
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));

  await page.goto("/?view=projects");
  await page.locator(`.overview-row[data-project='${project}']`).click();
  const panel = page.locator("#overviewPanel");
  await expect(panel).toBeVisible();
  await expect(page.locator("#overviewTitle")).toHaveText("让你管账号，你高燃混剪炸全网");
  await expect(page).toHaveURL(/overview=/);
  await expect(page.locator(`.overview-row[data-project='${project}']`)).toHaveAttribute("aria-current", "page");

  const peopleTab = page.getByRole("tab", { name: /人物/ });
  await expect(peopleTab).toHaveAttribute("aria-selected", "true");
  await expect(panel.locator(".ov-node.is-lead")).toContainText("江晨");
  await expect(panel.locator(".ov-detail h3")).toHaveText("江晨");

  const villain = panel.locator(".ov-node", { hasText: "吴伟" });
  await villain.click();
  await expect(villain).toHaveClass(/is-selected/);
  await expect(panel.locator(".ov-graph")).toHaveClass(/has-selection/);
  await expect(panel.locator(".ov-edge.is-active")).toHaveCount(1);
  await expect(panel.locator(".ov-node.is-lead")).toHaveClass(/is-linked/);
  await expect(panel.locator(".ov-detail h3")).toHaveText("吴伟");
  await expect(panel.locator(".ov-detail")).toContainText("敌对");

  await peopleTab.press("ArrowRight");
  const progressTab = page.getByRole("tab", { name: "进程" });
  await expect(progressTab).toHaveAttribute("aria-selected", "true");
  await expect(progressTab).toBeFocused();
  await expect(panel.locator(".ov-banner")).toContainText("已写到第 21 章");
  await expect(panel.locator(".ov-segments li[data-stage='current']")).toContainText("离别开出花");

  await page.getByRole("tab", { name: /坑/ }).click();
  await expect(page).toHaveURL(/otab=threads/);
  await expect(page.getByRole("tab", { name: /坑/ })).toBeFocused();
  const chip = panel.locator(".ov-chip", { hasText: "已埋待收" });
  await chip.click();
  // 筛选会重画列表，焦点要留在刚点的那个按钮上。
  await expect(panel.locator(".ov-chip", { hasText: "已埋待收" })).toBeFocused();
  await expect(panel.locator(".ov-thread-group")).toHaveCount(1);
  await panel.locator(".ov-thread", { hasText: "F054" }).click();
  await expect(panel).toBeHidden();
  await expect(page.locator("#editorTitle")).toHaveText("伏笔.md");
  await expect(page).not.toHaveURL(/overview=/);

  await page.goBack();
  await expect(panel).toBeVisible();
  await expect(page.getByRole("tab", { name: /坑/ })).toHaveAttribute("aria-selected", "true");

  await page.reload();
  await expect(page.locator("#overviewPanel")).toBeVisible();
  await expect(page.getByRole("tab", { name: /坑/ })).toHaveAttribute("aria-selected", "true");

  await page.locator(".overview-back").click();
  await expect(page.locator("#overviewPanel")).toBeHidden();
  await expect(page).not.toHaveURL(/overview=/);
  expect(errors).toEqual([]);
});

test("故事总览：点剧情段打开卷纲并定位到那一段", async ({ page }) => {
  await page.goto(`/?${new URLSearchParams({ view: "projects", overview: project, otab: "progress", mode: "preview" })}`);
  const segment = page.locator(".ov-segments .ov-segment", { hasText: "离别开出花" });
  await segment.click();
  await expect(page.locator("#editorTitle")).toHaveText("卷纲_第1卷.md");
  await expect(page.locator("#previewPane h3", { hasText: "离别开出花" })).toBeInViewport();
});

test("故事总览：编辑模式下跳到剧情段时光标落在那一行", async ({ page }) => {
  await page.goto(`/?${new URLSearchParams({ view: "projects", overview: project, otab: "progress", mode: "edit" })}`);
  await page.locator(".ov-segments .ov-segment", { hasText: "离别开出花" }).click();
  await expect(page.locator("#editorTitle")).toHaveText("卷纲_第1卷.md");
  await expect
    .poll(() =>
      page.locator("#editorInput").evaluate((input) => input.value.slice(input.selectionStart).split("\n")[0]),
    )
    .toContain("离别开出花");
  expect(await page.locator("#editorInput").evaluate((input) => input.scrollTop)).toBeGreaterThan(0);
});
