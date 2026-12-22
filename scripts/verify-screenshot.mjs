import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.NEXCLIP_PLAYWRIGHT || "playwright");
const baseUrl = process.env.NEXCLIP_TEST_URL || "http://127.0.0.1:1420";
const browser = await chromium.launch({ channel: "msedge", headless: true });
const results = [];
const pixel = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=", "base64");

const payload = (revision) => ({
  revision, monitorId: 0, frameUrl: `${baseUrl}/fixture-frame-${revision}.png`,
  frameWidth: 1, frameHeight: 1, monitorX: 0, monitorY: 0,
  monitorWidth: 800, monitorHeight: 600, scaleFactor: 1, windows: [],
});

async function openPage(pending = null, monitorId = 0) {
  const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
  const requests = [];
  await page.route("**/fixture-frame-*.png", (route) => { requests.push(route); });
  await page.addInitScript(({ pending, label }) => {
    const state = window.fixture = { calls: [], listeners: new Map(), callbacks: new Map(), next: 1, pending };
    window.__TAURI_INTERNALS__ = {
      metadata: { currentWindow: { label }, currentWebview: { label } },
      transformCallback(fn) { const id = state.next++; state.callbacks.set(id, fn); return id; },
      unregisterCallback(id) { state.callbacks.delete(id); },
      convertFileSrc(path) { return path; },
      async invoke(cmd, args = {}) {
        state.calls.push({ cmd, args });
        if (cmd === "plugin:event|listen") {
          await new Promise((resolve) => setTimeout(resolve, 40));
          const id = state.next++;
          state.listeners.set(id, args);
          return id;
        }
        if (cmd === "plugin:event|unlisten") { state.listeners.delete(args.eventId); return; }
        if (cmd === "settings_get") return { themeMode: "light", iconLibrary: "lucide", hotkeyScreenshot: "F1" };
        if (cmd === "screenshot_pending_start") {
          if (![...state.listeners.values()].some((item) => item.event === "screenshot:start")) {
            throw new Error("pending requested before the live listener was registered");
          }
          return state.pending;
        }
      },
    };
    window.__TAURI_EVENT_PLUGIN_INTERNALS__ = {
      unregisterListener(_event, id) { state.listeners.delete(id); },
    };
    state.emit = (event, payload, target) => {
      for (const [id, listener] of state.listeners) {
        // Tauri emit_to also reaches global (Any) listeners in other WebViews.
        if (target && listener.target.kind !== "Any" && listener.target.label !== target) continue;
        if (listener.event === event) state.callbacks.get(listener.handler)?.({ event, id, payload });
      }
    };
  }, { pending, label: `overlay-${monitorId}` });
  await page.goto(baseUrl);
  await page.waitForFunction(() => fixture.calls.some((call) => call.cmd === "screenshot_pending_start"));
  await page.waitForTimeout(120);
  return { page, requests };
}

const emit = (page, event, payload, target) => page.evaluate(
  (args) => fixture.emit(...args), [event, payload, target],
);
const ready = (page) => page.evaluate(() => fixture.calls.filter((call) => call.cmd === "screenshot_overlay_ready").map((call) => call.args.revision));
const frame = (page) => page.locator('img[src*="fixture-frame-"]');

try {
  const screens = await Promise.all([0, 1].map(async (id) => {
    const { page } = await openPage(null, id);
    const target = await page.evaluate(() =>
      [...fixture.listeners.values()].find((item) => item.event === "screenshot:start").target);
    assert.equal(target.label, `overlay-${id}`);
    await page.route("**/fixture-frame-*.png", (route) => route.fulfill({ contentType: "image/png", body: pixel }));
    return page;
  }));
  for (const [revision, order] of [[1, [0, 1]], [2, [1, 0]]]) {
    // A broadcast with a foreign frame must not consume the local revision.
    if (revision === 2) await emit(screens[1], "screenshot:start", payload(revision));
    for (const monitorId of order) {
      const start = {
        ...payload(revision), monitorId, monitorX: monitorId === 1 ? -1200 : 0,
        monitorWidth: monitorId === 1 ? 1200 : 800, monitorHeight: monitorId === 1 ? 900 : 600,
        scaleFactor: monitorId === 1 ? 1.5 : 1,
        frameUrl: `${baseUrl}/fixture-frame-${revision}-${monitorId}.png`,
      };
      await Promise.all(screens.map((page) => emit(page, "screenshot:start", start, `overlay-${monitorId}`)));
    }
    for (const [id, page] of screens.entries()) {
      await page.waitForFunction((rev) => fixture.calls.some((c) =>
        c.cmd === "screenshot_overlay_ready" && c.args.revision === rev), revision);
      const replies = await page.evaluate((rev) => fixture.calls.filter((c) =>
        c.cmd === "screenshot_overlay_ready" && c.args.revision === rev).map((c) => c.args.monitorId), revision);
      assert.deepEqual(replies, [id], `overlay-${id} must acknowledge only its own monitor`);
      assert.equal(await frame(page).getAttribute("src"), `${baseUrl}/fixture-frame-${revision}-${id}.png`);
      await emit(page, "screenshot:end", revision);
      await frame(page).waitFor({ state: "detached" });
    }
  }
  await Promise.all(screens.map((page) => page.close()));
  results.push("Two overlays acknowledge their own frames in either delivery order and reset together");

  {
    const { page } = await openPage();
    await page.route("**/fixture-frame-*.png", (route) => route.fulfill({ contentType: "image/png", body: pixel }));
    await emit(page, "screenshot:flash", { monitorId: 0, durationMs: 300, scaleFactor: 1 });
    await emit(page, "screenshot:start", payload(1));
    await frame(page).waitFor();
    await page.waitForTimeout(400);
    assert.equal(await frame(page).count(), 1, "a previous flash must not hide the new session");
    await emit(page, "scroll:progress", { done: true, aborted: false, rounds: 2, height: 900 });
    await emit(page, "screenshot:end", 1);
    await emit(page, "screenshot:start", payload(2));
    await page.waitForTimeout(900);
    assert.equal(await frame(page).count(), 1, "old scroll completion must not hide the new session");
    await page.close();
    results.push("Flash and scroll completion cannot reset a newer selection");
  }

  const { page } = await openPage(payload(1));
  await frame(page).waitFor();
  assert.equal(await page.getByText("截图初始化中…", { exact: false }).count(), 0);
  assert.equal(await page.evaluate(() => [...fixture.listeners.values()].filter((item) => item.event === "screenshot:start").length), 1);
  assert.equal(await page.evaluate(() => fixture.calls.filter((call) => call.cmd === "screenshot_pending_start").length), 1);
  results.push("Cold-start recovery waits for the live listener and survives StrictMode");

  await page.waitForFunction(() => fixture.calls.some((call) => call.cmd === "screenshot_overlay_ready"));
  assert.deepEqual(await ready(page), [1]);
  await emit(page, "screenshot:start", payload(1));
  await page.waitForTimeout(1400);
  assert.deepEqual(await ready(page), [1]);
  results.push("Slow frozen frame keeps the current payload and reports ready once");
  await page.close();

  const next = await openPage();
  await emit(next.page, "screenshot:start", payload(2));
  await frame(next.page).waitFor();
  await emit(next.page, "screenshot:end", 2);
  await next.page.waitForTimeout(1400);
  assert.deepEqual(await ready(next.page), []);
  assert.equal(await frame(next.page).count(), 0);
  results.push("Cancel clears the loading timer and does not resurrect the session");

  await emit(next.page, "screenshot:start", payload(3));
  await frame(next.page).waitFor();
  await emit(next.page, "screenshot:end", 2);
  assert.match(await frame(next.page).getAttribute("src"), /fixture-frame-3/);
  await emit(next.page, "screenshot:start", payload(2));
  assert.match(await frame(next.page).getAttribute("src"), /fixture-frame-3/);
  results.push("Late start and end events do not overwrite the next capture");

  await next.page.waitForTimeout(100);
  for (const route of next.requests) await route.fulfill({ contentType: "image/png", body: pixel });
  await next.page.waitForFunction(() => fixture.calls.some((call) => call.cmd === "screenshot_overlay_ready"));
  assert.deepEqual(await ready(next.page), [3]);
  await next.page.waitForTimeout(1400);
  assert.deepEqual(await ready(next.page), [3]);
  results.push("Old image completion is ignored and the current frame sends one acknowledgement");
  await next.page.close();

  const broken = await openPage();
  await emit(broken.page, "screenshot:start", payload(4));
  await frame(broken.page).waitFor();
  await broken.page.waitForTimeout(100);
  for (const route of broken.requests) await route.abort();
  await broken.page.getByText("冻结帧加载失败", { exact: false }).waitFor();
  assert.deepEqual(await ready(broken.page), [4]);
  assert.equal(await frame(broken.page).count(), 1);
  await broken.page.close();
  results.push("Image failure preserves an interactive current session and reports the error");

  console.log(`Passed ${results.length} screenshot regression groups:\n${results.map((item) => `- ${item}`).join("\n")}`);
} finally {
  await browser.close();
}
