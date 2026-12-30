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
        if (cmd === "settings_get") return { themeMode: "light", iconLibrary: "lucide", hotkeyScreenshot: "F1",
          captureOptions: { zoom: 8, grid: false, outputMaxEdge: state.outputMaxEdge ?? 0 } };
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
  // Reuse each monitor's path across sessions, as the native frame protocol does.
  const frameUrl = (revision, id) => `${baseUrl}/fixture-frame-${id}.png?revision=${revision}`;
  const frameColor = (revision, id) => [revision * 80, id * 180, 40];
  const screens = await Promise.all([0, 1].map(async (id) => {
    const { page } = await openPage(null, id);
    const target = await page.evaluate(() =>
      [...fixture.listeners.values()].find((item) => item.event === "screenshot:start").target);
    assert.equal(target.label, `overlay-${id}`);
    await page.route("**/fixture-frame-*.png?revision=*", (route) => {
      const url = new URL(route.request().url());
      const rgb = frameColor(Number(url.searchParams.get("revision")), id);
      return route.fulfill({
        contentType: "image/svg+xml",
        body: `<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><rect width="1" height="1" fill="rgb(${rgb})"/></svg>`,
      });
    });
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
        frameUrl: frameUrl(revision, monitorId),
      };
      await Promise.all(screens.map((page) => emit(page, "screenshot:start", start, `overlay-${monitorId}`)));
    }
    for (const [id, page] of screens.entries()) {
      await page.waitForFunction((rev) => fixture.calls.some((c) =>
        c.cmd === "screenshot_overlay_ready" && c.args.revision === rev), revision);
      const replies = await page.evaluate((rev) => fixture.calls.filter((c) =>
        c.cmd === "screenshot_overlay_ready" && c.args.revision === rev).map((c) => c.args.monitorId), revision);
      assert.deepEqual(replies, [id], `overlay-${id} must acknowledge only its own monitor`);
      assert.equal(await frame(page).getAttribute("src"), frameUrl(revision, id));
      const preview = await frame(page).evaluate((img) => {
        const ctx = document.createElement("canvas").getContext("2d");
        ctx.drawImage(img, 0, 0);
        return [...ctx.getImageData(0, 0, 1, 1).data];
      });
      assert.deepEqual(preview, [...frameColor(revision, id), 255], "preview must match this monitor and revision");
      await emit(page, "screenshot:end", revision);
      await frame(page).waitFor({ state: "detached" });
    }
  }
  await Promise.all(screens.map((page) => page.close()));
  results.push("Two overlays display the correct pixels and acknowledge their own frames in either delivery order");

  {
    const { page } = await openPage();
    await page.route("**/fixture-frame-*.png", (route) => route.fulfill({ contentType: "image/png", body: pixel }));
    await emit(page, "screenshot:flash", { monitorId: 0, durationMs: 300, scaleFactor: 1 });
    await emit(page, "screenshot:start", payload(1));
    await frame(page).waitFor();
    await page.waitForTimeout(400);
    assert.equal(await frame(page).count(), 1, "a previous flash must not hide the new session");
    await emit(page, "scroll:progress", { revision: 1, status: "saving", height: 900 });
    await emit(page, "screenshot:end", 1);
    await emit(page, "screenshot:start", payload(2));
    await page.waitForTimeout(900);
    assert.equal(await frame(page).count(), 1, "old scroll completion must not hide the new session");
    await page.close();
    results.push("Flash and scroll completion cannot reset a newer selection");
  }

  {
    const { page } = await openPage();
    await page.route("**/fixture-frame-*.png", (route) => route.fulfill({ contentType: "image/png", body: pixel }));
    await emit(page, "screenshot:start", { ...payload(8), frameWidth: 800, frameHeight: 600 });
    await page.waitForFunction(() => fixture.calls.some(c => c.cmd === "screenshot_overlay_ready"));
    await page.mouse.move(100, 110);
    await page.mouse.down();
    await page.mouse.move(550, 390, { steps: 4 });
    await page.mouse.up();
    const size = page.getByRole("button", { name: "设置截图尺寸" });
    await size.waitFor({ timeout: 4000 });
    assert.equal(await size.locator('[data-screenshot-part="output-size"]').count(), 0);
    await page.evaluate(() => { fixture.outputMaxEdge = 225; fixture.emit("settings-changed", null); });
    await size.getByText("输出 225 × 140 px").waitFor({ timeout: 4000 });
    assert.match(await size.innerText(), /450 × 280 px/);
    await page.evaluate(() => { fixture.outputMaxEdge = 0; fixture.emit("settings-changed", null); });
    await size.locator('[data-screenshot-part="output-size"]').waitFor({ state: "detached", timeout: 4000 });
    results.push("Output resolution changes preserve selection geometry and show the final pixel dimensions");
    await page.getByRole("button", { name: "长截图", exact: true }).click({ timeout: 4000 });
    await page.waitForFunction(() => fixture.calls.some(c => c.cmd === "scroll_capture_start"));
    assert.equal(await page.evaluate(() => fixture.calls.find(c => c.cmd === "scroll_capture_start").args.revision), 8);
    await page.getByText("手动向下滚动").waitFor({ timeout: 3000 });
    await emit(page, "scroll:progress", { revision: 8, status: "unaligned", height: 580 });
    await page.getByText("未对齐，请稍向上滚").waitFor({ timeout: 3000 });
    await page.waitForTimeout(1500);
    await emit(page, "scroll:progress", { revision: 8, status: "tracking", height: 872 });
    await emit(page, "scroll:progress", { revision: 7, status: "saving", height: 320 });
    await page.getByText("872px").waitFor({ timeout: 3000 });
    await page.getByText(/F1 结束并复制/).waitFor({ timeout: 3000 });
    assert.equal(await page.evaluate(() => fixture.calls.some(c => c.cmd === "screenshot_cancel" || c.cmd === "screenshot_copy")), false);
    await page.keyboard.press("Escape");
    assert.equal(await page.evaluate(() => fixture.calls.filter(c => c.cmd === "screenshot_cancel").length), 1,
      "Escape must cancel a manual capture when the overlay retains focus");
    await page.close();
    results.push("Manual scrolling survives pauses and stale progress, then accepts Escape without copying");
  }

  const { page, requests } = await openPage(payload(1));
  await frame(page).waitFor();
  assert.equal(await page.getByText("截图初始化中…", { exact: false }).count(), 0);
  assert.equal(await page.evaluate(() => [...fixture.listeners.values()].filter((item) => item.event === "screenshot:start").length), 1);
  assert.equal(await page.evaluate(() => fixture.calls.filter((call) => call.cmd === "screenshot_pending_start").length), 1);
  results.push("Cold-start recovery waits for the live listener and survives StrictMode");

  // A second monitor may still be decoding when the first screen is ready.
  await page.waitForTimeout(1400);
  assert.deepEqual(await ready(page), [], "never take focus before the actual frozen image loads");
  for (const route of requests) await route.fulfill({ contentType: "image/png", body: pixel });
  await page.waitForFunction(() => fixture.calls.some((call) => call.cmd === "screenshot_overlay_ready"));
  assert.ok(await frame(page).evaluate((img) => img.complete && img.naturalWidth > 0));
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
  assert.deepEqual(await ready(broken.page), []);
  assert.equal(await broken.page.evaluate(() =>
    fixture.calls.filter((call) => call.cmd === "screenshot_cancel").length), 1);
  await broken.page.close();
  results.push("A failed preview cancels instead of capturing clicks over the live desktop");

  console.log(`Passed ${results.length} screenshot regression groups:\n${results.map((item) => `- ${item}`).join("\n")}`);
} finally {
  await browser.close();
}
