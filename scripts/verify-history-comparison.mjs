import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.NEXCLIP_PLAYWRIGHT || "playwright");
const baseUrl = process.env.NEXCLIP_TEST_URL || "http://127.0.0.1:1437";
const browser = await chromium.launch({ channel: "msedge", headless: true });
const passed = [];

async function openFixture(texts, viewport) {
  const page = await browser.newPage({ viewport });
  const errors = [];
  page.on("pageerror", (error) => errors.push(`pageerror: ${error.message}`));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(`console: ${message.text()}`);
  });
  await page.addInitScript((initial) => {
    window.__historyComparisonInitial = initial;
    window.__historyComparisonClosed = 0;
  }, texts);
  await page.route("**/__history_comparison_fixture", (route) => route.fulfill({
    contentType: "text/html",
    body: `<!doctype html><html><head><style>
      html, body, #root { height: 100%; margin: 0; }
    </style></head><body><div id="root"></div>
      <script type="module">
        import RefreshRuntime from "/@react-refresh";
        RefreshRuntime.injectIntoGlobalHook(window);
        window.$RefreshReg$ = () => {};
        window.$RefreshSig$ = () => (type) => type;
        window.__vite_plugin_react_preamble_installed__ = true;
      </script>
      <script type="module" src="/@vite/client"></script>
      <script type="module" src="/scripts/verify-history-comparison-fixture.tsx"></script>
    </body></html>`,
  }));
  await page.goto(`${baseUrl}/__history_comparison_fixture`);
  try {
    await page.waitForFunction(() => typeof window.__renderHistoryComparison === "function", null, { timeout: 10_000 });
  } catch (error) {
    throw new Error(`${error.message}\n${errors.join("\n")}`);
  }
  await page.locator("[data-history-comparison]").waitFor();
  await page.waitForTimeout(350);
  return page;
}

async function bounds(locator) {
  return locator.evaluate((node) => {
    const rect = node.getBoundingClientRect();
    return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height };
  });
}

try {
  {
    const oldText = "第一行相同\n第二行旧值 alpha\n第三行相同\n第四行相同\n第五行旧尾巴";
    const newText = "第一行相同\n第二行新值 BETA!\n第三行相同\n第四行相同\n第五行新尾巴";
    const page = await openFixture([oldText, newText], { width: 900, height: 720 });
    assert.ok(await page.locator(".history-compare-line.is-delete").count() >= 2);
    assert.ok(await page.locator(".history-compare-line.is-insert").count() >= 2);
    assert.ok(await page.locator(".history-compare-mark").count() >= 2);
    const stacked = await page.locator(".history-compare-change").first().evaluate((node) => {
      const children = [...node.children];
      const deleted = children.find((child) => child.classList.contains("is-delete"))?.getBoundingClientRect();
      const inserted = children.find((child) => child.classList.contains("is-insert"))?.getBoundingClientRect();
      return deleted && inserted
        ? { vertical: inserted.top >= deleted.bottom - 0.5, sameLeft: Math.abs(inserted.left - deleted.left) <= 0.5 }
        : null;
    });
    assert.deepEqual(stacked, { vertical: true, sameLeft: true });
    const summary = await page.locator(".history-compare-summary").innerText();
    assert.match(summary, /2/);

    await page.getByText("原文 1", { exact: true }).click();
    const original = page.locator(".history-compare-original");
    await original.waitFor();
    assert.equal(await original.inputValue(), oldText);
    await page.getByText("原文 2", { exact: true }).click();
    assert.equal(await original.inputValue(), newText);
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => window.__historyComparisonClosed >= 1);
    passed.push("差异行垂直堆叠、行内高亮、原文切换与关闭回调");
    await page.close();
  }

  {
    const oldText = `前缀 ${"A".repeat(280)}\n${"很长的中文内容".repeat(18)}`;
    const newText = `前缀 ${"A".repeat(120)}${"B".repeat(160)}\n${"很长的中文内容改".repeat(18)}`;
    const page = await openFixture([oldText, newText], { width: 320, height: 600 });
    const modal = await bounds(page.locator(".history-compare-modal .ant-modal-content"));
    assert.ok(modal.left >= -0.6 && modal.right <= 320.6, `modal at 320px: ${JSON.stringify(modal)}`);
    const overflow = await page.evaluate(() => {
      const root = document.querySelector(".history-compare");
      const viewport = document.querySelector(".history-compare-viewport");
      const mode = document.querySelector(".history-compare-mode");
      return {
        root: root ? root.scrollWidth - root.clientWidth : 999,
        viewport: viewport ? viewport.scrollWidth - viewport.clientWidth : 999,
        modeRight: mode?.getBoundingClientRect().right ?? 999,
      };
    });
    assert.ok(overflow.root <= 1, `root horizontal overflow ${overflow.root}`);
    assert.ok(overflow.viewport <= 1, `diff viewport horizontal overflow ${overflow.viewport}`);
    assert.ok(overflow.modeRight <= modal.right + 0.6, "segmented control stays inside modal");
    await page.getByText("原文 1", { exact: true }).click();
    const originalBox = await bounds(page.locator(".history-compare-original"));
    assert.ok(
      originalBox.left >= modal.left - 0.6 && originalBox.right <= modal.right + 0.6,
      `original box ${JSON.stringify(originalBox)} outside modal ${JSON.stringify(modal)}`,
    );
    passed.push("320px 最窄宽度无横向溢出，控件与长文本换行适配");
    await page.close();
  }

  {
    const makeLines = (count, prefix) => Array.from(
      { length: count },
      (_, index) => `${prefix}-${index + 1} ${"x".repeat(140)}`,
    ).join("\n");
    const common = makeLines(900, "common");
    const oldText = `${common}\n尾部旧内容`;
    const newText = `${common}\n尾部新内容`;
    const page = await openFixture([oldText, newText], { width: 760, height: 700 });
    const notice = await page.locator(".history-compare-notice").first().innerText();
    assert.match(notice, /80,000/);
    assert.match(notice, /800/);
    assert.equal(await page.locator(".history-compare-empty").count(), 1, "over-cap trailing change is excluded from diff");
    await page.getByText("原文 2", { exact: true }).click();
    const complete = await page.locator(".history-compare-original").inputValue();
    assert.equal(complete.length, newText.length);
    assert.ok(complete.endsWith("尾部新内容"));
    passed.push("超长文本差异计算截断并可从原文页完整查看");
    await page.close();
  }

  {
    const makeDense = (prefix) => Array.from(
      { length: 601 },
      (_, index) => `${prefix}-${index} abcdefghij`,
    ).join("\n");
    const page = await openFixture([makeDense("alpha"), makeDense("beta")], { width: 760, height: 700 });
    const text = await page.locator("[data-history-comparison]").innerText();
    assert.match(text, /简化比对/);
    assert.match(text, /其余 241 行差异已省略/);
    passed.push("高差异密度触发算法降级与渲染行数上限");
    await page.close();
  }

  console.log(`Passed ${passed.length} history comparison groups:\n${passed.map((item) => `- ${item}`).join("\n")}`);
} finally {
  await browser.close();
}
