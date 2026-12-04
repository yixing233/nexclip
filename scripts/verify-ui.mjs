import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdir } from "node:fs/promises";

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.NEXCLIP_PLAYWRIGHT || "playwright");
const baseUrl = process.env.NEXCLIP_TEST_URL || "http://127.0.0.1:1420";
const browser = await chromium.launch({ channel: "msedge", headless: true });
const results = [];
const output = new URL("../.zcode/ui-regression/", import.meta.url);
await mkdir(output, { recursive: true });

async function openPage(label = "main", width = 420) {
  const page = await browser.newPage({ viewport: { width, height: 560 } });
  await page.addInitScript(({ label }) => {
    const state = window.fixture = { calls: [], listeners: new Map(), callbacks: new Map(), next: 1, delay: {}, label,
      smartActions: {}, smartExecError: null };
    const now = Date.now();
    state.history = Array.from({ length: 160 }, (_, index) => ({
      id: 160 - index, entryType: "Text", text: `history-${160 - index} sample`,
      html: null, imagePath: null, files: [], deviceId: "self", deviceName: "Desktop",
      createdAt: now - index * 1000, origin: 0, starred: false, remark: null, isLink: false, oversized: false, isManual: false,
    }));
    state.messages = Array.from({ length: 30 }, (_, index) => ({
      id: index + 1, entryType: "Text", text: `chat-${index + 1}`, imagePath: null,
      isFromSelf: index % 2 === 1, createdAt: now - (30 - index) * 1000, deviceName: "Phone",
    }));
    state.files = [{ fileId: "file-a", fileName: "before-last.bin", size: 120, deviceId: "self",
      deviceName: "Desktop", isFromSelf: true, createdAt: new Date(now - 1500).toISOString(), receivedAt: now }];
    state.settings = {
      themeMode: "light", iconLibrary: "lucide", rememberScrollPosition: true, isPaired: true,
      serverUrl: "http://fixture", deviceId: "self", deviceName: "Desktop", customFilteredProcesses: [],
      richTextEnabled: true, hotkeys: {}, maxHistory: 1000, storageDir: "", pasteKey: "CtrlV",
    };
    window.__TAURI_INTERNALS__ = {
      metadata: { currentWindow: { label }, currentWebview: { label } },
      transformCallback(fn) { const id = state.next++; state.callbacks.set(id, fn); return id; },
      unregisterCallback(id) { state.callbacks.delete(id); },
      convertFileSrc(path) { return path; },
      async invoke(cmd, args = {}) {
        state.calls.push({ cmd, args });
        if (cmd === "plugin:event|listen") {
          const id = state.next++;
          state.listeners.set(id, args);
          await new Promise((resolve) => setTimeout(resolve, 40));
          return id;
        }
        if (cmd === "plugin:event|unlisten") { state.listeners.delete(args.eventId); return; }
        if (cmd === "settings_get") return state.settings;
        if (cmd === "settings_set") { Object.assign(state.settings, args.patch); return; }
        if (cmd === "history_query") {
          let rows = state.history.filter((row) => (!args.entryType || row.entryType === args.entryType)
            && (!args.search || row.text?.includes(args.search) || row.remark?.includes(args.search))
            && (!args.starredOnly || row.starred) && (!args.urlOnly || row.isLink));
          rows = rows.slice(args.offset, args.offset + args.limit);
          if (state.delay[args.search]) await new Promise((resolve) => setTimeout(resolve, state.delay[args.search]));
          return rows;
        }
        if (cmd === "history_delete") { state.history = state.history.filter((row) => row.id !== args.id); return; }
        if (cmd === "history_toggle_star") { state.history.find((row) => row.id === args.id).starred = args.starred; return; }
        if (cmd === "history_update_remark") {
          const row = state.history.find((entry) => entry.id === args.id);
          row.remark = args.remark;
          if (args.remark) row.starred = true;
          return;
        }
        if (cmd === "chat_query") return [...state.messages];
        if (cmd === "transfer_files_query") return [...state.files];
        if (cmd === "devices_cached" || cmd === "sync_devices_refresh") return [{ id: "phone", name: "Phone", online: true }];
        if (cmd === "sync_get_state") return { status: "connected", ...state.settings };
        if (cmd === "history_stats") return { total: 160, images: 0, files: 0, texts: 160, starred: 0, storageBytes: 0 };
        if (cmd === "app_info") return { version: "fixture", os: "Windows" };
        if (cmd === "update_check_state") return null;
        if (cmd === "smart_detect") return state.smartActions[args.text] ?? null;
        if (cmd === "smart_exec" && state.smartExecError) throw state.smartExecError;
        if (cmd === "pick_images" || cmd === "pick_files") return [];
        if (cmd === "sync_send_text") {
          state.messages.push({ id: 99, text: args.text, entryType: "Text", isFromSelf: true, createdAt: Date.now() });
        }
      },
    };
    window.__TAURI_EVENT_PLUGIN_INTERNALS__ = {
      unregisterListener(_event, id) { state.listeners.delete(id); },
    };
    state.emit = (event, payload) => {
      for (const [id, listener] of state.listeners) {
        if (listener.event === event) state.callbacks.get(listener.handler)?.({ event, id, payload });
      }
    };
  }, { label });
  await page.goto(baseUrl);
  return page;
}

const count = (page, name) => page.evaluate((event) => [...fixture.listeners.values()].filter((item) => item.event === event).length, name);
const chatTab = (page) => page.locator('.ant-segmented-item').nth(5);
const allTab = (page) => page.locator('.ant-segmented-item').first();

try {
  const page = await openPage();
  await page.locator('.entry-card').first().waitFor();
  await page.waitForTimeout(150);
  assert.equal(await count(page, "history-refresh"), 1);
  results.push("StrictMode history subscription cleanup");

  const scroll = page.locator('.scroll-area').first();
  await scroll.evaluate((el) => { el.scrollTop = el.scrollHeight; });
  await page.waitForFunction(() => document.querySelectorAll('.entry-card').length >= 100);
  await scroll.evaluate((el) => { el.scrollTop = 4200; });
  await page.waitForTimeout(150);
  const top = await scroll.evaluate((el) => el.scrollTop);
  await chatTab(page).click();
  await page.locator('.chat-scroll').waitFor();
  await page.waitForTimeout(750);
  const ids = await page.locator('[data-chat-id]').evaluateAll((nodes) => nodes.map((node) => node.dataset.chatId));
  assert.deepEqual(ids.slice(-3), ["t-29", "f-file-a", "t-30"]);
  const ownFile = page.locator('[data-chat-id="f-file-a"]');
  assert.equal(await ownFile.locator('div').nth(0).evaluate((el) => el.style.alignItems), "flex-end");
  assert.match(await ownFile.innerText(), /\d{2}:\d{2}:\d{2}/);
  results.push("Mixed timeline, self file alignment and timestamps");

  const chatScroll = page.locator('.chat-scroll');
  assert.ok(await chatScroll.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop < 3));
  await chatScroll.evaluate((el) => { el.scrollTop = 0; });
  await page.evaluate(() => {
    fixture.messages.push({ id: 31, text: "incoming", entryType: "Text", createdAt: Date.now(), isFromSelf: false });
    fixture.emit("clipboard-changed", null);
  });
  await page.locator('[data-chat-id="t-31"]').waitFor();
  await page.waitForTimeout(750);
  assert.equal(await chatScroll.evaluate((el) => el.scrollTop), 0);
  results.push("Initial bottom position and incoming messages preserve history position");

  await page.locator('.chat-composer input').fill("typed message");
  await page.locator('.chat-composer input').press("Enter");
  await page.locator('[data-chat-id="t-99"]').waitFor();
  assert.equal(await page.evaluate(() => fixture.calls.filter((call) => call.cmd === "paste_item").length), 0);
  results.push("Chat Enter sends without pasting history");

  await allTab(page).click();
  await page.waitForFunction(() => document.querySelectorAll('.entry-card').length >= 100);
  await page.waitForTimeout(150);
  const restoredTop = await scroll.evaluate((el) => el.scrollTop);
  assert.ok(Math.abs(restoredTop - top) < 3, `category scroll restoration: expected ${top}, received ${restoredTop}`);
  await page.evaluate(() => fixture.emit("history-refresh", null));
  await page.waitForTimeout(200);
  assert.ok(Math.abs(await scroll.evaluate((el) => el.scrollTop) - top) < 3);
  results.push("Loaded range and scroll anchor survive category return and reopen");

  for (let index = 0; index < 3; index++) {
    await chatTab(page).click();
    await allTab(page).click();
  }
  await chatTab(page).click();
  await page.waitForTimeout(300);
  assert.equal(await count(page, "tauri://drag-drop"), 1);
  await page.evaluate(() => fixture.emit("tauri://drag-drop", { paths: ["fixture.bin"], position: { x: 0, y: 0 } }));
  await page.waitForTimeout(150);
  assert.equal(await page.evaluate(() => fixture.calls.filter((call) => call.cmd === "sync_send_file").length), 1);
  await ownFile.waitFor();
  results.push("Rapid chat remount keeps one drag listener and one upload, files persist");

  await page.screenshot({ path: new URL("chat-desktop.png", output).pathname.replace(/^\/(\w:)/, "$1") });
  await page.setViewportSize({ width: 320, height: 420 });
  await page.waitForTimeout(150);
  assert.ok(await page.locator('.chat-composer input').evaluate((el) => el.getBoundingClientRect().width > 25));
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  await page.screenshot({ path: new URL("chat-narrow.png", output).pathname.replace(/^\/(\w:)/, "$1") });
  results.push("Desktop and narrow composer layout");

  await allTab(page).click();
  await page.evaluate(() => { fixture.delay["history-16"] = 500; });
  const search = page.locator('input').first();
  await search.fill("history-16");
  await page.waitForTimeout(190);
  await search.fill("history-15");
  await page.waitForTimeout(750);
  const rows = await page.locator('.entry-card').allTextContents();
  assert.ok(rows.length > 0 && rows.every((text) => text.includes("history-15")));
  await page.evaluate(() => {
    fixture.history.unshift({ ...fixture.history[0], id: 999, text: "unrelated" });
    fixture.emit("clipboard-changed", null);
  });
  await page.waitForTimeout(200);
  assert.equal(await page.locator('.entry-card').filter({ hasText: "unrelated" }).count(), 0);
  results.push("Delayed stale search is discarded and live updates keep filtering");

  await search.fill("");
  await page.locator('.entry-card').first().waitFor();
  await page.locator('body').press("ArrowDown");
  await page.evaluate(() => {
    const dialog = document.createElement("div"); dialog.className = "ant-image-preview-wrap"; document.body.append(dialog);
  });
  await page.locator('body').press("Enter");
  assert.equal(await page.evaluate(() => fixture.calls.filter((call) => call.cmd === "paste_item").length), 0);
  results.push("Image preview blocks background Enter paste");
  await page.close();

  const history = await openPage();
  const card = history.locator('.entry-card[data-id="159"]');
  const text = card.getByText("history-159 sample", { exact: true });
  await text.dblclick();
  assert.equal(await history.evaluate(() => window.getSelection().toString()), "");
  assert.equal(await history.evaluate(() => getComputedStyle(document.querySelector('.entry-card[data-id="159"]')).userSelect), "none");
  assert.deepEqual(await history.evaluate(() => fixture.calls.filter(({ cmd }) => cmd === "paste_item").map(({ args }) => args.id)), [159]);
  results.push("Double-click pastes the selected history row without selecting text");

  await history.locator('.ant-segmented-item').nth(1).dblclick();
  assert.equal(await history.evaluate(() => window.getSelection().toString()), "");
  assert.equal(await history.locator('.ant-segmented-item-label').nth(1)
    .evaluate((element) => getComputedStyle(element).userSelect), "none");
  await allTab(history).click();
  const historySearch = history.locator('input').first();
  await historySearch.fill("history");
  await historySearch.press("Control+A");
  assert.deepEqual(await historySearch.evaluate((element) => [element.selectionStart, element.selectionEnd]), [0, 7]);
  assert.equal(await historySearch.evaluate((element) => getComputedStyle(element).userSelect), "text");
  await historySearch.fill("");
  results.push("Interface labels prevent double-click selection while inputs retain text selection");

  await text.click({ button: "right" });
  await history.getByRole("menuitem", { name: "备注…" }).click();
  const remarkDialog = history.getByRole("dialog", { name: "备注" });
  await remarkDialog.getByRole("textbox").fill("  项目常用地址  ");
  await remarkDialog.getByRole("button", { name: /^保\s*存$/ }).click();
  await history.mouse.move(2, 2);
  const remark = card.getByText("项目常用地址", { exact: true });
  await remark.waitFor();
  const original = card.locator('.entry-text-value');
  assert.equal(await original.isVisible(), false);
  const maskedHeight = (await card.boundingBox()).height;
  await card.hover();
  await original.waitFor();
  assert.equal(await remark.isVisible(), false);
  assert.equal((await card.boundingBox()).height, maskedHeight);
  await history.waitForTimeout(600);
  assert.equal(await history.getByRole("tooltip").count(), 0);
  await history.screenshot({ path: new URL("remark-original.png", output).pathname.replace(/^\/(\w:)/, "$1") });
  await history.mouse.move(2, 2);
  await remark.waitFor();
  await history.screenshot({ path: new URL("remark-overlay.png", output).pathname.replace(/^\/(\w:)/, "$1") });
  await history.setViewportSize({ width: 320, height: 420 });
  await history.evaluate(() => {
    fixture.settings.themeMode = "dark";
    fixture.emit("settings-changed", null);
  });
  await history.waitForFunction(() => document.documentElement.getAttribute("color-scheme") === "dark");
  assert.equal(await card.locator('.entry-remark-overlay').evaluate((element) => {
    const overlay = element.getBoundingClientRect();
    const body = element.parentElement.getBoundingClientRect();
    return overlay.left >= body.left && overlay.right <= body.right;
  }), true);
  await history.screenshot({ path: new URL("remark-dark-narrow.png", output).pathname.replace(/^\/(\w:)/, "$1") });
  await history.setViewportSize({ width: 420, height: 560 });
  await history.evaluate(() => {
    fixture.settings.themeMode = "light";
    fixture.emit("settings-changed", null);
  });
  await history.locator('.ant-segmented-item').nth(6).click();
  await history.mouse.move(2, 2);
  await remark.waitFor();
  assert.equal(await history.locator('.entry-card[data-id]').count(), 1);
  results.push("Remark overlays reveal the original on hover, preserve layout in both themes, and keep favorites");

  await history.evaluate(() => {
    const values = ["http://example.com", "https://example.com", "example.net", "192.0.2.1", "2001:db8::1"];
    for (const [index, text] of values.entries()) {
      Object.assign(fixture.history[index], { text, isLink: true });
    }
  });
  await history.locator('.ant-segmented-item').nth(4).click();
  await history.locator('.entry-card[data-id="156"]').waitFor();
  assert.equal(await history.locator('.entry-card[data-id]').count(), 5);
  assert.equal(await history.locator('.entry-card[data-id="159"] .lucide-link').count(), 1);
  assert.equal(await history.locator('.entry-card[data-id="157"]').getByText("192.0.2.1").count(), 1);
  results.push("Links view shows recognized schemes, domains and IP addresses with link icons");

  await history.evaluate(() => {
    const urls = ["http://example.com/", "https://example.com/", "https://example.net/",
      "http://192.0.2.1/", "http://[2001:db8::1]/"];
    for (const [index, url] of urls.entries()) {
      const text = fixture.history[index].text;
      fixture.smartActions[text] = { kind: "url", title: `访问 ${text}`, subtitle: url,
        primary: { kind: "open_url", arg: url }, secondary: null };
    }
  });
  for (const id of [160, 159, 158, 157, 156]) {
    await history.locator(`.entry-card[data-id="${id}"]`).click({ button: "right" });
    const browserCommand = history.getByRole("menuitem", { name: "在浏览器中打开", exact: true });
    await browserCommand.click();
    await browserCommand.waitFor({ state: "hidden" });
  }
  assert.deepEqual(await history.evaluate(() => fixture.calls.filter(({ cmd }) => cmd === "smart_exec")
    .map(({ args }) => args.action)), [
    { kind: "open_url", arg: "http://example.com/" },
    { kind: "open_url", arg: "https://example.com/" },
    { kind: "open_url", arg: "https://example.net/" },
    { kind: "open_url", arg: "http://192.0.2.1/" },
    { kind: "open_url", arg: "http://[2001:db8::1]/" },
  ]);
  assert.deepEqual(await history.evaluate(() => fixture.calls.filter(({ cmd }) => cmd === "paste_item")
    .map(({ args }) => args.id)), [159]);
  results.push("Browser menu dispatches HTTP, HTTPS, domain and IP links, including a remarked entry");

  await history.evaluate(() => { fixture.smartExecError = "默认浏览器打开失败"; });
  await history.locator('.entry-card[data-id="160"]').click({ button: "right" });
  await history.getByRole("menuitem", { name: "在浏览器中打开", exact: true }).click();
  await history.getByText("打开链接失败: 默认浏览器打开失败", { exact: true }).waitFor();
  results.push("Browser launch failures are visible in the clipboard popup");
  await history.close();

  const github = await openPage("main", 320);
  await github.locator('.entry-card').first().waitFor();
  await github.evaluate(() => {
    const url = "https://github.com/anywhere-labs/Agents-Anywhere";
    Object.assign(fixture.history[0], { text: url, isLink: true });
    fixture.smartActions[url] = {
      kind: "github", title: "GitHub 仓库 · anywhere-labs/Agents-Anywhere", subtitle: url,
      primary: { kind: "open_url", arg: url },
      secondary: { kind: "copy_text", arg: `git clone ${url}.git` },
    };
    fixture.emit("history-refresh", null);
  });
  const githubCard = github.locator('.entry-card[data-id="160"]');
  await githubCard.getByText("https://github.com/anywhere-labs/Agents-Anywhere", { exact: true }).waitFor();
  await githubCard.click({ button: "right" });
  const cloneCommand = github.getByRole("menuitem", { name: "复制克隆命令", exact: true });
  await cloneCommand.waitFor();
  const openRepository = github.getByRole("menuitem", { name: "打开仓库", exact: true });
  await openRepository.waitFor();
  await github.waitForTimeout(250);
  for (const command of [openRepository, cloneCommand]) {
    assert.equal(await command.locator('.ant-dropdown-menu-title-content').evaluate((element) =>
      element.getBoundingClientRect().height <= parseFloat(getComputedStyle(element).lineHeight) + 1), true);
  }
  assert.equal(await cloneCommand.evaluate((element) => element.scrollWidth <= element.clientWidth), true);
  await github.screenshot({ path: new URL("github-menu-narrow.png", output).pathname.replace(/^\/(\w:)/, "$1") });
  await cloneCommand.click();
  await cloneCommand.waitFor({ state: "hidden" });
  await githubCard.click({ button: "right" });
  await github.getByRole("menuitem", { name: "打开仓库", exact: true }).click();
  assert.deepEqual(await github.evaluate(() => fixture.calls.filter(({ cmd }) => cmd === "smart_exec")
    .map(({ args }) => args.action)), [
    { kind: "copy_text", arg: "git clone https://github.com/anywhere-labs/Agents-Anywhere.git" },
    { kind: "open_url", arg: "https://github.com/anywhere-labs/Agents-Anywhere" },
  ]);
  await github.close();
  results.push("GitHub menu uses concise action labels and dispatches the full repository URL and clone command");

  const previews = await openPage();
  await previews.locator('.entry-card').first().waitFor();
  await previews.evaluate(() => {
    fixture.history[0].text = "Long clipboard content ".repeat(30);
    fixture.history[1].text = "first line\nsecond line";
    fixture.history[2].text = "Resizing content ".repeat(7);
    fixture.emit("history-refresh", null);
  });
  const shortPreview = previews.locator('.entry-card[data-id="157"] .entry-text-value');
  await shortPreview.hover();
  await previews.waitForTimeout(600);
  assert.equal(await previews.getByRole("tooltip").count(), 0);
  const longPreview = previews.locator('.entry-card[data-id="160"] .entry-text-value');
  await longPreview.hover();
  await previews.getByRole("tooltip").getByText("Long clipboard content ".repeat(30), { exact: true }).waitFor();
  await previews.mouse.move(2, 2);
  await previews.getByRole("tooltip").waitFor({ state: "hidden" });
  await previews.locator('.entry-card[data-id="159"] .entry-text-value').hover();
  await previews.getByRole("tooltip").getByText("first line\nsecond line", { exact: true }).waitFor();
  await previews.mouse.move(2, 2);
  await previews.getByRole("tooltip").waitFor({ state: "hidden" });
  const resizingPreview = previews.locator('.entry-card[data-id="158"] .entry-text-value');
  await resizingPreview.hover();
  await previews.getByRole("tooltip").waitFor();
  await previews.mouse.move(2, 2);
  await previews.setViewportSize({ width: 1200, height: 560 });
  await resizingPreview.evaluate((element) => {
    if (element.scrollWidth > element.clientWidth) throw new Error("Resized fixture is still truncated");
  });
  await resizingPreview.hover();
  await previews.waitForTimeout(600);
  assert.equal(await previews.getByRole("tooltip").count(), 0);
  await previews.close();
  results.push("Full-content tooltips appear only for horizontal or multiline truncation and update after resizing");

  const sources = await openPage();
  await sources.locator('.entry-card[data-id="159"]').waitFor();
  await sources.waitForTimeout(150);
  const sourceCard = sources.locator('.entry-card[data-id="159"]');
  await sourceCard.click({ button: "right" });
  await sources.getByRole("menuitem", { name: "复制", exact: true }).click();
  await sourceCard.locator('.entry-text-value').dblclick();
  await sources.waitForTimeout(150);
  assert.equal(await sources.locator('.entry-card[data-id]').first().getAttribute('data-id'), "160");
  assert.deepEqual(await sources.evaluate(() => fixture.calls.filter(({ cmd }) => cmd === "copy_item").map(({ args }) => args.id)), [159]);
  results.push("Internal copy and double-click paste leave the current history order unchanged");

  await sources.route("**/missing-source-icon.png", (route) => route.abort());
  await sources.evaluate(() => {
    const index = fixture.history.findIndex((row) => row.id === 159);
    const [row] = fixture.history.splice(index, 1);
    Object.assign(row, { sourceAppName: "Latest Browser", sourceAppPath: "C:/browser.exe",
      sourceAppIcon: `${location.origin}/missing-source-icon.png`, createdAt: Date.now() });
    fixture.history.unshift(row);
    fixture.emit("clipboard-changed", row);
  });
  await sourceCard.getByText("Latest Browser", { exact: true }).waitFor();
  assert.equal(await sources.locator('.entry-card[data-id]').first().getAttribute('data-id'), "159");
  await sources.waitForFunction(() => !document.querySelector('.entry-card[data-id="159"] img'));
  assert.equal(await sources.evaluate(() => fixture.history.length), 160);
  results.push("External duplicate copy moves its existing row to the top and refreshes the source label");

  await sources.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 2;
    canvas.getContext("2d").fillRect(0, 0, 2, 2);
    fixture.history[0].sourceAppIcon = canvas.toDataURL("image/png");
    fixture.emit("clipboard-changed", null);
  });
  await sources.waitForFunction(() => document.querySelector('.entry-card[data-id="159"] img')?.naturalWidth === 2);
  results.push("A failed old source icon does not block a newly supplied source icon");

  await sources.evaluate(() => {
    Object.assign(fixture.history[0], { origin: 1, deviceId: "phone", deviceName: "Peer Phone",
      devicePlatform: "Android", sourceAppName: null, sourceAppPath: null, sourceAppIcon: null, createdAt: Date.now() });
    fixture.emit("clipboard-changed", fixture.history[0]);
  });
  await sourceCard.getByText("Peer Phone", { exact: true }).waitFor();
  assert.equal(await sourceCard.getByText("Latest Browser", { exact: true }).count(), 0);
  assert.equal(await sourceCard.locator('img').count(), 0);
  await sources.close();
  results.push("Remote duplicate refresh clears the previous local application source");

  const toast = await openPage("toast", 360);
  await toast.waitForTimeout(250);
  assert.equal(await count(toast, "smart-action"), 1);
  await toast.close();
  const settings = await openPage("settings", 860);
  await settings.getByText("同步", { exact: true }).click();
  await settings.waitForTimeout(250);
  assert.equal(await count(settings, "sync-state"), 1);
  for (let index = 0; index < 3; index++) {
    await settings.getByText("通用", { exact: true }).click();
    await settings.getByText("同步", { exact: true }).click();
  }
  await settings.waitForTimeout(250);
  assert.equal(await count(settings, "sync-state"), 1);
  await settings.close();
  results.push("Toast and settings late listener cleanup");
  console.log(JSON.stringify({ passed: results.length, checks: results }, null, 2));
} finally {
  await browser.close();
}
