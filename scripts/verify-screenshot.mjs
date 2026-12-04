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

async function openPage(pending = null) {
  const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
  const requests = [];
  await page.route("**/fixture-frame-*.png", (route) => { requests.push(route); });
  await page.addInitScript((pending) => {
    const state = window.fixture = { calls: [], listeners: new Map(), callbacks: new Map(), next: 1, pending };
    window.__TAURI_INTERNALS__ = {
      metadata: { currentWindow: { label: "overlay-0" }, currentWebview: { label: "overlay-0" } },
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
    state.emit = (event, payload) => {
      for (const [id, listener] of state.listeners) {
        if (listener.event === event) state.callbacks.get(listener.handler)?.({ event, id, payload });
      }
    };
  }, pending);
  await page.goto(baseUrl);
  await page.waitForFunction(() => fixture.calls.some((call) => call.cmd === "screenshot_pending_start"));
  await page.waitForTimeout(120);
  return { page, requests };
}

const emit = (page, event, payload) => page.evaluate(({ event, payload }) => fixture.emit(event, payload), { event, payload });
const ready = (page) => page.evaluate(() => fixture.calls.filter((call) => call.cmd === "screenshot_overlay_ready").map((call) => call.args.revision));
const frame = (page) => page.locator('img[src*="fixture-frame-"]');

try {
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
