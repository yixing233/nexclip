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

async function openPage(label = "main", width = 420, rememberScrollPosition = true, deviceScaleFactor = 1) {
  const page = await browser.newPage({ viewport: { width, height: 560 }, deviceScaleFactor });
  await page.addInitScript(({ label, rememberScrollPosition }) => {
    const state = window.fixture = { calls: [], listeners: new Map(), callbacks: new Map(), next: 1, delay: {}, label,
      smartActions: {}, smartExecError: null, clipboardError: null,
      remoteStatus: { uu: "missing" }, remoteError: {}, completeLaunch: {},
      remoteHandoff: {}, remoteQueryError: {} };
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
    state.pickImages = ["C:/fixture/photo.png"];
    state.tags = {};
    state.deleted = new Map();
    state.settings = {
      themeMode: "light", iconLibrary: "lucide", rememberScrollPosition, isPaired: true,
      serverUrl: "http://fixture", deviceId: "self", deviceName: "Desktop", customFilteredProcesses: [],
      remoteClipboardIsolation: { uu: true }, uuFollowStartup: false,
      richTextEnabled: true, hotkeys: {}, maxHistory: 1000, storageDir: "", pasteKey: "CtrlV",
      hotkeyScreenshot: "F1", hotkeyAnnotation: "Ctrl+Alt+D", retentionDays: 0,
      autoCheckUpdate: true, autoInstallUpdate: true, updateSource: "direct",
    };
    window.isTauri = true;
    state.view = { filters: { source: "Legacy missing source" }, category: "all", search: "", selectedId: null, scroll: { top: 0, count: 50 } };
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
        if (cmd === "main_ui_state") return { visible: true, pinned: false, view: state.view };
        if (cmd === "main_ui_save") { state.view = args.view; return; }
        if (cmd === "settings_get") return state.settings;
        if (cmd === "settings_set") {
          if (state.settingsError) throw state.settingsError;
          Object.assign(state.settings, args.patch);
          return;
        }
        if (cmd === "history_cleanup_count") return 17;
        if (cmd === "list_user_processes") return [{ name: "test.exe", display: "Test", icon: "/app-icon.png" }];
        if (cmd === "privacy_status") return { monitorEnabled: true, captureEnabled: true, temporarilyPaused: false,
          remainingPauseSeconds: 0, sensitiveClearEnabled: false, sensitiveClearDelaySeconds: 30,
          sensitiveClearMinDelaySeconds: 5, sensitiveClearMaxDelaySeconds: 600 };
        if (cmd === "remote_clipboard_status") {
          if (state.remoteQueryError[args.client]) throw state.remoteQueryError[args.client];
          return state.remoteStatus[args.client];
        }
        if (cmd === "launch_remote_client") {
          const { client } = args;
          const isolated = state.settings.remoteClipboardIsolation[client];
          if (state.remoteError[client]) throw state.remoteError[client];
          if (state.remoteStatus[client] !== "ready") return state.remoteStatus[client];
          await new Promise((resolve) => { state.completeLaunch[client] = resolve; });
          state.remoteStatus[client] = state.remoteHandoff[client] ?? (isolated ? "restricted" : "unrestricted");
          return state.remoteStatus[client];
        }
        if (cmd === "history_query") {
          if (state.searchError && args.search) throw state.searchError;
          let rows = state.history.filter((row) => (!args.entryType || row.entryType === args.entryType)
            && (!args.search || row.text?.includes(args.search) || row.remark?.includes(args.search))
            && (!args.starredOnly || row.starred) && (!args.urlOnly || row.isLink));
          const filters = args.filters ?? {};
          rows = rows.filter((row) => (!filters.source || row.sourceAppName === filters.source)
            && (!filters.device || row.deviceId === filters.device) && (!filters.excludeManual || !row.isManual)
            && (!filters.tag || state.tags[row.id]?.includes(filters.tag)));
          rows = rows.slice(args.offset, args.offset + args.limit);
          if (state.delay[args.search]) await new Promise((resolve) => setTimeout(resolve, state.delay[args.search]));
          return structuredClone(rows).map((row) => {
            if (args.summaries && row.text?.length > 512) {
              row.text = row.text.slice(0, 512);
              row.textTruncated = true;
            }
            return row;
          });
        }
        if (cmd === "history_detail") return structuredClone(state.history.find((row) => row.id === args.id));
        if (cmd === "history_thumbnail" || cmd === "history_image_path") {
          return "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=#" + cmd;
        }
        if (cmd === "history_known_tags") return [...new Set(Object.values(state.tags).flat())];
        if (cmd === "history_entry_tags") return state.tags[args.id] ?? [];
        if (cmd === "history_set_tags") {
          state.tags[args.id] = args.tags;
          if (args.tags.length) state.history.find((row) => row.id === args.id).starred = true;
          return;
        }
        if (cmd === "history_delete_batch") {
          const token = 'undo-' + state.deleted.size;
          state.deleted.set(token, state.history.filter((row) => args.ids.includes(row.id)));
          state.history = state.history.filter((row) => !args.ids.includes(row.id));
          return token;
        }
        if (cmd === "history_undo_delete") {
          state.history.push(...state.deleted.get(args.token));
          state.history.sort((a,b) => b.createdAt - a.createdAt);
          state.deleted.delete(args.token);
          return;
        }
        if (cmd === "history_ocr") return {
          imagePath: "data:image/svg+xml," + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="480" height="200"/>'),
          text: "OCR fixture result",
          lines: [{ text: "OCR fixture result", x: .1, y: .25, width: .5, height: .15 }],
        };
        if (cmd === "history_update_text") { state.history.find((row) => row.id === args.id).text = args.text; return; }
        if ((cmd === "copy_item" || cmd === "paste_item") && state.clipboardError) throw state.clipboardError;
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
        if (cmd === "update_check_state") return state.release ?? null;
        if (cmd === "update_download_state") return state.download ?? null;
        if (["download_update", "cancel_update_download", "run_update_installer"].includes(cmd)) return;
        if (cmd === "smart_detect") return state.smartActions[args.text] ?? null;
        if (cmd === "list_link_browsers") return state.browsers ?? [];
        if (cmd === "open_link_in_browser" && state.browserError) throw state.browserError;
        if (cmd === "smart_exec" && state.delaySmartExec) {
          await new Promise((resolve) => { state.finishSmartExec = resolve; });
        }
        if (cmd === "smart_exec" && state.smartExecError) throw state.smartExecError;
        if (cmd === "pick_images") return [...state.pickImages];
        if (cmd === "pick_files") return [];
        if (cmd === "sync_send_file") {
          const fileName = args.filePath.substring(args.filePath.lastIndexOf("/") + 1);
          const file = { fileId: `file-${state.files.length + 1}`, fileName, size: 1234, deviceId: "self",
            deviceName: "Desktop", isFromSelf: true, createdAt: new Date().toISOString(), receivedAt: Date.now() };
          state.files.push(file);
          state.emit("file-transferred", file);
          return file;
        }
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
  }, { label, rememberScrollPosition });
  await page.goto(baseUrl);
  return page;
}

const count = (page, name) => page.evaluate((event) => [...fixture.listeners.values()].filter((item) => item.event === event).length, name);
const chatTab = (page) => page.locator('.ant-segmented-item').nth(6);
const allTab = (page) => page.locator('.ant-segmented-item').first();

async function verifyPopupAnchor() {
  for (const [width, entryType, scale] of [[320, "Text", 1], [420, "Image", 1.25], [610, "File", 1.5]]) {
    const page = await openPage("main", width, true, scale);
    const card = page.locator('.entry-card[data-id="160"]');
    await card.waitFor();
    await page.waitForFunction(() => fixture.calls.some(c => c.cmd === "main_ui_ready"));
    const y = await page.evaluate(() => fixture.calls.filter(c => c.cmd === "main_ui_ready").at(-1).args.firstEntryY);
    assert.ok(Number.isFinite(y), "main_ui_ready should report a cursor anchor");
    if (entryType === "Text") {
      const batch = page.getByRole("button", { name: "批量", exact: true });
      await batch.click();
      await page.waitForFunction(y => fixture.calls.filter(c => c.cmd === "main_ui_ready").at(-1).args.firstEntryY > y, y);
      assert.ok(await page.evaluate(() => {
        const y = fixture.calls.filter(c => c.cmd === "main_ui_ready").at(-1).args.firstEntryY;
        return !!document.elementFromPoint(innerWidth / 2, y)?.closest('.entry-card[data-id="160"] .entry-text');
      }));
      await batch.click();
      await page.waitForFunction(y => fixture.calls.filter(c => c.cmd === "main_ui_ready").at(-1).args.firstEntryY === y, y);
      await chatTab(page).click();
      await page.waitForFunction(() => fixture.calls.filter(c => c.cmd === "main_ui_ready").at(-1).args.firstEntryY === null);
      await allTab(page).click();
      await card.waitFor();
      await page.waitForFunction(y => fixture.calls.filter(c => c.cmd === "main_ui_ready").at(-1).args.firstEntryY === y, y);
    }
    if (entryType !== "Text") {
      await page.evaluate((entryType) => {
        Object.assign(fixture.history[0], { entryType, text: null, oversized: true,
          files: [{ name: "test.txt", path: "test.txt" }], sourceAppName: "Updated entry" });
        fixture.emit("history-refresh", null);
      }, entryType);
      await card.getByText("Updated entry").waitFor();
    }
    await page.mouse.move(width / 2, y);
    assert.ok(await card.evaluate((el, y) => {
      const target = document.elementFromPoint(innerWidth / 2, y);
      return el.contains(target) && !target.closest(".entry-header, button, .entry-tags");
    }, y));
    await page.mouse.dblclick(width / 2, y);
    await page.waitForFunction(() => fixture.calls.some(c => c.cmd === "paste_item" && c.args.id === 160));
    await page.close();
  }
  results.push("Popup cursor anchor double-clicks the first text, image or file without hitting header actions");
}

async function verifyQuickActions() {
  const page = await openPage("main", 320);
  await page.setViewportSize({ width: 320, height: 420 });
  const first = page.locator('.entry-card[data-id="160"]');
  const second = page.locator('.entry-card[data-id="159"]');
  const buttons = (card) => card.locator('.entry-quick-action').evaluateAll((nodes) => nodes.map((n) => n.ariaLabel));
  const action = (card, name) => card.getByRole("button", { name, exact: true });
  const save = (dialog) => dialog.getByRole("button", { name: /^保\s*存$/ }).click();
  await first.waitFor();
  await page.evaluate(() => {
    fixture.history[0].sourceAppName = "Microsoft Visual Studio Code";
    fixture.history[1].text = "history-159 sample".repeat(40);
    Object.assign(fixture.history[2], { entryType: "Image", oversized: true, text: null });
    Object.assign(fixture.history[3], { entryType: "File", files: [{ name: "demo.txt", path: "demo.txt" }] });
    fixture.emit("history-refresh", null);
  });
  await first.getByText("Microsoft Visual Studio Code").waitFor();
  const height = (await first.boundingBox()).height;
  assert.deepEqual(await buttons(first), []);
  await first.hover();
  assert.deepEqual(await buttons(first), ["复制", "编辑文本", "备注", "收藏", "粘贴到目标"]);
  assert.equal((await first.boundingBox()).height, height);
  assert.ok(await first.locator('.entry-header').evaluate((header) => {
    const bar = header.querySelector('.entry-quick-actions').getBoundingClientRect();
    const card = header.parentElement.getBoundingClientRect();
    return bar.right < card.right && bar.bottom <= header.nextElementSibling.getBoundingClientRect().top;
  }));
  await first.locator('.entry-text').click();
  await second.hover();
  await action(second, "复制").dblclick();
  await page.mouse.move(1, 1);
  assert.deepEqual(await buttons(second), []);
  await action(first, "复制").press("Enter");
  await page.keyboard.press("ArrowDown");
  await action(second, "收藏").click();
  await action(second, "取消收藏").waitFor();
  assert.deepEqual(await buttons(first), []);
  await action(second, "粘贴到目标").click();
  assert.deepEqual(await page.evaluate(() => fixture.calls.filter(({ cmd }) => ["paste_item", "copy_item"].includes(cmd))
    .map(({ cmd, args }) => [cmd, args.id])), [["copy_item", 159], ["copy_item", 160], ["paste_item", 159]]);
  results.push("Selected and hovered cards dispatch only their own actions, including keyboard and double-click");

  await action(second, "编辑文本").click();
  const edit = page.getByRole("dialog", { name: "编辑文本" });
  assert.equal(await edit.getByRole("textbox").inputValue(), "history-159 sample".repeat(40));
  await edit.getByRole("textbox").fill("edited text");
  await save(edit);
  await second.getByText("edited text").waitFor();
  await action(second, "备注").click();
  const remark = page.getByRole("dialog", { name: "备注" });
  await remark.getByRole("textbox").fill("新备注");
  await save(remark);
  await page.mouse.move(1, 1);
  await second.getByText("新备注").waitFor();
  for (const id of [158, 157]) {
    const card = page.locator('.entry-card[data-id="' + id + '"]');
    await card.hover();
    assert.deepEqual(await buttons(card), ["复制", "收藏", "粘贴到目标"]);
  }
  results.push("Quick editing, remarks and item-specific controls in a 320 px window");

  const settings = await openPage("settings", 700);
  await settings.getByText("剪贴板", { exact: true }).click();
  const customize = settings.getByRole("button", { name: "自定义", exact: true });
  await customize.click();
  const dialog = settings.getByRole("dialog", { name: "自定义快捷按钮" });
  await action(dialog, "下移复制").click();
  await dialog.getByRole("switch", { name: "备注" }).click();
  await save(dialog);
  await dialog.waitFor({ state: "hidden" });
  const saved = await settings.evaluate(() => fixture.settings.entryQuickActions);
  assert.deepEqual(saved, ["edit", "copy", "star", "paste"]);
  await page.evaluate((actions) => {
    fixture.settings.entryQuickActions = actions;
    fixture.emit("settings-changed", null);
  }, saved);
  await page.mouse.move(1, 1);
  await action(second, "备注").waitFor({ state: "detached" });
  assert.deepEqual(await buttons(second), ["编辑文本", "复制", "取消收藏", "粘贴到目标"]);
  await customize.click();
  await dialog.getByRole("switch").first().waitFor();
  for (const toggle of await dialog.getByRole("switch").all()) {
    if (await toggle.isChecked()) await toggle.click();
  }
  await save(dialog);
  await dialog.waitFor({ state: "hidden" });
  assert.deepEqual(await settings.evaluate(() => fixture.settings.entryQuickActions), []);
  await page.evaluate(() => {
    fixture.settings.entryQuickActions = [];
    fixture.emit("main-visibility", false);
  });
  await second.waitFor({ state: "detached" });
  await page.evaluate(() => fixture.emit("main-visibility", true));
  await second.hover();
  assert.deepEqual(await buttons(second), []);
  await customize.click();
  await action(dialog, "恢复默认").click();
  await save(dialog);
  await dialog.waitFor({ state: "hidden" });
  assert.deepEqual(await settings.evaluate(() => fixture.settings.entryQuickActions), ["copy", "edit", "remark", "star", "paste"]);
  await settings.close();
  await page.close();
  results.push("Settings reorder, hide, reload and restore entry actions");
}

async function verifyHistoryTools() {
  const page = await openPage("main", 320);
  const card = (id) => page.locator('.entry-card[data-id="' + id + '"]');
  await card(160).waitFor();
  await page.evaluate(() => {
    fixture.history[0].isManual = true;
    fixture.history[2].entryType = "Image";
    fixture.history[2].imagePath = "fixture.png";
    fixture.emit("history-refresh", null);
  });
  await page.getByRole("button", { name: "批量", exact: true }).click();
  const bar = page.getByRole("group", { name: "批量操作" });
  assert.equal(await bar.getByRole("button").count(), 0);
  const emptyBar = await bar.boundingBox();
  assert.ok(emptyBar && emptyBar.x >= -0.5 && emptyBar.x + emptyBar.width <= 320.5,
    `320px batch bar exceeds viewport: ${JSON.stringify(emptyBar)}`);
  await bar.getByRole("checkbox", { name: "选择已加载" }).check();
  await bar.getByRole("checkbox", { name: "取消全选" }).uncheck();
  await page.getByRole("checkbox", { name: "选择条目 159" }).check();
  await page.getByRole("checkbox", { name: "选择条目 160" }).check();
  const selectedBar = await bar.boundingBox();
  assert.ok(selectedBar && selectedBar.x >= -0.5 && selectedBar.x + selectedBar.width <= 320.5,
    `320px selected batch bar exceeds viewport: ${JSON.stringify(selectedBar)}`);
  assert.equal(emptyBar.height, selectedBar.height);
  assert.ok(selectedBar.height <= 30);
  const actions = await bar.getByRole("button").evaluateAll(buttons => buttons.map(button => {
    const { left, top, right, bottom } = button.getBoundingClientRect();
    return { left, top, right, bottom };
  }));
  assert.equal(actions.length, 3);
  assert.ok(actions.every(action => action.top === actions[0].top
    && action.left >= selectedBar.x - 0.5
    && action.right <= selectedBar.x + selectedBar.width + 0.5
    && action.bottom <= selectedBar.y + selectedBar.height + 0.5),
  `320px batch actions should stay on one row inside the bar: ${JSON.stringify(actions)}`);
  assert.ok(actions.every((action, index) => index === 0 || action.left >= actions[index - 1].right - 0.5),
    "320px batch actions should not overlap");
  await page.getByRole("button", { name: "比较", exact: true }).click();
  const comparison = page.getByRole("dialog", { name: "文本比较" });
  await comparison.getByRole("radio", { name: "原文 1" }).press("Space");
  assert.equal(await comparison.getByRole("textbox").inputValue(), "history-159 sample");
  await page.keyboard.press("Escape");
  await comparison.waitFor({ state: "hidden" });
  await page.getByRole("button", { name: "合并复制" }).click();
  assert.match(await page.evaluate(() => fixture.calls.filter((call) => call.cmd === "smart_exec").at(-1).args.action.arg), /^history-159 sample\s+history-160 sample$/);
  await page.getByRole("button", { name: "批量删除" }).click();
  await card(159).waitFor({ state: "detached" });
  await card(160).waitFor({ state: "detached" });
  await page.getByRole("button", { name: "撤销", exact: true }).click();
  await card(160).waitFor();
  await card(159).waitFor();
  await page.getByRole("button", { name: "批量", exact: true, pressed: true }).click();
  await bar.waitFor({ state: "hidden" });
  await card(159).click();
  await page.keyboard.press("Control+Shift+V");
  await page.keyboard.press("Alt+1");
  assert.deepEqual(await page.evaluate(() => fixture.calls.filter((call) => call.cmd === "paste_item").map(({args}) => [args.id, !!args.plainText])), [[159,true],[160,false]]);
  await card(158).click({ button: "right" });
  await page.getByRole("menuitem", { name: "提取文本", exact: true }).click();
  const ocr = page.getByRole("dialog", { name: "OCR 识别结果" });
  await ocr.locator(".ocr-layer").getByText("OCR fixture result").waitFor();
  await ocr.getByText("纯文本").click();
  assert.equal(await ocr.locator(".entry-ocr-result").textContent(), "OCR fixture result");
  await ocr.getByText("原图定位").click();
  await ocr.locator(".ocr-layer").waitFor();
  await ocr.getByRole("button", { name: /^关\s*闭$/ }).click();
  await ocr.waitFor({ state: "hidden" });
  await page.evaluate(() => { fixture.searchError = "模拟读取失败"; });
  await page.keyboard.press("Control+f");
  const search = page.getByRole("textbox", { name: "搜索剪贴板历史" });
  await search.fill("history-159");
  await page.getByText("搜索失败", { exact: true }).waitFor();
  assert.equal(await page.locator('.entry-card[data-id]').count(), 0);
  await page.evaluate(() => { fixture.searchError = null; });
  await page.getByRole("button", { name: "重试" }).click();
  await card(159).waitFor();
  assert.equal(await page.locator('.entry-card[data-id]').count(), 1);
  await page.close();
  results.push("Failed searches, batch comparison and merge order, delete/undo, plain-text and numbered paste, and image OCR entry point");
}

async function verifyFileActions() {
  const toast = await openPage("toast", 360);
  await toast.setViewportSize({ width: 360, height: 132 });
  await toast.waitForFunction(() => [...fixture.listeners.values()].some(l => l.event === "smart-action"));
  const file = (name) => {
    const arg = "D:\\资料\\" + name;
    return { kind: "local_file", title: "打开所在位置 · " + name, subtitle: arg + " (2.4 MB)",
      primary: { kind: "locate_path", arg }, secondary: { kind: "open_file", arg } };
  };
  const open = toast.getByRole("button", { name: "打开文件" });
  for (const [index, [name, icon]] of [["项目说明.PDF", "file-pdf"], ["预算.xlsx", "file-spreadsheet"], ["README", "file"]].entries()) {
    await toast.evaluate(payload => fixture.emit("smart-action", payload), { ...file(name), toastRevision: index + 1 });
    await open.locator(".lucide-" + icon).waitFor();
    assert.equal(await toast.locator(".link-toast-primary .lucide-folder-open").count(), 1);
  }
  await open.click();
  assert.deepEqual(await toast.evaluate(() => fixture.calls.find(c => c.cmd === "smart_exec").args.action), file("README").secondary);
  await toast.close();

  const history = await openPage();
  await history.evaluate(action => { fixture.smartActions[fixture.history[0].text] = action; }, file("项目说明.pdf"));
  await history.locator('.entry-card[data-id="160"]').click({ button: "right" });
  await history.getByRole("menuitem", { name: "打开文件" }).locator(".lucide-file-pdf").waitFor();
  assert.equal(await history.getByRole("menuitem", { name: "打开所在位置" }).locator(".lucide-folder-open").count(), 1);
  await history.close();
  results.push("File actions show type-specific icons and a generic fallback, with separate folder and open actions");
}

async function verifyLinkBrowsers() {
  const page = await openPage("toast", 360);
  await page.setViewportSize({ width: 360, height: 132 });
  await page.waitForFunction(() => [...fixture.listeners.values()].some((listener) => listener.event === "smart-action"));
  const show = (revision, kind = "url") => page.evaluate(([toastRevision, kind]) => {
    fixture.emit("smart-action", { kind, toastRevision, title: "访问 example.org",
      subtitle: "https://example.org/" + "article/".repeat(20),
      primary: { kind: kind === "url" ? "open_url" : "open_path", arg: "https://example.org/" } });
  }, [revision, kind]);
  await show(1, "local_folder");
  await page.getByText("打开所在位置").waitFor();
  assert.equal(await page.evaluate(() => fixture.calls.some(c => c.cmd === "list_link_browsers")), false);
  await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 32;
    canvas.getContext("2d").fillRect(0, 0, 32, 32);
    fixture.browsers = ["Edge", "Firefox", "Chrome", "Quark", "A", "B", "C", "D", "E"].map((name, i) =>
      ({ id: "client-" + i, name, isDefault: i === 0, icon: i === 1 ? null : canvas.toDataURL() }));
  });
  await show(2);
  const icons = page.getByRole("group", { name: "选择浏览器" });
  await icons.waitFor();
  await icons.hover();
  assert.equal(await icons.getByRole("button").count(), 9);
  assert.equal(await icons.locator("img").count(), 8);
  assert.ok(await icons.getByRole("button", { name: "使用 Edge 打开（默认）" }).isVisible());
  assert.ok(await icons.evaluate(el => el.scrollWidth > el.clientWidth && el.scrollHeight === el.clientHeight));
  const primary = page.getByRole("button", { name: "打开链接", exact: true });
  const box = await primary.boundingBox();
  assert.ok(box.width >= 95 && box.x + box.width <= 360 && box.y + box.height < 132);
  await page.evaluate(() => { fixture.browserError = "浏览器已不可用"; });
  await icons.getByRole("button", { name: "使用 Firefox 打开" }).click();
  await page.getByRole("alert").getByText(/浏览器已不可用/).waitFor();
  assert.ok(await primary.isEnabled());
  await page.evaluate(() => { fixture.browserError = null; });
  await icons.getByRole("button", { name: "使用 E 打开", exact: true }).click();
  await icons.waitFor({ state: "hidden" });
  assert.deepEqual(await page.evaluate(() => fixture.calls.filter(c => c.cmd === "open_link_in_browser").map(c => c.args)),
    [{ browserId: "client-1", revision: 2 }, { browserId: "client-8", revision: 2 }]);
  assert.equal(await page.evaluate(() => fixture.calls.filter(c => c.cmd === "hide_toast").length), 1);
  await show(3, "local_folder");
  await page.getByText("打开所在位置").waitFor();
  assert.equal(await icons.count(), 0);
  await page.close();
  results.push("Browser choices stay in one row on web links only, keep the default action and handle launch errors");
}

async function verifyToastReplacement() {
  const page = await openPage("toast", 360);
  await page.waitForFunction(() => [...fixture.listeners.values()].some((listener) => listener.event === "smart-action"));
  const announce = (revision) => page.evaluate((revision) => {
    fixture.emit("smart-action", { kind: "url", toastRevision: revision, title: "链接 " + revision,
      subtitle: "https://example.test/", primary: { kind: "open_url", arg: "https://example.test/" } });
  }, revision);
  await announce(1);
  await page.getByText("链接 1", { exact: true }).hover();
  await page.evaluate(() => { fixture.delaySmartExec = true; });
  await page.getByRole("button", { name: "打开链接" }).click();
  await page.waitForFunction(() => !!fixture.finishSmartExec);
  await announce(2);
  await page.evaluate(() => {
    fixture.finishSmartExec();
    fixture.delaySmartExec = false;
    window.dispatchEvent(new CustomEvent("nexclip-toast-durations-changed", { detail: { url: 1 } }));
  });
  await page.waitForTimeout(1250);
  assert.ok(await page.getByText("链接 2", { exact: true }).isVisible());
  assert.equal(await page.evaluate(() => fixture.calls.filter((call) => call.cmd === "hide_toast").length), 0);
  await page.locator('.link-toast').dispatchEvent('mouseout', { relatedTarget: null });
  await page.waitForFunction(() => fixture.calls.some((call) => call.cmd === "hide_toast" && call.args.revision === 2));
  await page.close();
  results.push("A hovered replacement toast pauses, survives the old action finishing, and closes with its own revision after the configured duration");
}

async function verifySettingsEdits() {
  const page = await openPage("settings", 760);
  await page.getByRole("menuitem", { name: "剪贴板", exact: true }).click();
  const writes = () => page.evaluate(() => fixture.calls.filter((call) => call.cmd === "settings_set").map((call) => call.args.patch));
  for (const [label, field, value] of [["历史条数上限", "maxHistory", "100"], ["历史保留天数", "retentionDays", "30"]]) {
    const row = page.locator('.settings-row').filter({ has: page.getByText(label, { exact: true }) });
    const input = row.getByRole("spinbutton");
    const before = await writes();
    await input.fill("");
    await input.pressSequentially(value);
    await input.press("Tab");
    assert.deepEqual(await writes(), before);
    await row.getByRole("button", { name: /^应\s*用$/ }).click();
    const dialog = page.getByRole("dialog", { name: "确认缩减历史保留范围" });
    await dialog.getByRole("button", { name: "清理 17 条" }).waitFor();
    assert.deepEqual(await writes(), before);
    await dialog.getByRole("button", { name: /^取\s*消$/ }).click();
    await dialog.waitFor({ state: "hidden" });
    assert.deepEqual(await writes(), before);
    await row.getByRole("button", { name: /^应\s*用$/ }).click();
    await dialog.getByRole("button", { name: "清理 17 条" }).click();
    await dialog.waitFor({ state: "hidden" });
    assert.deepEqual(await writes(), [...before, { [field]: Number(value) }]);
  }
  await page.getByRole("menuitem", { name: "截图", exact: true }).click();
  const row = page.locator('.settings-row').filter({ has: page.getByText("截图(选区)", { exact: true }) });
  const recorder = row.getByRole("textbox");
  await recorder.click();
  await recorder.press("F7");
  assert.equal(await recorder.inputValue(), "F7");
  await page.evaluate(() => { fixture.settingsError = "快捷键已被占用"; });
  await recorder.click();
  await recorder.press("F8");
  await page.getByText("快捷键已被占用", { exact: true }).waitFor();
  assert.equal(await recorder.inputValue(), "F7");
  await page.evaluate(() => { fixture.settingsError = null; });
  await row.getByRole("button", { name: "恢复默认快捷键 F1" }).click();
  assert.equal(await recorder.inputValue(), "F1");
  const annotation = page.locator(".settings-row").filter({ has: page.getByText("全局批注", { exact: true }) });
  const shortcut = annotation.getByRole("textbox");
  await shortcut.click();
  await shortcut.press("Control+Shift+F9");
  assert.equal(await shortcut.inputValue(), "Ctrl+Shift+F9");
  assert.deepEqual((await writes()).at(-1), { hotkeyAnnotation: "Ctrl+Shift+F9" });
  await annotation.getByRole("button", { name: "恢复默认快捷键 Ctrl+Alt+D" }).click();
  assert.equal(await shortcut.inputValue(), "Ctrl+Alt+D");
  await page.close();
  results.push("Capacity and retention wait for Apply and cleanup confirmation, while recording, rejection and reset update shortcuts immediately");
}

async function verifyRemoteClipboard() {
  const page = await openPage("settings", 700);
  await page.getByText("剪贴板", { exact: true }).click();
  const clientRow = (name) => page.locator(".settings-row").filter({ has: page.getByText(name, { exact: true }) });
  const launch = (name) => page.getByRole("button", { name: "受限启动 " + name, exact: true });
  const uu = clientRow("UU 远程");
  const toggle = (name) => page.getByRole("switch", { name: "禁用 " + name + " 的本机剪贴板", exact: true });
  const refresh = (name) => page.getByRole("button", { name: "刷新 " + name + " 客户端状态", exact: true });
  const launches = () => page.evaluate(() => fixture.calls.filter(({ cmd }) => cmd === "launch_remote_client")
    .map(({ args }) => args));
  const follow = page.getByRole("switch", { name: "UU 远程跟随 NexClip 启动", exact: true });
  const group = page.locator(".settings-group").filter({ has: uu });
  await group.getByRole("switch", { name: "UU 远程跟随 NexClip 启动", exact: true }).waitFor();
  await group.getByText(/后台受限启动 UU，隔离失败则取消启动/).waitFor();
  assert.equal(await group.getByText("禁用本机剪贴板", { exact: true }).count(), 1);
  await uu.getByText(/未找到主控端/).waitFor();
  await page.getByText("过滤剪贴板来源", { exact: true }).waitFor();
  assert.equal(await page.getByText(/向日葵|ToDesk/).count(), 0);
  assert.equal(await follow.isChecked(), false);
  await follow.click();
  assert.equal(await follow.isChecked(), true);
  assert.deepEqual(await page.evaluate(() => fixture.calls.filter(c => c.cmd === "settings_set").map(c => c.args.patch)),
    [{ uuFollowStartup: true }]);
  assert.deepEqual(await launches(), []);
  await page.locator(".settings-group").filter({ has: follow }).screenshot({ path: ".zcode/ui-regression/uu-follow-startup.png" });
  assert.ok(await refresh("UU 远程").isEnabled());
  await page.evaluate(() => { fixture.remoteStatus.uu = "running"; window.dispatchEvent(new Event("focus")); });
  await uu.getByText(/暂时读不到/).waitFor();
  assert.equal(await launch("UU 远程").count(), 0);
  assert.deepEqual(await launches(), []);
  await page.evaluate(() => {
    fixture.remoteStatus.uu = "ready";
    window.dispatchEvent(new Event("focus"));
  });
  await launch("UU 远程").waitFor();
  await uu.getByText(/无法确认剪贴板隔离时会取消启动/).waitFor();
  await page.evaluate(() => { fixture.remoteStatus.uu = "running"; });
  await launch("UU 远程").click();
  await uu.getByText(/暂时读不到/).waitFor();
  assert.equal(await toggle("UU 远程").isChecked(), true);
  assert.deepEqual(await launches(), [{ client: "uu" }]);
  await page.evaluate(() => { fixture.remoteStatus.uu = "ready"; });
  await page.getByText("通用", { exact: true }).click();
  await page.getByText("剪贴板", { exact: true }).click();
  await launch("UU 远程").waitFor();
  assert.equal(await follow.isChecked(), true);
  await follow.click();
  assert.equal(await page.evaluate(() => fixture.settings.uuFollowStartup), false);
  assert.deepEqual(await launches(), [{ client: "uu" }]);
  results.push("UU follow startup is opt-in, saves independently of clipboard isolation and never launches on toggle");
  await group.screenshot({ path: ".zcode/ui-regression/remote-switches.png" });
  await page.evaluate(() => { fixture.remoteError.uu = "剪贴板权限自检失败，已取消启动"; });
  await launch("UU 远程").click();
  await uu.getByText(/自检失败/).waitFor();
  await page.evaluate(() => { fixture.remoteError.uu = null; });
  await launch("UU 远程").click();
  await uu.getByText(/正在验证剪贴板权限/).waitFor();
  assert.ok(await launch("UU 远程").isDisabled());
  assert.ok(await refresh("UU 远程").isDisabled());
  assert.ok(await toggle("UU 远程").isDisabled());
  await page.evaluate(() => { window.dispatchEvent(new Event("focus")); fixture.completeLaunch.uu(); });
  await uu.getByText(/已确认：主控端无本机剪贴板访问权限/).waitFor();
  await toggle("UU 远程").click();
  await uu.getByText(/本次仍受限/).waitFor();
  assert.deepEqual(await page.evaluate(() => fixture.settings.remoteClipboardIsolation), { uu: false });
  await page.evaluate(() => { fixture.remoteStatus.uu = "ready"; fixture.emit("remote-clipboard-changed", "uu"); });
  await uu.getByRole("button", { name: "普通启动 UU 远程" }).click();
  await uu.getByText(/正在启动主控端/).waitFor();
  await page.evaluate(() => fixture.completeLaunch.uu());
  await uu.getByText(/主控端有本机剪贴板访问权限/).waitFor();
  assert.equal(await uu.getByText(/隔离未生效/).count(), 0);
  await toggle("UU 远程").click();
  await uu.getByText(/隔离未生效/).waitFor();
  assert.deepEqual(await launches(), Array.from({ length: 4 }, () => ({ client: "uu" })));
  results.push("UU only: failed self-test, restricted retry, normal launch and saved preferences");

  await page.evaluate(() => {
    fixture.remoteStatus.uu = "ready";
    fixture.emit("remote-clipboard-changed", "todesk");
  });
  assert.equal(await launch("UU 远程").count(), 0);
  await page.evaluate(() => fixture.emit("remote-clipboard-changed", "uu"));
  await page.evaluate(() => { fixture.remoteHandoff.uu = "unrestricted"; });
  await launch("UU 远程").click();
  await page.evaluate(() => fixture.completeLaunch.uu());
  await uu.getByText(/隔离未生效：主控端仍有本机剪贴板访问权限/).waitFor();
  await uu.getByText(/从 UU 托盘退出/).waitFor();
  assert.equal(await launch("UU 远程").count(), 0);
  assert.equal(await uu.getByText(/已确认/).count(), 0);
  const beforeRefresh = await launches();
  await page.mouse.move(0, 0);
  await group.screenshot({ path: ".zcode/ui-regression/remote-permissions.png" });
  await page.evaluate(() => { fixture.remoteStatus.uu = "running"; });
  await refresh("UU 远程").click();
  await uu.getByText(/暂时读不到/).waitFor();
  assert.equal(await uu.getByText(/隔离未生效/).count(), 0);
  results.push("UU distinguishes full access and unknown status after handoff");
  await page.evaluate(() => {
    fixture.remoteQueryError.uu = "检查主控端运行状态失败";
  });
  await refresh("UU 远程").click();
  await uu.getByText(/检查主控端运行状态失败/).waitFor();
  await page.evaluate(() => { fixture.remoteQueryError.uu = null; fixture.remoteStatus.uu = "restricted"; });
  await refresh("UU 远程").click();
  await uu.getByText(/已确认：主控端无本机剪贴板访问权限/).waitFor();
  assert.equal(await uu.getByText(/检查主控端运行状态失败/).count(), 0);
  await page.mouse.move(0, 0);
  await group.screenshot({ path: ".zcode/ui-regression/remote-refresh.png" });
  await page.evaluate(() => { fixture.remoteStatus.uu = "ready"; delete fixture.remoteHandoff.uu; });
  await refresh("UU 远程").click();
  await launch("UU 远程").waitFor();
  assert.deepEqual(await launches(), beforeRefresh);
  results.push("UU manual refresh rechecks permissions and clears stale errors without relaunching or refreshing other rows");
  await launch("UU 远程").click();
  await page.evaluate(() => fixture.completeLaunch.uu());
  await uu.getByText(/已确认：主控端无本机剪贴板访问权限/).waitFor();
  assert.deepEqual(await page.evaluate(() => fixture.settings.remoteClipboardIsolation), { uu: true });
  assert.equal(await page.evaluate(() => fixture.calls.filter(({ cmd }) => cmd === "settings_set").length), 4);
  assert.deepEqual(await page.evaluate(() => [...new Set(fixture.calls
    .filter(({ cmd }) => cmd === "remote_clipboard_status").map(({ args }) => args.client))]), ["uu"]);
  await page.close();
  results.push("Only UU status is queried and retired client events are ignored");
}

async function verifyHistoryWithoutFilters() {
  const page = await openPage("main", 320);
  await page.locator('.entry-card[data-id="160"]').waitFor();
  for (const width of [320, 460]) {
    await page.setViewportSize({ width, height: 560 });
    assert.equal(await page.getByRole("button", { name: "筛选", exact: true }).count(), 0);
    assert.equal(await page.getByRole("group", { name: "历史筛选条件" }).count(), 0);
    assert.ok(await page.getByRole("button", { name: "批量", exact: true }).isVisible());
  }
  assert.ok(await page.evaluate(() => fixture.calls.filter(c => c.cmd === "history_query").every(c => !("filters" in c.args))));
  await page.waitForFunction(() => fixture.calls.some(c => c.cmd === "main_ui_save" && !("filters" in c.args.view)));
  assert.equal(await page.evaluate(() => fixture.calls.filter(c => c.cmd === "history_filter_options").length), 0);

  const search = page.getByRole("textbox", { name: "搜索剪贴板历史" });
  await search.fill("history-159");
  await page.locator('.entry-card[data-id="159"]').waitFor();
  await page.waitForFunction(() => fixture.calls.filter(c => c.cmd === "history_query").at(-1)?.args.search === "history-159");
  assert.ok(await page.evaluate(() => !("filters" in fixture.calls.filter(c => c.cmd === "history_query").at(-1).args)));
  await search.fill("");
  await page.locator('.entry-card[data-id="160"]').waitFor();

  await page.locator('.ant-segmented-item').nth(1).click();
  await page.waitForFunction(() => fixture.calls.filter(c => c.cmd === "history_query").at(-1)?.args.entryType === "Text");
  assert.ok(await page.evaluate(() => !("filters" in fixture.calls.filter(c => c.cmd === "history_query").at(-1).args)));
  const batch = page.getByRole("button", { name: "批量", exact: true });
  await batch.click();
  assert.equal(await batch.getAttribute("aria-pressed"), "true");
  await page.getByRole("group", { name: "批量操作" }).waitFor();
  await batch.click();
  await page.getByRole("group", { name: "批量操作" }).waitFor({ state: "hidden" });
  await page.close();
  results.push("Legacy filters are ignored on restore and removed on save; search, categories and batch remain available");
}

async function verifyCategoryTabPositions() {
  const page = await openPage("main", 420);
  await page.locator(".cat-seg .ant-segmented-item").first().waitFor();
  const positions = async () => page.locator(".cat-seg .ant-segmented-item").evaluateAll(items =>
    items.map(item => {
      const rect = item.getBoundingClientRect();
      return { x: rect.x, width: rect.width };
    }));
  const beforeBar = await page.locator(".history-category-bar").boundingBox();
  const beforeSegment = await page.locator(".cat-seg").boundingBox();
  const before = await positions();
  await chatTab(page).click();
  await page.waitForFunction(() => document.querySelectorAll(".chat-scroll").length > 0);
  const during = await positions();
  const duringBar = await page.locator(".history-category-bar").boundingBox();
  const duringSegment = await page.locator(".cat-seg").boundingBox();
  assert.equal(duringBar.height, beforeBar.height);
  assert.equal(duringSegment.y, beforeSegment.y);
  assert.equal(during.length, before.length);
  for (let index = 0; index < before.length; index++) {
    assert.ok(Math.abs(during[index].x - before[index].x) <= 1,
      `category ${index} shifted horizontally by ${during[index].x - before[index].x}px`);
    assert.ok(Math.abs(during[index].width - before[index].width) <= 1,
      `category ${index} changed width`);
  }
  await page.close();
  results.push("Category tab positions stay fixed when switching to transfer");
}

async function verifyHistoryRefreshKeepsScroll() {
  const page = await openPage("main", 420, false);
  const list = page.locator(".scroll-area").first();
  await page.locator('.entry-card[data-id="160"]').waitFor();
  await page.waitForTimeout(350);
  await page.mouse.move(200, 300);
  await page.mouse.wheel(0, 540);
  await page.waitForTimeout(100);
  const anchor = await list.locator(".entry-card").first().evaluate(element => ({
    id: element.dataset.id,
    top: element.getBoundingClientRect().top,
  }));
  assert.ok(Number(anchor.id) < 160, "fixture should have scrolled down the history list");
  const beforeQueries = await page.evaluate(() => fixture.calls.filter(c => c.cmd === "history_query").length);
  await page.evaluate(() => fixture.emit("clipboard-changed", null));
  await page.waitForFunction(before => fixture.calls.filter(c => c.cmd === "history_query").length > before, beforeQueries);
  await page.waitForTimeout(80);
  const after = await list.locator('.entry-card[data-id="' + anchor.id + '"]')
    .evaluate(element => element.getBoundingClientRect().top);
  assert.ok(Math.abs(after - anchor.top) <= 3, "history refresh moved the visible row");
  await page.close();
  results.push("Clipboard updates preserve the visible history position even when reopen-scroll is disabled");
}

async function verifyScreenshotResolution() {
  const page = await openPage("settings", 820);
  page.setDefaultTimeout(6000);
  await page.getByRole("menuitem", { name: "截图", exact: true }).click();
  const row = page.locator(".settings-row").filter({ hasText: "截图输出分辨率" });
  const select = async (name) => {
    await row.locator(".ant-select").click();
    await page.locator(".ant-select-item-option").filter({ hasText: name }).click();
  };
  await row.getByText("原始分辨率", { exact: true }).waitFor();
  await select("1920 px");
  await page.waitForFunction(() => fixture.settings.captureOptions?.outputMaxEdge === 1920);
  await select("自定义");
  const dialog = page.getByRole("dialog", { name: "自定义截图分辨率" });
  const apply = dialog.getByRole("button", { name: /^应\s*用$/ });
  await dialog.getByRole("spinbutton").fill("0");
  assert.ok(await apply.isDisabled());
  await dialog.getByRole("spinbutton").fill("1536");
  await apply.click();
  await page.waitForFunction(() => fixture.settings.captureOptions.outputMaxEdge === 1536);
  await page.locator(".settings-row").filter({ hasText: "截取鼠标指针" }).getByRole("switch").click();
  await page.waitForFunction(() => fixture.settings.captureOptions.cursor);
  await page.getByRole("menuitem", { name: "通用", exact: true }).click();
  await page.getByRole("menuitem", { name: "截图", exact: true }).click();
  await row.getByText("自定义 · 1536 px").waitFor();
  await select("原始分辨率");
  await page.waitForFunction(() => fixture.settings.captureOptions.outputMaxEdge === 0);
  assert.ok(await page.evaluate(() => fixture.settings.captureOptions.cursor));
  await page.close();
  results.push("Screenshot resolution presets, custom size validation, option persistence and native reset");
}

async function verifyUpdates() {
  const page = await openPage("settings", 860);
  page.setDefaultTimeout(7000);
  const toggle = title => page.locator(".settings-row").filter({ hasText: title }).getByRole("switch");
  const about = page.getByRole("menuitem", { name: /^关于/ });
  const install = page.getByRole("button", { name: "立即更新并重启" });
  await toggle("空闲时自动安装").click();
  await page.waitForFunction(() => !fixture.settings.autoInstallUpdate);
  await toggle("自动检查并下载更新").click();
  await toggle("空闲时自动安装").waitFor({ state: "hidden" });
  await toggle("自动检查并下载更新").click();
  await toggle("空闲时自动安装").click();
  await about.click();
  await page.waitForFunction(() => fixture.calls.some(c => c.cmd === "update_download_state"));
  await page.evaluate(() => {
    fixture.release = { success: true, hasUpdate: true, currentVersion: "2.0.8.3", latestVersion: "2.0.9", sha256: "abc", fileSize: 10 };
    fixture.emit("update-available", fixture.release);
    fixture.progress = (phase, changes = {}) => {
      fixture.download = { version: "2.0.9", sha256: "abc", phase, installedCopy: true, percent: 50, downloaded: 5, total: 10, ...changes };
      fixture.emit("update-download-progress", fixture.download);
    };
    fixture.progress("downloading");
  });
  await page.getByRole("button", { name: /取\s*消/ }).click();
  await page.evaluate(() => fixture.progress("cancelled"));
  await page.getByText("下载已取消").waitFor();
  await page.getByRole("button", { name: "下载更新" }).click();
  await page.evaluate(() => fixture.progress("ready", { sha256: "old" }));
  assert.equal(await install.count(), 0);
  await page.evaluate(() => fixture.progress("ready"));
  await page.getByText(/安装包已校验.*空闲 5 分钟/).waitFor();
  await page.getByRole("menuitem", { name: "通用" }).click();
  await about.click();
  await install.click();
  await page.evaluate(() => fixture.progress("ready", { installedCopy: false, directory: "C:/fixture/updates" }));
  await page.getByRole("button", { name: "打开下载目录" }).waitFor();
  assert.equal(await install.count(), 0);
  await page.evaluate(() => fixture.progress("installFailed", { error: "上次更新未完成" }));
  await page.getByRole("button", { name: "重试安装并重启" }).waitFor();
  await page.evaluate(() => fixture.progress("failed", { error: "安装包校验失败" }));
  await page.getByRole("button", { name: "重试下载" }).waitFor();
  assert.deepEqual(await page.evaluate(() => fixture.calls.filter(c =>
    ["cancel_update_download", "download_update", "run_update_installer"].includes(c.cmd))
    .map(c => [c.cmd, c.args?.version])), [
    ["cancel_update_download", undefined], ["download_update", "2.0.9"], ["run_update_installer", "2.0.9"],
  ]);
  await page.close();
  results.push("Update preferences, cancellation, version matching, ready state restoration and retry actions");
}

async function verifyAppIcons() {
  const check = async (icon, size) => {
    await icon.waitFor();
    const actual = await icon.evaluate(async img => {
      await img.decode();
      return [img.width, img.height, getComputedStyle(img).borderRadius];
    });
    assert.deepEqual(actual, [size, size, "25%"]);
  };
  const main = await openPage();
  await main.locator('.entry-card[data-id="160"]').waitFor();
  await main.evaluate(() => {
    Object.assign(fixture.history[0], { sourceAppIcon: "/app-icon.png", sourceAppName: "Test" });
    fixture.emit("clipboard-changed", null);
  });
  await check(main.locator('.entry-card[data-id="160"] img.app-icon'), 16);
  await main.close();

  const settings = await openPage("settings", 860);
  await settings.getByRole("menuitem", { name: "剪贴板", exact: true }).click();
  await settings.locator(".custom-filter-select").click();
  await check(settings.locator(".ant-select-dropdown img.app-icon"), 16);
  await settings.keyboard.press("Escape");
  await settings.getByRole("menuitem", { name: "关于", exact: true }).click();
  await check(settings.getByAltText("NexClip", { exact: true }), 72);
  await settings.close();
  results.push("Source, process list and About icons use the same corner radius");
}

async function verifyGlobalAnnotation() {
  const page = await openPage("annotation", 860);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  const bar = page.getByRole("toolbar", { name: "全局批注" });
  const button = name => bar.getByRole("button", { name, exact: true });
  await bar.waitFor();
  await page.waitForFunction(() => fixture.calls.some(c => c.cmd === "plugin:window|set_focus"));
  assert.equal(await page.evaluate(() => getComputedStyle(document.body).backgroundColor), "rgba(0, 0, 0, 0)");
  assert.equal(await page.evaluate(() => fixture.calls.some(c => c.cmd.startsWith("screenshot_"))), false);
  const row = bar.locator('[data-screenshot-part="annotation-toolbar-row"]');
  assert.deepEqual(await row.locator('button[aria-pressed]').evaluateAll(buttons => buttons.map(b => b.ariaLabel)),
    ["选择", "画笔", "直线", "箭头", "矩形", "椭圆", "文字", "高亮", "标号", "橡皮", "激光笔"]);
  const properties = bar.locator('[data-screenshot-part="annotation-property-panel"]');
  const drag = async (x, y, x2, y2) => {
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x2, y2, { steps: 10 });
    await page.mouse.up();
  };
  const ink = async () => page.locator(".konvajs-content canvas").last().evaluate(async canvas => {
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height).data
      .reduce((count, value, i) => count + (i % 4 === 3 && value > 0 ? 1 : 0), 0);
  });
  const sample = points => page.locator(".konvajs-content canvas").last().evaluate(async (canvas, points) => {
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const ctx = canvas.getContext("2d");
    return points.map(([x, y]) => [...ctx.getImageData(x, y, 1, 1).data]);
  }, points);
  await button("高亮").click();
  const highlight = bar.getByRole("combobox", { name: "高亮方式" });
  assert.equal(await highlight.textContent(), "手绘");
  await page.mouse.move(150, 200);
  await page.mouse.down();
  await page.mouse.move(300, 260, { steps: 5 });
  await page.mouse.move(450, 200, { steps: 5 });
  await page.mouse.up();
  const stroke = [[300, 260], [300, 200]];
  const alpha = async () => (await sample(stroke)).map(pixel => pixel[3]);
  const [opacity, gap] = await alpha();
  assert.ok(opacity > 0 && opacity < 255 && gap === 0, "freehand highlighting is translucent");
  await button("选择").click();
  await page.mouse.click(300, 260);
  await highlight.click();
  await page.getByRole("option", { name: "直线" }).click();
  await page.mouse.click(60, 340);
  assert.deepEqual(await alpha(), [0, opacity], "the selected highlight becomes a straight stroke");
  await button("标号").click();
  const nextNumber = () => page.locator(".konvajs-content").evaluate(canvas =>
    decodeURIComponent(getComputedStyle(canvas).cursor).match(/>(\d+)<\/text>/)?.[1]);
  assert.equal(await nextNumber(), "1");
  await page.mouse.click(200, 320);
  assert.equal(await nextNumber(), "2");
  await page.mouse.click(420, 320);
  assert.equal(await nextNumber(), "3");
  await button("选择").click();
  await drag(200, 320, 280, 380);
  await button("颜色 #0099ff").click();
  await page.mouse.click(60, 340);
  assert.deepEqual(await sample([[192, 320], [272, 380], [412, 320]]),
    [[0, 0, 0, 0], [0, 153, 255, 255], [255, 0, 0, 255]], "only the selected marker moves and changes color");
  await button("清空批注").click();
  assert.equal(await ink(), 0);
  results.push("Global highlights switch from freehand to straight and numbered markers can be moved and restyled");
  await button("直线").click();
  for (const y of [200, 300, 400]) await drag(150, y, 550, y);
  const original = await ink();
  await button("橡皮").click();
  const mode = bar.getByRole("combobox", { name: "擦除模式" });
  assert.equal(await mode.textContent(), "像素擦除");
  await button("擦除范围").click();
  const size = page.getByRole("slider", { name: "擦除范围" });
  await size.press("Home");
  await size.press("ArrowRight");
  assert.equal(await size.inputValue(), "8");
  await size.press("Escape");
  await page.mouse.click(250, 200);
  const partial = await ink();
  assert.ok(partial < original);
  const pixels = await sample([250, 252, 255, 350].map(x => [x, 200]));
  assert.deepEqual(pixels.map(pixel => pixel[3]), [0, 0, 255, 255], "a single click removes only pixels inside the eraser");
  await page.keyboard.press("Control+z");
  assert.equal(await ink(), original);
  await page.keyboard.press("Control+y");
  assert.equal(await ink(), partial);
  await mode.click();
  await page.getByRole("option", { name: "整笔擦除" }).click();
  assert.equal(await button("擦除范围").count(), 0);
  await page.mouse.click(250, 200);
  assert.equal(await ink(), partial, "an erased gap cannot be erased as a stroke");
  await page.mouse.move(350, 240);
  await page.mouse.down();
  await page.mouse.move(350, 470);
  await page.mouse.up();
  const remaining = await ink();
  assert.equal(remaining, partial - 2 * original / 3, "one fast swipe removes both crossed lines");
  await page.keyboard.press("Control+z");
  assert.equal(await ink(), partial);
  await page.keyboard.press("Control+y");
  assert.equal(await ink(), remaining);
  await page.mouse.click(350, 200);
  assert.equal(await ink(), 0);
  results.push("Global eraser switches between adjustable pixel cuts and whole strokes with one undo per gesture");
  assert.ok(await button("清空批注").isDisabled());
  await button("画笔").click();
  let count = 0;
  for (const [index, name] of ["画笔", "直线", "矩形", "椭圆", "箭头"].entries()) {
    if (index) await button(name).click();
    assert.equal(await button(name).getAttribute("aria-pressed"), "true");
    const x = 45 + 160 * index;
    if (name === "椭圆") await page.keyboard.down("Shift");
    await drag(x, 175, x + 115, 260);
    await page.keyboard.up("Shift");
    const next = await ink();
    assert.ok(next > count, name);
    count = next;
  }
  await button("选择").click();
  assert.equal(await button("选择").getAttribute("aria-pressed"), "true");
  assert.equal(await properties.count(), 0);
  await drag(410, 210, 432, 230);
  await bar.getByRole("slider", { name: "圆角" }).waitFor({ timeout: 2500 });
  await button("颜色 #0099ff").click();
  await drag(504, 282, 514, 302);
  await page.mouse.click(60, 340);
  assert.equal(await properties.count(), 0);
  count = await ink();
  const corners = await sample([175, 195, 300].map(y => [425, y]));
  assert.deepEqual(corners, [[0, 0, 0, 0], [0, 153, 255, 255], [0, 153, 255, 255]],
    "moving, recoloring and resizing the existing rectangle leaves no original stroke");
  await page.mouse.click(420, 230);
  assert.equal(await button("颜色 #0099ff").getAttribute("aria-pressed"), "true");
  await page.keyboard.press("Backspace");
  assert.ok(await ink() < count);
  await page.keyboard.press("Control+z");
  assert.equal(await ink(), count);
  results.push("Global selection moves, recolors, resizes and deletes a previously drawn rectangle");
  await button("清空批注").click();
  assert.equal(await ink(), 0);
  await page.keyboard.press("Control+z");
  assert.equal(await ink(), count);
  await page.keyboard.press("Control+Shift+z");
  assert.equal(await ink(), 0);
  await button("撤销 (Ctrl+Z)").click();
  await button("激光笔").click();
  await button("颜色 #0099ff").click();
  await page.evaluate(() => {
    document.body.style.background = "linear-gradient(to right, #fff 50%, #161b25 50%)";
  });
  await page.mouse.move(100, 390);
  await page.mouse.down();
  for (let i = 1; i <= 20; i++) {
    await page.mouse.move(100 + 33 * i, 390 - 40 * Math.sin(i * Math.PI / 10));
  }
  await page.mouse.up();
  const trail = page.locator("svg[data-laser-trail]");
  assert.ok(await trail.evaluate(svg => {
    const beams = [...svg.querySelectorAll('g polyline[stroke="#0099ff"]')];
    const cores = [...svg.querySelectorAll(':scope > polyline[stroke="#fff"]')];
    return beams.length > 0 && beams.length === cores.length && beams.every((beam, i) =>
      getComputedStyle(beam).filter.includes("drop-shadow")
      && parseFloat(getComputedStyle(cores[i]).strokeWidth) < parseFloat(getComputedStyle(beam).strokeWidth)
      && beam.points.length > 1 && beam.getAttribute("points") === cores[i].getAttribute("points"));
  }), "Laser segments have a colored glow and a narrower white core following the same path");
  await page.screenshot({ path: ".zcode/ui-regression/global-annotation.png" });
  await trail.locator("polyline").first().waitFor({ state: "detached" });
  assert.equal(await ink(), count);
  assert.equal(await button("重做 (Ctrl+Shift+Z)").isEnabled(), true);
  await button("文字").click();
  assert.ok(await properties.evaluate(el => el.scrollWidth <= el.clientWidth), "text controls fit without scrolling");
  await bar.getByRole("slider", { name: "字号" }).press("ArrowRight");
  await drag(160, 310, 530, 460);
  const input = page.getByRole("textbox", { name: "标注文字" });
  await input.waitFor({ timeout: 2500 });
  assert.equal(await input.evaluate(el => getComputedStyle(el).fontSize), "25px");
  await input.pressSequentially("draft");
  await input.press("Control+z");
  assert.equal(await input.inputValue(), "", "undo inside the input stays in the input");
  await input.fill("全局文字");
  await input.press("Shift+Enter");
  await input.pressSequentially("NexClip");
  await input.press("Enter");
  await button("画笔").click();
  const withText = await ink();
  assert.ok(withText > count);
  await page.mouse.dblclick(185, 326);
  await input.waitFor({ timeout: 2500 });
  assert.equal(await input.inputValue(), "全局文字\nNexClip");
  await input.fill("discard");
  await input.press("Escape");
  assert.equal(await input.count(), 0);
  assert.equal(await page.evaluate(() => fixture.calls.some(c => c.cmd === "plugin:window|close")), false);
  assert.equal(await ink(), withText);
  await page.keyboard.press("Control+z");
  assert.equal(await ink(), count);
  await page.keyboard.press("Control+y");
  assert.equal(await ink(), withText);
  await button("激光笔").click();
  await button("选择").click();
  await page.mouse.click(185, 326);
  assert.equal(await bar.getByRole("slider", { name: "字号" }).inputValue(), "25");
  await page.mouse.dblclick(185, 326);
  await input.fill("修改后的文字");
  await input.press("Enter");
  await page.mouse.click(60, 340);
  await page.mouse.dblclick(185, 326);
  assert.equal(await input.inputValue(), "修改后的文字");
  await input.press("Escape");
  results.push("Global text supports font size, multiline input, local undo, double-click editing, Esc and canvas undo/redo");
  await button("文字").click();
  const grip = await bar.getByTitle("拖动工具栏").boundingBox();
  await drag(grip.x + 5, grip.y + 5, 820, 550);
  const panel = await bar.locator('[data-screenshot-part="annotation-property-panel"]').boundingBox();
  assert.ok(panel.x + panel.width <= 860 && panel.y < (await bar.boundingBox()).y);
  await page.setViewportSize({ width: 500, height: 440 });
  await bar.locator('[data-layout-mode="scroll"]').waitFor();
  assert.ok(await row.evaluate(el => el.scrollWidth > el.clientWidth && el.clientHeight < 50));
  await page.setViewportSize({ width: 360, height: 440 });
  await button("高亮").click();
  assert.ok(await properties.evaluate(el => el.scrollWidth <= el.clientWidth), "highlight controls fit on narrow screens");
  await button("标号").click();
  const narrow = await bar.boundingBox();
  assert.ok(narrow.x >= 0 && narrow.x + narrow.width <= 360 && narrow.y + narrow.height <= 440);
  await button("退出批注 (Esc)").click();
  await page.waitForFunction(() => fixture.calls.some(c => c.cmd === "plugin:window|close"));
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => fixture.calls.filter(c => c.cmd === "plugin:window|close").length === 2);
  assert.deepEqual(errors, []);
  await page.close();
  results.push("Global annotation draws on a live overlay, undoes clear, fades laser trails, moves the toolbar and exits");
}

async function verifySyncPerformance() {
  const settings = await openPage("settings", 860);
  await settings.evaluate(() => Object.assign(fixture.settings, { pendingUploads: 5, failedUploads: 2 }));
  await settings.getByText("同步", { exact: true }).click();
  await settings.getByText("其中 2 条失败").waitFor();
  await settings.getByRole("status").filter({ hasText: "待上传 5 条" }).waitFor();
  const address = settings.getByLabel("服务器地址", { exact: true });
  const saves = () => settings.evaluate(() => fixture.calls
    .filter(c => c.cmd === "settings_set" && c.args.patch.serverUrl).map(c => c.args.patch.serverUrl));
  await address.fill("");
  await address.pressSequentially("https://example.org/");
  assert.deepEqual(await saves(), []);
  await address.press("Enter");
  await settings.waitForFunction(() => fixture.settings.serverUrl === "https://example.org");
  await address.fill("http://localhost:5033");
  await address.blur();
  await settings.waitForFunction(() => fixture.settings.serverUrl === "http://localhost:5033");
  await address.fill("https://discard.example");
  await address.press("Escape");
  await address.blur();
  assert.deepEqual(await saves(), ["https://example.org", "http://localhost:5033"]);
  await settings.close();
  results.push("Upload counts and server edits saved once on Enter or blur");

  const page = await openPage("main", 420, false);
  await page.getByText("history-160 sample").waitFor();
  await page.evaluate(() => {
    for (const i of [0, 1, 120]) Object.assign(fixture.history[i], {
      entryType: "Image", text: null, imageRef: "remote-" + i, imagePath: null,
    });
    fixture.emit("history-refresh", null);
  });
  const thumb = page.locator('img[alt="剪贴板图片"]');
  await thumb.nth(1).waitFor();
  const requests = cmd => page.evaluate(name => fixture.calls.filter(c => c.cmd === name).map(c => c.args.id), cmd);
  assert.deepEqual((await requests("history_thumbnail")).sort(), [159, 160]);
  assert.deepEqual(await requests("history_image_path"), []);
  await page.locator(".ant-image").filter({ has: page.locator('img[alt="剪贴板图片"]') }).first().click();
  await page.locator('.ant-image-preview-img[src$="#history_image_path"]').waitFor();
  assert.deepEqual(await requests("history_image_path"), [160]);
  await page.keyboard.press("ArrowRight");
  await page.waitForFunction(() => fixture.calls.some(c => c.cmd === "history_image_path" && c.args.id === 159));
  await page.close();
  results.push("Remote thumbnails in viewport, originals on preview and gallery navigation");
}

async function verifyAll() {
  await verifyPopupAnchor();
  await verifySyncPerformance();
  await verifyAppIcons();
  await verifyUpdates();
  await verifyScreenshotResolution();
  await verifyGlobalAnnotation();
  await verifyFileActions();
  await verifyLinkBrowsers();
  await verifyToastReplacement();
  await verifyHistoryTools();
  await verifyHistoryWithoutFilters();
  await verifyCategoryTabPositions();
  await verifyHistoryRefreshKeepsScroll();
  await verifySettingsEdits();
  await verifyQuickActions();
  await verifyRemoteClipboard();
  const page = await openPage();
  await page.locator('.entry-card').first().waitFor();
  await page.waitForTimeout(150);
  assert.equal(await count(page, "history-refresh"), 1);
  results.push("StrictMode history subscription cleanup");

  const scroll = page.locator('.scroll-area').first();
  const firstPageHeight = await scroll.evaluate((el) => el.scrollHeight);
  await scroll.evaluate((el) => { el.scrollTop = el.scrollHeight; });
  await page.waitForFunction((initial) => document.querySelector('.scroll-area').scrollHeight > initial * 1.5, firstPageHeight);
  assert.ok(await page.locator('.entry-card').count() < 50, "Only the visible history range and overscan should mount");
  await scroll.evaluate((el) => { el.scrollTop = 4200; });
  await page.waitForTimeout(150);
  const top = await scroll.evaluate((el) => el.scrollTop);
  await chatTab(page).click();
  await page.locator('.chat-scroll').waitFor();
  await page.waitForTimeout(750);
  await page.getByRole("button", { name: "清空聊天记录" }).hover();
  const clearTooltip = page.locator('.ant-tooltip').filter({ hasText: "清空聊天记录" }).last();
  await clearTooltip.waitFor();
  const tooltipBounds = await clearTooltip.boundingBox();
  const viewportWidth = await page.evaluate(() => window.innerWidth);
  assert.ok(tooltipBounds && tooltipBounds.x >= 0 && tooltipBounds.x + tooltipBounds.width <= viewportWidth,
    `clear-history tooltip exceeds the viewport: ${JSON.stringify(tooltipBounds)}`);
  await page.mouse.move(0, 0);
  const ids = await page.locator('[data-chat-id]').evaluateAll((nodes) => nodes.map((node) => node.dataset.chatId));
  assert.deepEqual(ids.slice(-3), ["t-28", "t-29", "t-30"]);
  const modal = page.getByRole("dialog", { name: "文件互传" });
  const historyFile = name => modal.locator(".file-transfer-history-item").filter({ hasText: name });
  const closeTransfer = async () => {
    await modal.locator(".ant-modal-close").click();
    await modal.waitFor({ state: "hidden" });
  };
  await page.locator(".chat-composer").getByRole("button", { name: "发送文件", exact: true }).click();
  const ownFile = historyFile("before-last.bin");
  await ownFile.getByText("发出", { exact: true }).waitFor();
  assert.match(await ownFile.innerText(), /\d{2}:\d{2}:\d{2}/);
  assert.equal(await ownFile.locator('svg.lucide-file').count(), 1, "unknown extension uses fallback icon");
  await closeTransfer();
  results.push("Chat keeps message order and file transfer history shows direction, timestamps and file type");

  const chatScroll = page.locator('.chat-scroll');
  assert.ok(await chatScroll.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop < 3));
  await chatScroll.evaluate((el) => new Promise((resolve) => {
    el.addEventListener("scroll", () => resolve(), { once: true });
    el.scrollTop = 0;
  }));
  await page.evaluate(() => {
    fixture.messages.push({ id: 31, text: "incoming", entryType: "Text", createdAt: Date.now(), isFromSelf: false });
    fixture.emit("clipboard-changed", null);
  });
  await page.locator('[data-chat-id="t-31"]').waitFor();
  await page.waitForTimeout(750);
  assert.equal(await chatScroll.evaluate((el) => el.scrollTop), 0);
  results.push("Initial bottom position and incoming messages preserve history position");

  await page.getByRole("button", { name: "Phone · 在线" }).click();
  await page.locator('.chat-composer textarea').fill("typed message");
  await page.locator('.chat-composer textarea').press("Enter");
  await page.locator('[data-chat-id="t-99"]').waitFor();
  assert.equal(await page.evaluate(() => fixture.calls.filter((call) => call.cmd === "paste_item").length), 0);
  results.push("Chat Enter sends without pasting history");

  await allTab(page).click();
  await page.waitForFunction((initial) => document.querySelector('.scroll-area')?.scrollHeight > initial * 1.5, firstPageHeight);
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
  const dropAndConfirm = async (path, before) => {
    await page.evaluate(p => fixture.emit("tauri://drag-drop", { paths: [p], position: { x: 0, y: 0 } }), path);
    await modal.locator(".file-transfer-modal-file").filter({ hasText: path.split("/").pop() }).waitFor();
    assert.equal(await page.evaluate(() => fixture.calls.filter(c => c.cmd === "sync_send_file").length), before);
    await modal.getByRole("button", { name: "发送文件", exact: true }).click();
    await historyFile(path.split("/").pop()).waitFor();
  };
  await dropAndConfirm("fixture.bin", 0);
  assert.equal(await page.evaluate(() => fixture.calls.filter((call) => call.cmd === "sync_send_file").length), 1);
  await ownFile.waitFor();
  await closeTransfer();
  results.push("Rapid chat remount keeps one drag listener, requires send confirmation and preserves file history");

  await page.getByRole("button", { name: "添加图片" }).click();
  await historyFile("photo.png").locator("svg.lucide-file-image").waitFor();
  assert.equal(await page.evaluate(() => fixture.calls.filter((call) => call.cmd === "sync_send_file").length), 2);
  results.push("Picked images upload as files and render the image type icon");
  await closeTransfer();

  await dropAndConfirm("C:/fixture/diagram.svg", 2);
  await historyFile("diagram.svg").locator("svg.lucide-file-svg").waitFor();
  assert.equal(await page.evaluate(() => fixture.calls.filter((call) => call.cmd === "sync_send_file").length), 3);
  await closeTransfer();
  results.push("Dropped files render their matching type icons");

  await page.screenshot({ path: new URL("chat-desktop.png", output).pathname.replace(/^\/(\w:)/, "$1") });
  await page.setViewportSize({ width: 320, height: 420 });
  await page.waitForTimeout(150);
  assert.ok(await page.locator('.chat-composer textarea').evaluate((el) => el.getBoundingClientRect().width > 25));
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
  await history.locator('.ant-segmented-item').nth(5).click();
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
  const repositoryUrl = "https://github.com/anywhere-labs/Agents-Anywhere";
  await github.evaluate((url) => {
    Object.assign(fixture.history[0], { text: url, isLink: true });
    fixture.smartActions[url] = { kind: "url", title: "访问 github.com", subtitle: url,
      primary: { kind: "open_url", arg: url }, secondary: null };
    fixture.emit("history-refresh", null);
  }, repositoryUrl);
  await github.getByText(repositoryUrl, { exact: true }).first().click({ button: "right" });
  const openRepository = github.getByRole("menuitem", { name: "在浏览器中打开", exact: true });
  await openRepository.waitFor();
  assert.equal(await github.getByRole("menuitem", { name: "复制克隆命令" }).count(), 0);
  await openRepository.click();
  assert.deepEqual(await github.evaluate(() => fixture.calls.filter(({ cmd }) => cmd === "smart_exec")
    .map(({ args }) => args.action)), [{ kind: "open_url", arg: repositoryUrl }]);
  await github.close();
  results.push("Repository addresses use the regular web link action");

  const previews = await openPage();
  await previews.locator('.entry-card').first().waitFor();
  await previews.evaluate(() => {
    fixture.history[0].text = "Long clipboard content ".repeat(30);
    fixture.history[5].text = "Lower row preview ".repeat(20);
    fixture.history[1].text = "first line\nsecond line";
    fixture.history[2].text = "Resizing content ".repeat(7);
    fixture.emit("history-refresh", null);
  });
  const shortPreview = previews.locator('.entry-card[data-id="157"] .entry-text-value');
  await shortPreview.hover();
  await previews.waitForTimeout(600);
  assert.equal(await previews.getByRole("tooltip").count(), 0);
  const longPreview = previews.locator('.entry-card[data-id="160"] .entry-text-value');
  await longPreview.click();
  await previews.getByRole("tooltip").getByText("Long clipboard content ".repeat(30), { exact: true }).waitFor();
  await previews.mouse.move(2, 2);
  await previews.getByRole("tooltip").waitFor({ state: "hidden" });
  const lowerCard = previews.locator('.entry-card[data-id="155"]');
  await lowerCard.locator('.entry-text-value').hover();
  await previews.getByRole("tooltip").getByText("Lower row preview ".repeat(20), { exact: true }).waitFor();
  await previews.waitForTimeout(250);
  assert.ok(await lowerCard.locator('.entry-quick-action').evaluateAll((buttons) => {
    return buttons.length === 5 && buttons.every((button) => {
      const { x, y, width, height } = button.getBoundingClientRect();
      return button.contains(document.elementFromPoint(x + width / 2, y + height / 2));
    });
  }), "The upward preview should leave every quick action clickable");
  await previews.mouse.move(2, 2);
  await previews.getByRole("tooltip").waitFor({ state: "hidden" });
  const multilinePreview = previews.locator('.entry-card[data-id="159"] .entry-text-value');
  assert.equal(await multilinePreview.textContent(), "first line…");
  await multilinePreview.hover();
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

  await sources.evaluate(() => { fixture.clipboardError = "系统剪贴板正被「UU 远程」占用"; });
  await sourceCard.click({ button: "right" });
  await sources.getByRole("menuitem", { name: "复制", exact: true }).click();
  await sources.getByText("复制失败，系统剪贴板正被「UU 远程」占用", { exact: true }).waitFor();
  await sourceCard.locator('.entry-text-value').dblclick();
  await sources.getByText("粘贴失败，系统剪贴板正被「UU 远程」占用", { exact: true }).waitFor();
  await sources.evaluate(() => { fixture.clipboardError = null; });
  results.push("The clipboard popup identifies the program blocking a copy or paste");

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
}

try {
  if (process.argv.includes("--popup-anchor")) await verifyPopupAnchor();
  else if (process.argv.includes("--sync-performance")) await verifySyncPerformance();
  else if (process.argv.includes("--file-actions")) await verifyFileActions();
  else if (process.argv.includes("--link-browsers")) {
    await verifyLinkBrowsers();
    await verifyToastReplacement();
  }
  else if (process.argv.includes("--remote-clipboard")) await verifyRemoteClipboard();
  else if (process.argv.includes("--app-icons")) await verifyAppIcons();
  else if (process.argv.includes("--updates")) await verifyUpdates();
  else if (process.argv.includes("--resolution")) await verifyScreenshotResolution();
  else if (process.argv.includes("--annotation")) {
    await verifyGlobalAnnotation();
    await verifySettingsEdits();
  }
  else await verifyAll();
  console.log(JSON.stringify({ passed: results.length, checks: results }, null, 2));
} finally {
  await browser.close();
}
