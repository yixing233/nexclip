import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.NEXCLIP_PLAYWRIGHT || "playwright");
const baseUrl = process.env.NEXCLIP_TEST_URL || "http://127.0.0.1:1420";
const browser = await chromium.launch({ channel: "msedge", headless: true });
const pixel = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
  "base64",
);
const passed = [];

function overlayPayload(revision, width = 800, height = 600) {
  return {
    revision,
    monitorId: 0,
    frameUrl: `${baseUrl}/fixture-frame-${revision}.png`,
    frameWidth: width,
    frameHeight: height,
    monitorX: 0,
    monitorY: 0,
    monitorWidth: width,
    monitorHeight: height,
    scaleFactor: 1,
    windows: [],
  };
}

async function openMockPage(label, options = {}, fixtureOptions = {}) {
  const page = await browser.newPage(options);
  await page.route("**/fixture-frame-*.png", (route) => route.fulfill({
    contentType: "image/png",
    body: pixel,
  }));
  await page.addInitScript(({ label, initialPinTools, deferPinToolsPresent }) => {
    const state = window.fixture = {
      calls: [],
      listeners: new Map(),
      callbacks: new Map(),
      next: 1,
      pinTools: { ...initialPinTools },
      deferPinToolsPresent,
      presentResolvers: [],
      presentSnapshots: new Map(),
      presentWaiters: new Map(),
      rafCallbacks: 0,
    };
    const nativeRequestAnimationFrame = window.requestAnimationFrame.bind(window);
    window.requestAnimationFrame = (callback) => nativeRequestAnimationFrame((time) => {
      state.rafCallbacks += 1;
      callback(time);
    });
    window.__TAURI_INTERNALS__ = {
      metadata: {
        currentWindow: { label },
        currentWebview: { label },
      },
      transformCallback(fn) {
        const id = state.next++;
        state.callbacks.set(id, fn);
        return id;
      },
      unregisterCallback(id) {
        state.callbacks.delete(id);
      },
      convertFileSrc(path) {
        return path;
      },
      async invoke(cmd, args = {}) {
        state.calls.push({ cmd, args });
        if (cmd === "plugin:event|emit_to" && args.event === "pin:tools-action" && state.ackToolsAction) {
          queueMicrotask(() => state.emit("pin:tools-action-ack", args.payload));
          return;
        }
        if (cmd === "plugin:event|listen") {
          const id = state.next++;
          state.listeners.set(id, args);
          return id;
        }
        if (cmd === "plugin:event|unlisten") {
          state.listeners.delete(args.eventId);
          return;
        }
        if (cmd === "settings_get") {
          return { themeMode: "light", iconLibrary: "lucide", hotkeyScreenshot: "F1" };
        }
        if (cmd === "screenshot_pending_start") return null;
        if (cmd === "screenshot_ocr") return state.ocr;
        if (cmd === "screenshot_formula") {
          if (!state.formula) throw new Error("FORMULA_MODEL_NOT_INSTALLED");
          return state.formula;
        }
        if (cmd === "ocr_engines_list" && state.formulaEngine) return [state.formulaEngine];
        if (cmd === "ocr_engine_download" && state.formulaEngine) {
          return new Promise(resolve => { state.finishDownload = resolve; });
        }
        if (cmd === "screenshot_overlay_ready") return null;
        if (cmd === "plugin:window|cursor_position") return state.cursor ?? { x: -1000, y: -1000 };
        if (cmd === "window_at_point") {
          if (state.resolveProbe && args.detailed) {
            return new Promise(resolve => { state.resolveProbe = resolve; });
          }
          return state.probes?.slice(0, args.detailed ? undefined : 1) ?? null;
        }
        if (cmd === "screenshot_refresh") return ["/fixture-frame-refresh.png", state.refreshedWindows ?? []];
        if (cmd === "pin_selection") state.emit("pin:selection", args.clear ? [] : ["transform", "other"]);
        if (cmd === "pin_image_path" && label === "pin-transform") return "test.png";
        if (cmd === "pin_text_get" && label === "pin-text") return "Sample text";
        if (cmd === "pin_annotation_get") return [null, null];
        if (cmd === "plugin:window|scale_factor") return 1;
        if (cmd === "plugin:window|set_size") return null;
        if (cmd === "pin_tools_state") return { ...state.pinTools };
        if (cmd === "pin_tools_present") {
          const root = document.querySelector(".pin-tools-root");
          const snapshot = {
            visibility: root ? getComputedStyle(root).visibility : null,
            ready: root?.getAttribute("data-pin-tools-ready") ?? null,
            rafCallbacks: state.rafCallbacks,
          };
          state.presentSnapshots.set(args.revision, snapshot);
          const waiter = state.presentWaiters.get(args.revision);
          if (waiter) {
            state.presentWaiters.delete(args.revision);
            waiter(snapshot);
          }
          if (state.deferPinToolsPresent) {
            return new Promise((resolve) => {
              state.presentResolvers.push({ revision: args.revision, resolve });
            });
          }
          return state.pinTools.revision === args.revision && state.pinTools.visible;
        }
        return null;
      },
    };
    window.__TAURI_EVENT_PLUGIN_INTERNALS__ = {
      unregisterListener(_event, id) {
        state.listeners.delete(id);
      },
    };
    state.emit = (event, payload) => {
      for (const [id, listener] of state.listeners) {
        if (listener.event === event) {
          state.callbacks.get(listener.handler)?.({ event, id, payload });
        }
      }
    };
    state.setPinTools = (next) => {
      state.pinTools = { ...next };
      state.emit("pin:tools-state", state.pinTools);
    };
    state.waitForPinToolsPresent = (revision) => {
      const snapshot = state.presentSnapshots.get(revision);
      if (snapshot) return Promise.resolve(snapshot);
      return new Promise((resolve) => state.presentWaiters.set(revision, resolve));
    };
    state.resolvePinToolsPresent = (revision, value) => {
      const index = state.presentResolvers.findIndex((entry) => entry.revision === revision);
      if (index < 0) throw new Error(`No pending pin_tools_present for revision ${revision}`);
      const [entry] = state.presentResolvers.splice(index, 1);
      entry.resolve(value);
    };
  }, {
    label,
    initialPinTools: fixtureOptions.pinTools ?? {
      revision: 0,
      visible: false,
      editing: false,
      scaleMenuOpen: false,
    },
    deferPinToolsPresent: fixtureOptions.deferPinToolsPresent ?? false,
  });
  await page.goto(baseUrl);
  return page;
}

async function openOverlay(width, height, revision, scaleFactor = 1, windows = [], frameColor = null) {
  const page = await openMockPage("overlay-0", { viewport: { width, height }, deviceScaleFactor: scaleFactor });
  await page.waitForFunction(() => fixture.calls.some((call) => call.cmd === "screenshot_pending_start"));
  const payload = overlayPayload(revision, width * scaleFactor, height * scaleFactor);
  payload.scaleFactor = scaleFactor;
  payload.windows = windows;
  if (frameColor) {
    const image = await page.evaluate(({ frameWidth, frameHeight, fill }) => {
      const canvas = document.createElement("canvas");
      canvas.width = frameWidth;
      canvas.height = frameHeight;
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = fill;
      ctx.fillRect(0, 0, frameWidth, frameHeight);
      return canvas.toDataURL().split(",")[1];
    }, { ...payload, fill: frameColor });
    await page.route(payload.frameUrl, (route) => route.fulfill({
      contentType: "image/png",
      body: Buffer.from(image, "base64"),
    }));
  } else if (scaleFactor !== 1) {
    const image = await page.evaluate(({ frameWidth, frameHeight }) => {
      const canvas = document.createElement("canvas");
      canvas.width = frameWidth;
      canvas.height = frameHeight;
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = "#ff0000";
      ctx.fillRect(0, 0, frameWidth / 2, frameHeight);
      ctx.fillStyle = "#0000ff";
      ctx.fillRect(frameWidth / 2, 0, frameWidth / 2, frameHeight);
      return canvas.toDataURL().split(",")[1];
    }, payload);
    await page.route(payload.frameUrl, (route) => route.fulfill({
      contentType: "image/png", body: Buffer.from(image, "base64"),
    }));
  }
  await page.evaluate((data) => fixture.emit("screenshot:start", data), payload);
  await page.locator('img[src*="fixture-frame-"]').waitFor();
  await page.waitForFunction(() => fixture.calls.some((call) => call.cmd === "screenshot_overlay_ready"));
  return page;
}

async function selectRect(page, from, to) {
  await page.mouse.move(from[0], from[1]);
  await page.mouse.down();
  await page.mouse.move(to[0], to[1], { steps: 6 });
  await page.waitForTimeout(40);
  await page.mouse.up();
  try {
    await page.locator('[data-screenshot-part="annotation-toolbar"]').waitFor({ state: "attached", timeout: 3000 });
  } catch (error) {
    console.error(await page.evaluate(() => ({
      text: document.body.innerText.slice(0, 500),
      calls: fixture.calls.map((call) => call.cmd),
      html: document.body.innerHTML.slice(0, 1000),
    })));
    throw error;
  }
  await page.evaluate(async () => {
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
  });
}

async function bounds(page, selector) {
  return page.locator(selector).first().evaluate((node) => {
    const rect = node.getBoundingClientRect();
    return {
      left: rect.left,
      top: rect.top,
      right: rect.right,
      bottom: rect.bottom,
      width: rect.width,
      height: rect.height,
    };
  });
}

function assertInside(rect, width, height, label) {
  assert.ok(rect.left >= -0.6, `${label}: left ${rect.left}`);
  assert.ok(rect.top >= -0.6, `${label}: top ${rect.top}`);
  assert.ok(rect.right <= width + 0.6, `${label}: right ${rect.right}`);
  assert.ok(rect.bottom <= height + 0.6, `${label}: bottom ${rect.bottom}`);
}

function assertNoOverlap(first, second, label) {
  const overlapX = Math.min(first.right, second.right) - Math.max(first.left, second.left);
  const overlapY = Math.min(first.bottom, second.bottom) - Math.max(first.top, second.top);
  assert.ok(overlapX <= 0.6 || overlapY <= 0.6, `${label}: ${JSON.stringify({ first, second })}`);
}

async function assertNormalButtons(page, scope, minimum, label) {
  const sizes = await page.locator(`${scope} button`).evaluateAll((buttons) => buttons.map((button) => {
    const rect = button.getBoundingClientRect();
    return { width: rect.width, height: rect.height };
  }));
  assert.ok(sizes.length > 0, `${label}: buttons rendered`);
  for (const size of sizes) {
    assert.ok(size.width >= minimum - 0.5 && size.height >= minimum - 0.5,
      `${label}: button shrank to ${size.width}x${size.height}`);
  }
}

async function assertFullAnnotationRow(page) {
  const row = page.locator('[data-screenshot-part="annotation-toolbar-row"]');
  assert.ok(await row.evaluate(el => {
    const bar = el.getBoundingClientRect();
    const buttons = [...el.querySelectorAll("button")];
    return el.scrollWidth <= el.clientWidth && buttons.length === 16 && buttons.every(button => {
      const rect = button.getBoundingClientRect();
      return rect.left >= bar.left && rect.right <= bar.right && rect.top === buttons[0].getBoundingClientRect().top;
    });
  }), "all 16 tools fit on one row without scrolling");
}

// 输入时文字在 DOM，确认后在画布。截取白色或蓝色底图上的红字，比较实际像素位置。
async function textBounds(page) {
  const png = await page.screenshot({ clip: { x: 496, y: 140, width: 300, height: 200 }, caret: "hide" });
  return page.evaluate(async encoded => {
    const img = new Image();
    img.src = "data:image/png;base64," + encoded;
    await img.decode();
    const canvas = document.createElement("canvas");
    const { width: w, height: h } = img;
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");
    ctx.drawImage(img, 0, 0);
    const pixels = ctx.getImageData(0, 0, w, h).data;
    let left = w, top = h, right = -1, bottom = -1;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = 4 * (y * w + x);
      if (pixels[i] - pixels[i + 2] < 48 || pixels[i] - pixels[i + 1] < 48) continue;
      left = Math.min(x, left); top = Math.min(y, top);
      right = Math.max(x, right); bottom = Math.max(y, bottom);
    }
    return [left, top, right, bottom];
  }, png.toString("base64"));
}

async function settleLayout(page) {
  await page.evaluate(async () => {
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
  });
}

async function assertPinToolsReadyState(page, ready, label) {
  const state = await page.locator(".pin-tools-root").evaluate((root) => ({
    ready: root.getAttribute("data-pin-tools-ready"),
    visibility: getComputedStyle(root).visibility,
  }));
  assert.equal(state.ready, ready ? "true" : "false", `${label}: ready attribute`);
  assert.equal(state.visibility, ready ? "visible" : "hidden", `${label}: visibility`);
}

async function waitForPinToolsPresentRequest(page, revision) {
  await page.waitForFunction((expected) => fixture.calls.some((call) =>
    call.cmd === "pin_tools_present" && call.args.revision === expected), revision);
}

async function waitForPinToolsReady(page) {
  await page.waitForFunction(() => {
    const root = document.querySelector(".pin-tools-root");
    return root?.getAttribute("data-pin-tools-ready") === "true"
      && getComputedStyle(root).visibility === "visible";
  });
  await settleLayout(page);
}

async function presentPinToolsState(page, state, viewport, label, requirePaintOrder = false) {
  const beforePresent = await page.evaluate((next) => {
    const rafBefore = fixture.rafCallbacks;
    const pending = fixture.waitForPinToolsPresent(next.revision);
    fixture.setPinTools(next);
    return pending.then((snapshot) => ({
      ...snapshot,
      rafDelta: fixture.rafCallbacks - rafBefore,
    }));
  }, state);
  if (requirePaintOrder) {
    assert.equal(beforePresent.visibility, "hidden", `${label}: root hidden before present IPC`);
    assert.equal(beforePresent.ready, "false", `${label}: ready false before present IPC`);
    assert.ok(beforePresent.rafDelta >= 2,
      `${label}: expected >=2 RAF before present IPC, got ${beforePresent.rafDelta}`);
  }
  await assertPinToolsReadyState(page, false, `${label} before present`);
  await page.evaluate((revision) => fixture.resolvePinToolsPresent(revision, true), state.revision);
  if (requirePaintOrder) {
    await settleLayout(page);
    await assertPinToolsReadyState(page, false, `${label} awaiting horizontal window size`);
  }
  await page.setViewportSize(viewport);
  await waitForPinToolsReady(page);
}

async function chooseSetting(page, label, name) {
  const trigger = page.getByRole("combobox", { name: label, exact: true });
  await trigger.click();
  const list = page.getByRole("listbox", { name: label, exact: true });
  await list.getByRole("option", { name, exact: true }).click();
  assert.equal(await trigger.textContent(), name);
  assert.equal(await trigger.getAttribute("aria-expanded"), "false");
}

async function dragMouse(page, x, y, endX, endY) {
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(endX, endY, { steps: 6 });
  await page.mouse.up();
  await settleLayout(page);
}

async function openSizeCard(page, outside = true) {
  const badge = page.getByRole("button", { name: "设置截图尺寸" });
  await badge.click({ timeout: 2500 });
  await settleLayout(page);
  const card = await bounds(page, ".selection-size-card");
  const viewport = page.viewportSize();
  assertInside(card, viewport.width, viewport.height, "size card");
  const selection = await bounds(page, '[data-screenshot-part="selection-border"]');
  if (outside) {
    assertNoOverlap(card, selection, "card clears selection");
    assertNoOverlap(await bounds(page, ".selection-size-badge"), selection, "badge clears selection");
  }
  for (const part of ["annotation-toolbar", "action-bar"]) {
    assertNoOverlap(card, await bounds(page, `[data-screenshot-part="${part}"]`), part);
  }
  const width = page.getByRole("textbox", { name: "宽度" });
  assert.ok(await width.evaluate((el) => document.activeElement === el && el.selectionEnd === el.value.length));
  return { width, height: page.getByRole("textbox", { name: "高度" }) };
}

async function dragTextBox(page, x, y, right, bottom) {
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(right, bottom, { steps: 5 });
  assert.equal(await page.locator('[data-annotation-input]').count(), 0, 'wait for the frame before typing');
  await page.mouse.up();
  await page.locator('[data-annotation-input]').waitFor({ timeout: 2000 });
}

async function verifyTextBox() {
  const page = await openOverlay(920, 640, 1, 1.25);
  await selectRect(page, [100, 90], [810, 450]);
  await page.getByRole('button', { name: '文字', exact: true }).click();
  const geometry = () => Promise.all(['selection-border', 'annotation-toolbar', 'action-bar'].map(
    part => bounds(page, '[data-screenshot-part="' + part + '"]')));
  await settleLayout(page);
  const original = await geometry();
  await dragTextBox(page, 668, 318, 530, 170);
  const input = page.locator('[data-annotation-input]');
  const initial = await input.boundingBox();
  const text = '中文自动换行12345678901234567890';
  await input.fill(text);
  await settleLayout(page);
  assert.deepEqual(await input.boundingBox(), initial);
  assert.deepEqual(await geometry(), original);
  const before = await textBounds(page);
  assert.ok(before[3] - before[1] > 48, 'text should wrap');
  const resize = async (x, y, dx, dy) => {
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + dx, y + dy, { steps: 6 });
    await page.mouse.up();
    await settleLayout(page);
  };
  await resize(668, 244, 100, 0);
  assert.ok(await input.evaluate(el => document.activeElement === el), 'resizing keeps focus');
  assert.ok(Math.abs((await input.boundingBox()).width - initial.width - 100) < 2);
  const wider = await textBounds(page);
  assert.ok(wider[3] < before[3], 'fewer lines when widened');
  await input.press('Enter');
  await settleLayout(page);
  const after = await textBounds(page);
  assert.ok(wider.every((v, i) => Math.abs(v - after[i]) <= 1), JSON.stringify({wider, after}));
  await resize(768, 318, -100, -12);
  const reduced = await textBounds(page);
  assert.ok(before.every((v, i) => Math.abs(v - reduced[i]) <= 1), JSON.stringify({before, reduced}));
  await page.mouse.dblclick(560, 186);
  await input.waitFor({ timeout: 2000 });
  assert.equal(await input.inputValue(), text);
  assert.ok(Math.abs((await input.boundingBox()).height - initial.height + 12) < 2);
  await input.fill('cancelled');
  await input.press('Escape');
  await settleLayout(page);
  assert.deepEqual(await textBounds(page), reduced);
  assert.deepEqual(await geometry(), original);
  await page.mouse.dblclick(560, 186);
  await input.fill('修改内容');
  await input.press('Enter');
  await page.keyboard.press('Control+z');
  await settleLayout(page);
  assert.deepEqual(await textBounds(page), reduced, 'undo edit restores the first box');
  await dragTextBox(page, 152, 170, 307, 214);
  await input.fill('第一行文字');
  await input.press('Shift+Enter');
  await input.pressSequentially('0123456789');
  const hint = page.getByText('文字超出范围，拖大文本框以显示全部');
  await hint.waitFor({ timeout: 2000 });
  await resize(229, 214, 0, 126);
  await hint.waitFor({ state: 'detached', timeout: 2000 });
  assert.equal(await input.inputValue(), '第一行文字\n0123456789');
  await page.locator('[data-screenshot-part="action-rail"] [data-action="save"]').click();
  await settleLayout(page);
  assert.ok(await page.evaluate(async () => {
    const image = new Image();
    image.src = fixture.calls.filter(c => c.cmd === 'screenshot_save').at(-1).args.annotationPng;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = image.width;
    canvas.height = image.height;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(image, 0, 0);
    const ink = (x, y, width, height) => ctx.getImageData(x, y, width, height).data.some((c,i) => i % 4 === 3 && c);
    return ink(70, 105, 180, 25) && ink(70, 135, 180, 30) && !ink(60, 95, 10, 10);
  }), 'export includes both lines without resize handles');
  assert.deepEqual(await geometry(), original);
  assert.deepEqual(await textBounds(page), reduced, 'other text stays in place');
  await page.close();
  passed.push('文字反向框选、自动换行、输入和确认后调整框、双击编辑及取消不改变选区');
}

async function verifyLayouts() {
  {
    const page = await openOverlay(920, 680, 1);
    await selectRect(page, [60, 90], [710, 450]);
    const button = name => page.getByRole("button", { name, exact: true });
    const region = () => bounds(page, '[data-screenshot-part="selection-border"]');
    const original = await region();
    const radius = page.getByRole("slider", { name: "圆角", exact: true });
    await button("矩形").click();
    await radius.press("End");
    await dragMouse(page, 160, 160, 290, 280);
    await radius.press("Home");
    await dragMouse(page, 360, 160, 490, 280);
    await page.mouse.click(225, 160);
    await settleLayout(page);
    assert.equal(await radius.inputValue(), "36", "clicking the outline reopens that object's style");
    assert.equal(await button("选择").getAttribute("aria-pressed"), "true");
    await radius.press("Home");
    await page.mouse.click(560, 330);
    assert.equal(await radius.count(), 0);
    await button("箭头").click();
    await button("选择").click();
    await dragMouse(page, 220, 210, 250, 230);
    assert.deepEqual(await region(), original, "dragging a hollow rectangle moves only the annotation");
    const ink = () => page.locator(".konvajs-content canvas").last().evaluate(canvas => {
      const ctx = canvas.getContext("2d");
      return [[165,160], [195,180], [365,160]].map(([x,y]) => ctx.getImageData(x-60,y-90,1,1).data[3] > 0);
    });
    await page.mouse.click(560, 330);
    await settleLayout(page);
    assert.deepEqual(await ink(), [false, true, true], "moved rectangle has square corners and the second stays put");
    await page.mouse.click(250, 180);
    await page.keyboard.press("Delete");
    await settleLayout(page);
    assert.deepEqual(await ink(), [false, false, true]);
    await page.keyboard.press("Control+z");
    await settleLayout(page);
    assert.deepEqual(await ink(), [false, true, true]);
    await page.close();
    passed.push("截图中直接重选矩形、恢复并修改样式、拖动空心区域、删除与撤销");
  }
  {
    const pin = await openMockPage("pin-text", { viewport: { width: 480, height: 320 } });
    const tools = await openMockPage("pin-tools-text", { viewport: { width: 640, height: 160 } }, {
      pinTools: { revision: 1, visible: true, editing: true, scaleMenuOpen: false },
    });
    await waitForPinToolsReady(tools);
    await pin.getByText("Sample text").waitFor();
    await pin.evaluate(() => fixture.emit("pin:edit", { pinId: "text", editing: true }));
    await pin.locator(".konvajs-content").waitFor({ timeout: 3000 });
    const relay = async (from, to, event) => {
      const message = await from.evaluate(event => fixture.calls.findLast(
        c => c.cmd === "plugin:event|emit_to" && c.args.event === event)?.args, event);
      assert.ok(message, event);
      await to.evaluate(({ event, payload }) => fixture.emit(event, payload), message);
      await settleLayout(to);
    };
    const button = name => tools.getByRole("button", { name, exact: true });
    await button("箭头").click();
    await relay(tools, pin, "pin:annotation-tool");
    await dragMouse(pin, 70, 150, 340, 150);
    await pin.mouse.click(200, 150);
    await relay(pin, tools, "pin:annotation-selection");
    assert.equal(await button("选择").getAttribute("aria-pressed"), "true");
    await button("颜色 #0099ff").click();
    await relay(tools, pin, "pin:selection-config");
    await pin.keyboard.press("Control+Enter");
    await pin.waitForFunction(() => fixture.calls.some(c => c.cmd === "pin_annotation_save"));
    const nodes = await pin.evaluate(() => JSON.parse(fixture.calls.find(c => c.cmd === "pin_annotation_save").args.annotationJson).nodes);
    assert.equal(nodes.length, 1);
    assert.equal(nodes[0].children[0].attrs.stroke, "#0099ff");
    await Promise.all([pin.close(), tools.close()]);
    passed.push("贴图工具栏同步选中箭头的属性，改色后保存为单个可编辑对象");
  }
  {
    const page = await openOverlay(860, 580, 1, 1.25);
    const lastCopy = () => page.evaluate(() => fixture.calls.filter(call => call.cmd === "smart_exec").at(-1)?.args.action.arg);
    await selectRect(page, [100, 90], [540, 210]);
    await page.getByRole("button", { name: "取色", exact: true }).click();
    await page.mouse.move(120, 110);
    await page.keyboard.press("Tab");
    await page.keyboard.press("c");
    assert.equal(await lastCopy(), "rgb(255, 0, 0)");
    await page.mouse.move(640, 350);
    await page.keyboard.press("c");
    assert.equal(await lastCopy(), "rgb(255, 0, 0)");
    await page.keyboard.press("Escape");
    await page.mouse.move(650, 350);
    await page.keyboard.press("c");
    assert.equal(await lastCopy(), "rgb(0, 0, 255)");
    passed.push("实时按 C 锁定取色，重选后复制当前像素");
    await page.close();
  }

  {
    const page = await openOverlay(800, 550, 1, 1.25);
    await selectRect(page, [150, 370], [650, 485]);
    const selection = await bounds(page, '[data-screenshot-part="selection-border"]');
    await page.evaluate(() => {
      fixture.formulaEngine = { id: "pp-formulanet-plus-s", category: "formula", downloadBytes: 233658038 };
    });
    const entry = page.locator('[data-screenshot-part="formula-entry"]');
    await entry.click();
    await page.locator('[data-screenshot-part="formula-download-btn"]').click();
    await page.waitForFunction(() => typeof fixture.finishDownload === "function");
    await page.evaluate(() => {
      fixture.formula = "\\frac{1}{3}";
      fixture.emit("ocr-engine-download-progress", { engineId: fixture.formulaEngine.id, status: "ready" });
      fixture.finishDownload();
    });
    await page.locator(".formula-preview .katex").waitFor({ timeout: 5000 });
    await settleLayout(page);
    assert.equal(await page.evaluate(() => fixture.calls.filter(call => call.cmd === "screenshot_formula").length), 2);
    assertNoOverlap(await bounds(page, ".formula-card"), selection, "formula card clears selection");
    const lastCopy = () => page.evaluate(() => fixture.calls.filter(call => call.cmd === "smart_exec").at(-1)?.args.action.arg);
    await page.locator('[data-screenshot-part="formula-copy"]').click();
    assert.equal(await lastCopy(), "\\frac{1}{3}");
    const editor = page.getByRole("textbox", { name: "LaTeX 代码" });
    await editor.fill("x^2");
    await page.locator('[data-screenshot-part="formula-wrap-inline"]').click();
    await page.keyboard.press("Control+c");
    assert.equal(await lastCopy(), "$x^2$");
    await page.locator('[data-screenshot-part="formula-wrap-block"]').click();
    await page.locator('[data-screenshot-part="formula-copy"]').click();
    assert.equal(await lastCopy(), "$$\nx^2\n$$");
    await page.keyboard.press("Escape");
    await entry.waitFor();
    assert.deepEqual(await bounds(page, '[data-screenshot-part="selection-border"]'), selection);
    assert.equal(await page.evaluate(() => fixture.calls.some(call => call.cmd === "screenshot_cancel")), false);
    await page.close();
    passed.push("公式下载后自动识别一次、预览、编辑、复制及返回原选区");
  }

  for (const scale of [1, 1.25, 1.5]) {
    const page = await openOverlay(920, 680, 1, scale);
    await selectRect(page, [200, 320], [840, 640]);
    await page.evaluate(() => {
      fixture.ocr = { text: "NexClip 文字识别\nCopy text 12345", lines: [
        { text: "NexClip 文字识别", x: .1, y: .1, width: .4, height: .1 },
        { text: "Copy text 12345", x: .25, y: .5, width: .4, height: .1 },
      ] };
    });
    await page.locator('[data-screenshot-part="ocr-entry"]').click();
    const layer = page.locator(".ocr-layer");
    await layer.waitFor();
    const first = await bounds(page, ".ocr-line:first-child");
    assert.ok(Math.abs(first.left - 264) < 1 && Math.abs(first.top - 352) < 1);
    assert.ok(Math.abs(first.width - 256) < 1 && Math.abs(first.height - 32) < 1);
    const bar = await bounds(page, '[data-screenshot-part="ocr-bar"]');
    assert.ok(bar.bottom <= 320, "OCR buttons move above a selection near the bottom");
    await dragMouse(page, 361, 496, 510, 496);
    const selected = await page.evaluate(() => getSelection().toString());
    assert.ok(selected.startsWith("Copy") && selected.length < 15, selected);
    await page.keyboard.press("Control+c");
    const lastCopy = () => page.evaluate(() => fixture.calls.filter(c => c.cmd === "smart_exec").at(-1)?.args.action.arg);
    assert.equal(await lastCopy(), selected);
    await page.locator('[data-screenshot-part="ocr-copy-selection"]').click();
    assert.equal(await lastCopy(), selected);
    await page.locator('[data-screenshot-part="ocr-copy"]').click();
    assert.equal(await lastCopy(), "NexClip 文字识别\nCopy text 12345");
    await page.locator('[data-screenshot-part="ocr-contrast"]').click();
    await page.locator(".ocr-layer.ocr-contrast").waitFor();
    await page.locator('[data-screenshot-part="ocr-contrast"]').click();
    assert.equal(await page.locator(".ocr-layer.ocr-contrast").count(), 0);
    await page.getByText("纯文本", { exact: true }).click();
    await page.locator('[data-screenshot-part="ocr-plain-drawer"]').waitFor();
    assert.equal(await layer.count(), 1, "original image OCR layer stays mounted while plain drawer is open");
    await page.locator('[data-screenshot-part="ocr-plain-toggle"]').click();
    assert.equal(await page.locator('[data-screenshot-part="ocr-plain-drawer"]').count(), 0);
    await page.keyboard.press("Escape");
    await page.locator('[data-screenshot-part="ocr-entry"]').waitFor();
    assert.equal(await page.evaluate(() => fixture.calls.some(c => c.cmd === "screenshot_cancel")), false);
    await page.evaluate(() => { fixture.ocr = { text: "没有坐标", lines: [] }; });
    await page.locator('[data-screenshot-part="ocr-entry"]').click();
    await page.getByText("没有坐标", { exact: true }).waitFor();
    await page.close();
    passed.push("OCR 原图定位、选字复制、全文复制、原图对照和无坐标回退 " + scale);
  }

  for (const mode of ["截图", "贴图", "全局批注"]) {
    const pin = mode === "贴图";
    const viewport = pin ? { width: 640, height: 160 } : { width: 920, height: 680 };
    const page = mode === "截图" ? await openOverlay(920, 680, 1)
      : await openMockPage(pin ? "pin-tools-palette" : "annotation", { viewport }, {
        pinTools: { revision: 1, visible: true, editing: true, scaleMenuOpen: false },
      });
    const button = name => page.getByRole("button", { name, exact: true });
    if (mode === "截图") await selectRect(page, [100, 90], [680, 420]);
    if (pin) await waitForPinToolsReady(page);
    await button(mode === "全局批注" ? "激光笔" : "直线").click();
    await button("自定义调色板").click();
    const card = page.locator(".annotation-style-card");
    await card.waitFor();
    assert.equal(await card.getByRole("textbox").count(), 0, "color selection must not require a hex field");
    await settleLayout(page);
    // Read slider coordinates after the popover's entrance scale animation finishes.
    await card.evaluate(async node => {
      const popup = node.closest(".ant-popover");
      if (popup) await Promise.allSettled(popup.getAnimations().map(animation => animation.finished));
    });
    assertInside(await bounds(page, ".annotation-style-card"), viewport.width, viewport.height, mode);
    if (mode === "截图") {
      const selection = await bounds(page, '[data-screenshot-part="selection-border"]');
      assertNoOverlap(await bounds(page, ".annotation-style-card"), selection, "palette clears the screenshot");
    }
    assert.ok(await card.evaluate(el => el.scrollHeight <= el.clientHeight && el.scrollWidth <= el.clientWidth));
    const hue = await page.getByRole("slider", { name: "色相" }).boundingBox();
    await page.mouse.click(hue.x + hue.width / 2, hue.y + hue.height / 2);
    const plane = await page.getByRole("slider", { name: "饱和度与明度" }).boundingBox();
    await dragMouse(page, plane.x + 10, plane.y + 5, plane.x + plane.width / 2, plane.y + plane.height / 2);
    const chosen = await page.locator(".annotation-palette button[aria-pressed=true]").getAttribute("aria-label");
    const color = chosen.slice("颜色 ".length);
    assert.match(color, /^#(?:3.|4.)(?:7.|8.)(?:7.|8.)$/, "dragging in the cyan region picks a muted teal");
    if (pin) {
      const colors = await page.evaluate(() => fixture.calls.filter(c => c.args.event === "pin:annotation-config")
        .map(c => c.args.payload.color).filter(Boolean));
      assert.equal(colors.length, 2, "send one patch per gesture to the pinned image");
      assert.equal(colors.at(-1), color);
    }
    await button("添加").click();
    assert.equal(await button("选择 " + color).getAttribute("aria-pressed"), "true");
    await page.keyboard.press("Escape");
    await card.waitFor({ state: "hidden" });
    assert.equal(await button(chosen).getAttribute("aria-pressed"), "true");
    assert.equal(await page.evaluate(() => fixture.calls.some(c =>
      c.cmd === "screenshot_cancel" || c.cmd === "plugin:window|close")), false);
    passed.push(mode + "调色板支持拖动选色、收藏和 Esc 收起");

    await button("文字").click();
    const font = page.getByRole("combobox", { name: "字体" });
    await font.click();
    const fonts = page.getByRole("listbox", { name: "字体" });
    await fonts.waitFor();
    assert.deepEqual(await fonts.getByRole("option").allTextContents(), [
      "系统默认", "微软雅黑", "宋体", "黑体", "楷体", "仿宋", "Arial", "Consolas",
    ]);
    if (!pin) assert.ok(await fonts.evaluate(el => el.scrollHeight <= el.clientHeight));
    await fonts.getByRole("option", { name: "仿宋" }).click();
    assert.equal(await font.textContent(), "仿宋");
    passed.push(mode + "仅显示 8 项常用字体，可切换为仿宋");
    await page.close();
  }

  {
    const page = await openOverlay(960, 680, 1);
    await selectRect(page, [340, 155], [820, 620]);
    const selected = await bounds(page, '[data-screenshot-part="selection-border"]');
    const button = name => page.getByRole("button", { name, exact: true });
    const outside = async selector => {
      const box = page.locator(selector).first();
      await box.waitFor();
      await box.evaluate(el => Promise.all((el.closest(".ant-popover, .ant-tooltip") ?? el)
        .getAnimations().map(a => a.finished)));
      await settleLayout(page);
      const r = await bounds(page, selector);
      assertInside(r, 960, 680, selector);
      assertNoOverlap(r, selected, selector);
    };
    await button("直线").hover();
    await outside(".ant-tooltip-inner");
    await button("直线").click();
    await outside('[data-screenshot-part="annotation-toolbar-row"]');
    await outside('[data-screenshot-part="annotation-property-panel"]');
    for (const [opener, selector] of [
      [button("自定义调色板"), ".annotation-style-card"],
      [button("粗细"), ".annotation-width-card"],
      [page.getByRole("combobox", {name: "线型"}), ".annotation-options"],
    ]) {
      await opener.click();
      await outside(selector);
      await page.keyboard.press("Escape");
      await page.locator(selector).waitFor({ state: "hidden" });
    }
    await button("文字").click();
    await button("文字背景与描边").click();
    for (const field of ["背景", "描边"]) {
      await button("自定义" + field + "色").click();
      await outside(".annotation-spectrum");
      await page.getByRole("slider", { name: "饱和度与明度" }).click();
      await button("返回").click();
    }
    assert.equal(await page.getByRole("slider", { name: "描边宽度" }).inputValue(), "2");
    passed.push("底部空间不足时工具栏、属性、提示、颜色和文字样式避开选区");
    await page.close();
  }

  {
    const page = await openOverlay(2048, 1152, 108, 1.25, [
      { x: 400, y: 200, width: 800, height: 500 },
      { x: 0, y: 0, width: 2560, height: 1380 },
      { x: 0, y: 1380, width: 2560, height: 60 },
      { x: 0, y: 0, width: 2560, height: 1440 },
    ]);
    const smart = '[data-screenshot-part="smart-selection"]';
    await page.evaluate(() => { fixture.probes = [[0, 0, 2560, 1440]]; });
    await page.mouse.move(100, 240);
    await page.waitForFunction(() => fixture.calls.some(c => c.cmd === "window_at_point" && c.args.detailed));
    await settleLayout(page);
    assert.equal((await bounds(page, smart)).height, 1104, "late fullscreen probe must not include taskbar");
    await page.mouse.move(400, 240);
    await page.waitForFunction(s => document.querySelector(s)?.offsetWidth === 640, smart);
    const popup = await bounds(page, smart);
    assert.deepEqual([popup.left, popup.top, popup.height], [320, 160, 400]);
    await page.mouse.move(100, 1104);
    await page.waitForFunction(s => document.querySelector(s)?.offsetHeight === 48, smart);
    assert.equal((await bounds(page, smart)).top, 1104);
    await page.mouse.click(100, 1103);
    await page.locator(".konvajs-content").waitFor();
    const selection = await bounds(page, ".konvajs-content");
    assert.deepEqual([selection.width, selection.height], [2048, 1104]);
    assert.equal(await page.evaluate(() => fixture.calls.some(c => c.cmd === "window_at_point" && !c.args.detailed)), false);
    passed.push("125% 缩放时最大化窗口排除任务栏，重叠小窗优先，晚到的整屏探测无效");
    await page.close();
  }
  {
    const page = await openOverlay(1024, 720, 102, 1.5, [{ x: -200, y: 0, width: 1850, height: 1120 }]);
    const smart = '[data-screenshot-part="smart-selection"]';
    await page.evaluate(() => { fixture.probes = [[-200, 0, 1650, 1120], [150, 180, 960, 600], [300, 240, 480, 300]]; });
    await page.mouse.move(254, 180);
    await page.waitForFunction(s => document.querySelector(s)?.offsetWidth === 120, smart);
    const button = await bounds(page, smart);
    assert.deepEqual([button.left, button.top, button.width, button.height], [200, 160, 120, 40]);
    const callCount = () => page.evaluate(() => fixture.calls.filter(c => c.cmd === "window_at_point").length);
    const initialCalls = await callCount();
    for (const [delta, width] of [[-100,540],[-100,1024],[100,540],[100,120]]) {
      await page.mouse.wheel(0, delta);
      await page.waitForFunction(({ s, width }) => document.querySelector(s)?.offsetWidth === width, { s: smart, width });
    }
    assert.equal(await callCount(), initialCalls, "scroll only uses cached rectangles");
    await page.mouse.down();
    assert.deepEqual(await bounds(page, smart), button, "preview stays visible until mouse release");
    await page.mouse.up();
    await page.locator(".konvajs-content").waitFor();
    assert.deepEqual(await bounds(page, ".konvajs-content"), button);
    await page.keyboard.press("Escape");
    await page.evaluate(() => { fixture.resolveProbe = true; });
    await page.mouse.move(254, 180);
    await page.waitForFunction(() => typeof fixture.resolveProbe === "function");
    await selectRect(page, [240, 175], [540, 435]);
    await page.evaluate(() => fixture.resolveProbe(fixture.probes));
    await settleLayout(page);
    const manual = await bounds(page, ".konvajs-content");
    assert.deepEqual([manual.left,manual.top,manual.width,manual.height], [240,175,300,260]);
    assert.equal(await page.locator(smart).count(), 0);
    passed.push("智能选区自动命中按钮，150% 缩放跨屏裁切、滚轮逐层切换、单击锁定与手动拖动优先");
    await page.close();
  }
  {
    const page = await openOverlay(1024, 720, 101);
    await page.evaluate(() => {
      fixture.probes = [[-20, 10, 880, 570], [100, 120, 620, 420], [210, 190, 280, 220]];
    });
    await page.mouse.move(254, 200);
    await page.waitForFunction(() => document.querySelector('[data-screenshot-part="smart-selection"]')?.offsetWidth === 70);
    await page.mouse.wheel(0, -100);
    await page.waitForFunction(() => document.querySelector('[data-screenshot-part="smart-selection"]')?.offsetWidth === 520);
    await settleLayout(page);
    await page.mouse.click(254, 200);
    await page.locator(".konvajs-content").waitFor({ timeout: 4000 });
    const initial = await bounds(page, ".konvajs-content");
    assert.deepEqual([initial.left, initial.top, initial.width, initial.height], [100, 120, 520, 300]);
    await page.getByRole("button", { name: "画笔", exact: true }).click();
    await dragMouse(page, 220, 200, 310, 230);
    await page.getByRole("button", { name: "刷新截图" }).click();
    await page.locator('img[src*="frame-refresh"]').waitFor({ timeout: 4000 });
    assert.deepEqual(await bounds(page, ".konvajs-content"), initial);
    assert.equal(await page.getByRole("button", { name: "画板", exact: true }).count(), 0);
    assert.equal(await page.locator('[data-screenshot-part="action-rail"] [data-action="palette"]').count(), 0);
    await page.keyboard.press("Control+s");
    const saved = await page.evaluate(() => fixture.calls.find(c => c.cmd === "screenshot_save")?.args);
    assert.ok(!Object.hasOwn(saved, "background"));
    assert.ok(saved.annotationPng?.startsWith("data:image/png"));
    await page.getByRole("button", { name: "贴图置顶", exact: true }).click();
    const pinned = await page.evaluate(() => fixture.calls.find(c => c.cmd === "screenshot_pin")?.args);
    assert.ok(!Object.hasOwn(pinned, "background"));
    assert.deepEqual(pinned.rect, saved.rect);
    assert.ok(pinned.annotationPng?.startsWith("data:image/png"));
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "复用上次选区" }).click();
    await page.locator(".konvajs-content").waitFor();
    assert.deepEqual(await bounds(page, ".konvajs-content"), initial);
    await page.keyboard.press("Escape");
    await page.keyboard.down("Control");
    await dragMouse(page, 90, 130, 510, 400);
    await page.keyboard.up("Control");
    const copied = await page.evaluate(() => fixture.calls.find(c => c.cmd === "screenshot_copy")?.args);
    assert.ok(!Object.hasOwn(copied, "background"));
    assert.deepEqual(copied.rect, { x: 90, y: 130, width: 420, height: 270 });
    passed.push("逐层选取、刷新保留标注、原图保存和贴图、重用选区及 Ctrl 直接复制");
    await page.close();
  }
  {
    const page = await openOverlay(960, 680, 1, 1.5);
    await selectRect(page, [100, 90], [540, 360]);
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("Control+ArrowDown");
    await page.keyboard.press("Shift+ArrowDown");
    await page.keyboard.press("Control+Shift+ArrowLeft");
    const r = await bounds(page, ".konvajs-content");
    assert.deepEqual([r.left,r.top,r.width,r.height].map(n=>Math.round(n*1.5)), [151,145,650,406]);
    passed.push("方向键按物理像素微调，Ctrl 加速、Shift 调整尺寸");
    await page.close();
  }
  {
    const { QRCodeWriter, BarcodeFormat } = require("@zxing/library");
    const matrix = new QRCodeWriter().encode("https://nexclip.test/sample", BarcodeFormat.QR_CODE, 240, 240, new Map());
    const qr = Array.from({length:240}, (_,y)=>Array.from({length:240}, (_,x)=>matrix.get(x,y)));
    const page = await openMockPage("overlay-0", { viewport: {width:900,height:650} });
    const image = await page.evaluate(qr=>{
      const canvas=document.createElement("canvas");
      canvas.width=900; canvas.height=650;
      const ctx=canvas.getContext("2d");
      ctx.fillStyle="white";ctx.fillRect(0,0,900,650);ctx.fillStyle="black";
      qr.forEach((row,y)=>row.forEach((pixel,x)=>{if(pixel)ctx.fillRect(x+90,y+90,1,1)}));
      // EAN-13 4006381333931
      const bars="101"+"0001101"+"0100111"+"0101111"+"0111101"+"0001001"+"0110011"+"01010"
        +"1000010"+"1000010"+"1000010"+"1110100"+"1000010"+"1100110"+"101";
      [...bars].forEach((bit,i)=>{if(bit==="1")ctx.fillRect(450+i*3,140,3,120)});
      return canvas.toDataURL().split(",")[1];
    },qr);
    const payload=overlayPayload(100,900,650);
    await page.route(payload.frameUrl,r=>r.fulfill({contentType:"image/png",body:Buffer.from(image,"base64")}));
    await page.waitForFunction(()=>fixture.calls.some(c=>c.cmd==="screenshot_pending_start"));
    await page.evaluate(p=>fixture.emit("screenshot:start",p),payload);
    await page.waitForFunction(()=>fixture.calls.some(c=>c.cmd==="screenshot_overlay_ready"));
    for (const [left,right,expected] of [[65,355,"https://nexclip.test/sample"],[400,795,"4006381333931"]]) {
      await selectRect(page,[left,65],[right,360]);
      await page.locator(".konvajs-content").waitFor();
      await page.locator('[data-action="qrCode"]').click();
      const status=page.locator('[data-screenshot-part="ocr-result"],[data-screenshot-part="ocr-error"]');
      await status.waitFor({timeout:15000});
      assert.equal(await status.textContent(),expected);
      await page.keyboard.press("Escape");
      assert.ok(await page.locator(".konvajs-content").isVisible());
      await page.keyboard.press("Escape");
    }
    passed.push("本地 worker 识别二维码与 EAN-13，Esc 返回选区");
    await page.close();
  }
  {
    const page = await openMockPage("pin-transform", { viewport: { width: 640, height: 480 } });
    await page.locator("img").waitFor();
    const gestures = () => page.evaluate(() => fixture.calls
      .filter(c => c.cmd === "plugin:window|start_dragging" || c.cmd === "pin_close")
      .map(c => c.cmd));
    await dragMouse(page, 100, 110, 102, 111);
    assert.deepEqual(await gestures(), [], "a small click movement must not start a native drag");
    await dragMouse(page, 100, 110, 180, 190);
    assert.deepEqual(await gestures(), ["plugin:window|start_dragging"], "one drag per gesture");
    await page.mouse.dblclick(260, 180);
    assert.deepEqual(await gestures(), ["plugin:window|start_dragging", "pin_close"],
      "double-click closes once without handing either click to native dragging");
    passed.push("贴图轻微抖动不触发拖动，拖动只启动一次，双击关闭");
    await page.close();
  }
  {
    const page = await openMockPage("pin-text", { viewport: { width: 480, height: 320 } });
    await page.getByText("Sample text").waitFor();
    const edit = editing => page.evaluate(editing => fixture.emit("pin:edit", { pinId: "text", editing }), editing);
    await edit(true);
    await page.locator(".konvajs-content").waitFor({ timeout: 3000 });
    await page.mouse.dblclick(100, 100);
    await edit(false);
    await page.locator(".konvajs-content").waitFor({ state: "detached", timeout: 3000 });
    assert.equal(await page.evaluate(() => fixture.calls.some(c => c.cmd === "pin_close")), false);
    await page.mouse.dblclick(130, 120);
    assert.deepEqual(await page.evaluate(() => fixture.calls.filter(c => c.cmd === "pin_close")
      .map(c => c.args.pinId)), ["text"]);
    passed.push("文字贴图编辑时双击不关闭，退出编辑后双击关闭当前贴图");
    await page.close();
  }
  {
    const page = await openMockPage("pin-text", { viewport: { width: 480, height: 320 } });
    const text = page.getByText("Sample text");
    const hint = page.locator(".pin-opacity-hint");
    const slider = page.getByRole("slider", { name: "贴图透明度" });
    const action = action => page.evaluate(action => fixture.emit("pin:context-menu-action", { action }), action);
    const wheel = (deltaY, times = 1) => page.evaluate(({ deltaY, times }) => {
      for (let i = 0; i < times; i++) {
        window.dispatchEvent(new WheelEvent("wheel", { ctrlKey: true, deltaY, cancelable: true }));
      }
    }, { deltaY, times });
    await text.waitFor();
    await page.mouse.move(140, 100);
    await page.keyboard.down("Control");
    await page.mouse.wheel(0, 120);
    await page.keyboard.up("Control");
    await hint.waitFor({ timeout: 2500 });
    assert.equal(await hint.innerText(), "95%");
    await wheel(120, 3);
    await settleLayout(page);
    assert.equal(await text.evaluate(node => node.style.opacity), "0.8");
    await wheel(120, 20);
    await settleLayout(page);
    assert.equal(await hint.innerText(), "10%");
    await wheel(-120, 20);
    await settleLayout(page);
    assert.equal(await hint.innerText(), "100%");
    await hint.waitFor({ state: "hidden", timeout: 3000 });
    assert.equal(await page.evaluate(() => fixture.calls.some(c =>
      c.cmd === "pin_set_scale" || (c.cmd === "plugin:event|emit" && c.args.event === "pin:opacity"))), false);
    await page.mouse.wheel(0, -120);
    await page.waitForFunction(() => fixture.calls.some(c => c.cmd === "pin_set_scale" && c.args.scale === 1.08));
    passed.push("单张文字贴图连续调节、上下限、提示自动隐藏和普通滚轮缩放");

    await action("opacity:adjust");
    await slider.waitFor();
    const box = await slider.boundingBox();
    await dragMouse(page, box.x + box.width - 8, box.y + 10, box.x + box.width / 2, box.y + 10);
    assert.equal(await slider.inputValue(), "55");
    await page.getByRole("button", { name: "恢复默认透明度" }).click();
    assert.equal(await slider.inputValue(), "100");
    await slider.press("ArrowLeft");
    assert.equal(await slider.inputValue(), "95");
    await page.keyboard.press("Escape");
    await slider.waitFor({ state: "hidden" });
    assert.equal(await page.evaluate(() => fixture.calls.some(c =>
      c.cmd === "pin_close" || c.cmd === "plugin:window|start_dragging")), false);
    await action("opacity:reset");
    await settleLayout(page);
    assert.equal(await text.evaluate(node => node.style.opacity), "1");
    await page.setViewportSize({ width: 80, height: 60 });
    await action("opacity:adjust");
    await slider.waitFor();
    assertInside(await bounds(page, ".pin-opacity-panel"), 80, 60, "small pin opacity controls");
    await slider.press("Home");
    assert.equal(await slider.inputValue(), "10");
    passed.push("右键滑块、恢复默认、Esc 收起和小尺寸贴图调节");
    await page.close();
  }
  {
    const page=await openMockPage("pin-transform",{viewport:{width:640,height:480}});
    const action=(action)=>page.evaluate(action=>fixture.emit("pin:context-menu-action",{action}),action);
    await page.waitForFunction(()=>document.querySelector("img") && fixture.calls.some(c=>c.args?.event==="pin:context-menu-action"));
    await page.evaluate(() => fixture.emit("pin:selection", ["other", "another"]));
    await settleLayout(page);
    await page.mouse.move(180, 130);
    await page.keyboard.down("Control");
    await page.mouse.wheel(0, 120);
    await page.keyboard.up("Control");
    await page.waitForFunction(() => document.querySelector("img").style.opacity === "0.95");
    await page.mouse.click(180, 130, { button: "right" });
    await page.waitForFunction(() => fixture.calls.some(c => c.cmd === "pin_show_context_menu" && c.args.opacity === 95));
    await action("opacity:reset");
    await page.evaluate(() => fixture.emit("pin:selection", []));
    await settleLayout(page);
    assert.equal(await page.evaluate(() => fixture.calls.some(c =>
      c.cmd === "plugin:event|emit" && c.args.event === "pin:opacity")), false);
    passed.push("未选中的图片独立调节，右键菜单读取当前值，不影响已有多选");
    await action("crop");
    await page.locator("[data-pin-region]").waitFor();
    await dragMouse(page,480,360,160,120);
    assertNoOverlap(await bounds(page, ".pin-region-controls"),
      { left: 160, top: 120, right: 480, bottom: 360 }, "crop controls clear pin region");
    await page.keyboard.press("Enter");
    await page.waitForFunction(()=>fixture.calls.some(c=>c.cmd==="pin_transform"));
    assert.deepEqual(await page.evaluate(()=>fixture.calls.find(c=>c.cmd==="pin_transform").args.region),[.25,.25,.75,.75]);
    await action("mini");
    await dragMouse(page,100,100,400,300);
    await page.keyboard.press("Enter");
    await page.waitForFunction(()=>document.querySelector("img").style.transform);
    await page.mouse.dblclick(100, 100);
    await page.waitForFunction(()=>!document.querySelector("img").style.transform);
    assert.equal(await page.evaluate(()=>fixture.calls.some(c=>c.cmd==="plugin:window|start_dragging")),false);
    await action("mini");
    await dragMouse(page,100,100,400,300);
    await page.keyboard.press("Enter");
    await page.waitForFunction(()=>document.querySelector("img").style.transform);
    await page.keyboard.press("Escape");
    await page.waitForFunction(()=>!document.querySelector("img").style.transform);
    assert.equal(await page.evaluate(()=>fixture.calls.some(c=>c.cmd==="pin_close")),false);
    passed.push("反向拖动裁剪贴图使用归一化区域，局部缩略图可还原");
    await page.keyboard.down("Control");
    await page.mouse.click(120, 120);
    await page.getByText(/已选 2 张/).waitFor({ timeout: 3000 });
    await page.mouse.wheel(0, 120);
    await page.keyboard.up("Control");
    await page.waitForFunction(() => fixture.calls.some(c => c.cmd === "plugin:event|emit" && c.args.event === "pin:opacity"));
    assert.deepEqual(await page.evaluate(() => fixture.calls.find(c => c.cmd === "plugin:event|emit" && c.args.event === "pin:opacity").args.payload),
      { ids: ["other"], value: 95 });
    assert.equal(await page.locator("img").evaluate(node => node.style.opacity), "0.95");
    await page.evaluate(() => fixture.emit("pin:opacity", { ids: ["transform"], value: 65 }));
    await settleLayout(page);
    assert.equal(await page.locator("img").evaluate(node => node.style.opacity), "0.65");
    await action("opacity:reset");
    await page.waitForFunction(() => fixture.calls.some(c => c.cmd === "plugin:event|emit" && c.args.event === "pin:opacity" && c.args.payload.value === 100));
    assert.equal(await page.locator("img").evaluate(node => node.style.opacity), "1");
    passed.push("多选贴图调节与恢复默认只同步给其他选中窗口");
    await page.mouse.dblclick(160, 140);
    await dragMouse(page, 130, 120, 180, 180);
    await page.waitForFunction(() => fixture.calls.some(c => c.cmd === "pin_move_selection"));
    await page.keyboard.press("Escape");
    await page.getByText(/已选 2 张/).waitFor({ state: "hidden" });
    assert.equal(await page.evaluate(() => fixture.calls.some(c => c.cmd === "pin_close")), false);
    await page.evaluate(() => {
      const transfer = new DataTransfer();
      transfer.items.add(new File(["image bytes"], "sample.png", { type: "image/png" }));
      document.querySelector("img").parentElement.dispatchEvent(new DragEvent("drop", { bubbles: true, dataTransfer: transfer }));
    });
    await page.waitForFunction(() => fixture.calls.some(c => c.cmd === "pin_replace_image_data"), null, { timeout: 4000 });
    assert.equal(await page.evaluate(() => fixture.calls.find(c => c.cmd === "pin_replace_image_data").args.pinId), "transform");
    passed.push("多选贴图拖动、取消选择、拖入图片只替换目标贴图");
    await page.close();
  }
  {
    const page = await openOverlay(960, 680, 1, 1.5);
    await selectRect(page, [100, 94], [540, 360]);
    const { width, height } = await openSizeCard(page);
    assert.equal(await width.inputValue(), "660");
    await chooseSetting(page, "尺寸单位", "DIP");
    assert.equal(await width.inputValue(), "440");
    await chooseSetting(page, "尺寸单位", "px");
    await width.fill("9999");
    assert.ok(await page.getByRole("button", { name: "应用" }).isDisabled());
    await width.fill("720");
    await chooseSetting(page, "截图比例", "16:9");
    assert.equal(await height.inputValue(), "405");
    await height.press("Enter");
    await settleLayout(page);
    const check = async (left, top, width, height) => {
      const box = await bounds(page, '[data-screenshot-part="selection-border"]');
      assert.deepEqual([box.left, box.top, box.width, box.height], [left, top, width, height]);
      assert.deepEqual(await bounds(page, ".konvajs-content"), box);
    };
    await check(100, 94, 480, 270);
    await dragMouse(page, 580, 364, 740, 454);
    await check(100, 94, 640, 360);
    await dragMouse(page, 740, 274, 580, 274);
    await check(100, 139, 480, 270);
    await openSizeCard(page);
    await width.fill("480");
    await page.keyboard.press("Escape");
    await check(100, 139, 480, 270);
    assert.equal(await page.evaluate(() => fixture.calls.some((call) => call.cmd === "screenshot_copy")), false);
    await openSizeCard(page);
    await chooseSetting(page, "截图比例", "自由");
    await height.fill("300");
    await page.getByRole("button", { name: "应用" }).click();
    await check(100, 139, 480, 200);
    passed.push("尺寸卡片支持 px/DIP、键盘确认与取消，锁定比例拖角和拖边后可恢复自由尺寸");
    await page.close();
  }

  {
    const page = await openOverlay(1000, 720, 1);
    for (const [from, to, outside] of [
      [[120, 240], [840, 700], true],
      [[12, 12], [570, 708], true],
      [[420, 16], [980, 690], true],
      [[10, 15], [990, 705], false],
    ]) {
      await selectRect(page, from, to);
      await openSizeCard(page, outside);
      await page.keyboard.press("Escape");
      await page.keyboard.press("Escape");
    }
    passed.push("尺寸标签和卡片自动避开选区与工具栏，接近全屏时卡片仍可操作");
    await page.close();
  }

  {
    const page = await openOverlay(920, 680, 1);
    const tool = (name) => page.getByRole("button", { name, exact: true }).click();
    const pen = async (color, size) => {
      assert.equal(await page.getByRole("button", { name: "颜色 " + color }).getAttribute("aria-pressed"), "true");
      assert.ok((await page.getByRole("button", { name: "粗细" }).getAttribute("aria-description")).startsWith(size + " px"));
    };
    await selectRect(page, [100, 90], [680, 420]);
    await tool("画笔");
    await tool("颜色 #0099ff");
    await page.getByRole("button", { name: "粗细" }).hover();
    await page.mouse.wheel(0, -120);
    await page.waitForFunction(() => document.querySelector(".annotation-width-dot")?.getAttribute("aria-description")?.includes("5 px"));
    await tool("箭头");
    await pen("#ff0000", 4);
    await tool("颜色 #ffcc00");
    await tool("画笔");
    await pen("#0099ff", 5);
    await page.keyboard.press("Escape");
    await selectRect(page, [70, 80], [500, 380]);
    await tool("箭头");
    await pen("#ffcc00", 4);
    await tool("画笔");
    await pen("#0099ff", 5);
    passed.push("各工具独立记忆颜色和粗细，重新框选后仍可恢复");
    await page.close();
  }

  {
    const page = await openOverlay(920, 680, 1);
    await selectRect(page, [220, 180], [480, 350]);
    await page.locator(".konvajs-content").waitFor();
    await page.getByRole("button", { name: "画笔", exact: true }).click();
    const drag = dragMouse.bind(null, page);
    const checkStage = async () => {
      assert.deepEqual(await bounds(page, ".konvajs-content"),
        await bounds(page, '[data-screenshot-part="selection-border"]'));
    };
    const exported = async () => {
      await page.keyboard.press("Control+s");
      await settleLayout(page);
      return page.evaluate(async () => {
        const img = new Image();
        img.src = fixture.calls.filter((call) => call.cmd === "screenshot_save").at(-1).args.annotationPng;
        await img.decode();
        const canvas = document.createElement("canvas");
        canvas.width = img.width;
        canvas.height = img.height;
        const ctx = canvas.getContext("2d");
        ctx.drawImage(img, 0, 0);
        const ink = (x, y) => ctx.getImageData(x, y, 1, 1).data[3] > 0;
        return [img.width, img.height, ink(200, 160), ink(500, 340), ink(60, 50)];
      });
    };
    await drag(270, 240, 330, 240);
    await drag(480, 350, 740, 500);
    await checkStage();
    await drag(570, 420, 630, 420);
    await page.keyboard.press("Control+z");
    await drag(220, 180, 100, 80);
    await checkStage();
    await page.keyboard.press("Control+Shift+z");
    await drag(130, 130, 190, 130);
    assert.deepEqual(await exported(), [640, 420, true, true, true]);
    await drag(740, 500, 480, 350);
    await checkStage();
    assert.deepEqual(await exported(), [380, 270, true, false, true]);
    await drag(480, 350, 740, 500);
    assert.deepEqual(await exported(), [640, 420, true, true, true]);
    await page.getByRole("button", { name: "画笔", exact: true }).click();
    await drag(400, 300, 455, 330);
    const moved = await bounds(page, '[data-screenshot-part="selection-border"]');
    assert.deepEqual([moved.left, moved.top], [155, 110]);
    await checkStage();
    assert.deepEqual(await exported(), [640, 420, true, true, true]);
    await drag(355, 270, 395, 290);
    assert.deepEqual(await bounds(page, '[data-screenshot-part="selection-border"]'), moved);
    await drag(455, 330, 400, 300);
    const returned = await bounds(page, '[data-screenshot-part="selection-border"]');
    assert.deepEqual([returned.left, returned.top], [100, 80]);
    passed.push("选区双向扩展后可绘制，缩放、撤销重做和导出保留原标注位置");
    passed.push("未选绘制工具时，拖动空白处移动选区，拖动标注不移动选区");
    await page.close();
  }

  {
    const page = await openOverlay(960, 680, 1, 1.5);
    await selectRect(page, [60, 100], [340, 340]);
    await page.locator(".konvajs-content").waitFor();
    const drag = dragMouse.bind(null, page);
    await drag(200, 220, 240, 240);
    const rect = await bounds(page, ".konvajs-content");
    assert.deepEqual([rect.left, rect.top], [100, 120]);
    const tool = (name) => page.getByRole("button", { name, exact: true }).click();
    const sample = (x, y) => page.locator(".konvajs-content canvas").first().evaluate((canvas, [x, y]) =>
      Array.from(canvas.getContext("2d").getImageData(x * 1.5, y * 1.5, 1, 1).data), [x, y]);
    await tool("模糊");
    await drag(150, 150, 220, 230);
    await tool("放大镜");
    await drag(190, 270, 270, 270);
    await drag(100, 120, 60, 90);
    const red = [255, 0, 0, 255];
    const blue = [0, 0, 255, 255];
    assert.deepEqual(await sample(120, 100), red);
    assert.deepEqual(await sample(210, 180), red);
    await tool("放大镜");
    await drag(300, 150, 730, 150);
    assert.deepEqual(await sample(120, 100), blue);
    assert.deepEqual(await sample(210, 180), blue);
    await drag(490, 90, 90, 90);
    await tool("模糊");
    await drag(180, 180, 260, 260);
    assert.deepEqual(await sample(130, 130), red);
    assert.deepEqual(await sample(520, 100), blue);
    passed.push("150% 缩放下初始选区可从中间拖动，移动和扩选后马赛克、放大镜使用新底图");
    await page.close();
  }

  for (const [from, to, side] of [
    [[90, 70], [570, 320], "right"],
    [[350, 120], [850, 410], "left"],
  ]) {
    const page = await openOverlay(860, 580, 1);
    await selectRect(page, from, to);
    await page.getByRole("button", { name: "长截图", exact: true }).hover({ timeout: 3000 });
    const tip = page.getByRole("tooltip").filter({ hasText: /^长截图$/ });
    await tip.waitFor({ timeout: 3000 });
    await tip.evaluate((el) => Promise.all(el.closest(".ant-tooltip").getAnimations().map((a) => a.finished)));
    const box = await tip.boundingBox();
    const rail = await bounds(page, '[data-screenshot-part="action-rail"]');
    assert.ok(side === "right" ? box.x >= rail.right : box.x + box.width <= rail.left);
    assert.equal(await tip.evaluate((el) => getComputedStyle(el).pointerEvents), "none");
    await page.getByRole("button", { name: "取色", exact: true }).click({ timeout: 2000 });
    await page.getByText("点击屏幕任意位置取色").waitFor({ timeout: 2000 });
    assertNoOverlap(await bounds(page, ".selection-color-tip"),
      await bounds(page, '[data-screenshot-part="selection-border"]'), "color tip clears selection");
    passed.push(`长截图提示位于竖栏外侧 (${side})，可直接点击上一项取色`);
    await page.close();
  }

  {
    const page = await openOverlay(860, 580, 1, 1, [], "#3b82f6");
    const lastCopy = () => page.evaluate(() => fixture.calls.filter(c => c.cmd === "smart_exec").at(-1)?.args.action.arg);
    const mag = page.locator('[data-screenshot-part="magnifier"]');
    await page.mouse.move(260, 220);
    await mag.waitFor({ timeout: 2000 });
    const center = await mag.locator("canvas").evaluate(canvas =>
      Array.from(canvas.getContext("2d").getImageData(canvas.width / 2, canvas.height / 2, 1, 1).data));
    assert.deepEqual(center, [59, 130, 246, 255], "first magnifier paint matches sampled pixel");
    assert.match(await mag.innerText(), /#3B82F6/);
    assert.match(await mag.innerText(), /HEX · Tab 切换 · C 复制/);
    await page.keyboard.press("Tab");
    assert.match(await mag.innerText(), /rgb\(59, 130, 246\)/);
    await page.keyboard.press("Tab");
    assert.match(await mag.innerText(), /hsl\(217, 91%, 60%\)/);
    await page.keyboard.press("Tab");
    assert.match(await mag.innerText(), /hsv\(217, 76%, 96%\)/);
    await page.keyboard.press("c");
    assert.equal(await lastCopy(), "hsv(217, 76%, 96%)");
    assert.match(await mag.innerText(), /已复制颜色代码/);
    await page.keyboard.press("Tab");
    assert.match(await mag.innerText(), /#3B82F6/);

    await selectRect(page, [140, 110], [520, 320]);
    await page.getByRole("button", { name: "取色", exact: true }).click({ timeout: 2000 });
    await page.getByText("点击屏幕任意位置取色").waitFor({ timeout: 2000 });
    await page.mouse.click(240, 180);
    const code = page.locator('[data-screenshot-part="color-code"]');
    const formatSwitch = page.locator('[data-screenshot-part="color-format-switch"]');
    const copyBtn = page.locator('[data-screenshot-part="color-copy"]');
    await code.waitFor({ timeout: 2000 });
    assert.equal((await code.innerText()).trim(), "#3B82F6");
    assertNoOverlap(await bounds(page, ".selection-color-tip"),
      await bounds(page, '[data-screenshot-part="selection-border"]'), "picked color tip clears selection");
    await formatSwitch.click();
    assert.equal((await formatSwitch.innerText()).trim(), "RGB");
    assert.equal((await code.innerText()).trim(), "rgb(59, 130, 246)");
    await page.keyboard.press("c");
    assert.equal(await lastCopy(), "rgb(59, 130, 246)");
    assert.match(await copyBtn.innerText(), /已复制/);
    await page.keyboard.press("Tab");
    assert.equal((await formatSwitch.innerText()).trim(), "HSL");
    assert.equal((await code.innerText()).trim(), "hsl(217, 91%, 60%)");
    await copyBtn.click();
    assert.equal(await lastCopy(), "hsl(217, 91%, 60%)");
    passed.push("取色支持 Tab / 点击切换 HEX/RGB/HSL/HSV 及按 C 复制颜色代码");
    await page.close();
  }

  {
    const page = await openOverlay(860, 580, 1);
    await selectRect(page, [100, 80], [540, 260]);
    await page.getByRole("button", { name: "直线", exact: true }).click();
    const panel = page.locator('[data-screenshot-part="annotation-property-panel"]');
    const dot = page.getByRole("button", { name: "粗细" });
    const slider = page.getByRole("slider", { name: "粗细" });
    const shape = page.getByRole("combobox", { name: "线形" });
    const style = page.getByRole("combobox", { name: "线型" });
    assert.equal(await slider.count(), 0);
    assert.ok(await panel.evaluate((p) => p.scrollWidth <= p.clientWidth), "line controls fit 440px");
    await dot.hover();
    await page.mouse.wheel(0, -120);
    await page.waitForFunction(() => document.querySelector(".annotation-width-dot").getAttribute("aria-description").includes("5 px"));
    await dot.click();
    await slider.waitFor();
    assert.equal(await slider.inputValue(), "5");
    await slider.press("End");
    await dot.hover();
    await page.mouse.wheel(0, -120);
    await settleLayout(page);
    assert.equal(await slider.inputValue(), "20");
    await page.mouse.wheel(0, 120);
    await page.waitForFunction(() => document.querySelector(".annotation-width-card input").value === "19");
    await slider.press("Home");
    assert.equal(await slider.inputValue(), "1");
    await page.keyboard.press("Escape");
    await slider.waitFor({ state: "hidden" });
    assert.ok(await dot.isVisible(), "Escape closes only the width popover");
    await chooseSetting(page, "线形", "波形");
    await chooseSetting(page, "线型", "点线");
    await style.press("Enter");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    assert.equal(await style.textContent(), "虚线");
    await shape.click();
    await page.keyboard.press("Escape");
    assert.equal(await shape.textContent(), "波形");
    assert.equal(await shape.getAttribute("aria-expanded"), "false");
    assert.equal(await page.evaluate(() => fixture.calls.some((call) => call.cmd === "screenshot_copy")), false);
    await page.close();
    passed.push("圆点滚轮调粗细、气泡滑杆、Esc 和两组线条下拉选项");
  }

  {
    const page = await openOverlay(920, 640, 1);
    await selectRect(page, [60, 90], [710, 450]);
    await page.getByRole("button", { name: "矩形", exact: true }).click();
    const panel = page.locator('[data-screenshot-part="annotation-property-panel"]');
    const radius = panel.getByRole("slider", { name: "圆角", exact: true });
    assert.equal(await radius.inputValue(), "0");
    assert.ok(await panel.evaluate(el => el.scrollWidth <= el.clientWidth));
    const { x, y, width, height } = await radius.boundingBox();
    await dragMouse(page, x + 7, y + height / 2, x + width / 2, y + height / 2);
    assert.equal(await radius.inputValue(), "18");
    await radius.press("ArrowRight");
    assert.equal(await panel.locator("output").textContent(), "19");
    await dragMouse(page, 160, 160, 290, 280);
    await radius.press("Home");
    assert.equal(await radius.inputValue(), "0");
    await dragMouse(page, 360, 160, 490, 280);
    const edges = await page.locator(".konvajs-content canvas").last().evaluate(canvas => {
      const ctx = canvas.getContext("2d");
      return [100, 165, 300, 365].map(x => ctx.getImageData(x, 70, 1, 1).data[3] > 0);
    });
    assert.deepEqual(edges, [false, true, true, true], "only the first rectangle has a rounded corner");
    await page.close();
    passed.push("矩形圆角滑块可拖动、按 1 像素微调，归零后新画直角且保留已有圆角");
  }

  {
    const page = await openOverlay(920, 640, 1);
    await selectRect(page, [60, 90], [710, 450]);
    const row = '[data-screenshot-part="annotation-toolbar-row"]';
    const panel = '[data-screenshot-part="annotation-property-panel"]';
    const initial = await bounds(page, row);
    for (const [tool, label, option] of [
      ["箭头", "箭头", "实心箭头"], ["矩形", "填充", "实心"], ["椭圆", "填充", "空心"],
      ["模糊", "模糊模式", "高斯"], ["高亮", "高亮方式", "直线"],
      ["聚光灯", "形状", "圆形"], ["橡皮", "擦除模式", "整笔擦除"],
    ]) {
      await page.getByRole("button", { name: tool, exact: true }).click();
      assert.equal(await page.locator(panel + " select").count(), 0);
      assert.deepEqual(await bounds(page, row), initial);
      assert.ok((await bounds(page, panel)).top >= initial.bottom + 5);
      await chooseSetting(page, label, option);
    }
    await page.getByRole("button", { name: "文字", exact: true }).click();
    assert.equal(await page.locator(panel + " select").count(), 0);
    await chooseSetting(page, "字体", "Arial");
    await dragTextBox(page, 160, 170, 420, 284);
    const input = page.locator("[data-annotation-input]");
    await input.fill("Hello, 123");
    assert.match(await input.evaluate((el) => getComputedStyle(el).fontFamily), /Arial/);
    await chooseSetting(page, "字体", "Consolas");
    assert.match(await input.evaluate((el) => getComputedStyle(el).fontFamily), /Consolas/);
    assert.ok(await input.evaluate((el) => el === document.activeElement));
    await input.press("Enter");
    const pixels = () => page.locator(".konvajs-content canvas").last().evaluate((el) => el.toDataURL());
    await settleLayout(page);
    const original = await pixels();
    await chooseSetting(page, "字体", "Arial");
    await settleLayout(page);
    assert.ok(await pixels() !== original, "changing font redraws the committed text");
    const textIcon = await page.getByRole("button", { name: "文字", exact: true }).locator("svg").innerHTML();
    const ocrIcon = await page.locator('[data-screenshot-part="ocr-entry"] svg').innerHTML();
    assert.notEqual(textIcon, ocrIcon);
    passed.push("独立设置条、自绘下拉、输入及提交后的字体切换和 OCR 图标");
    await page.close();
  }

  for (const [scale, text, font, size] of [
    [1, "123"], [1.25, "123"], [1.5, "123"],
    [1.25, "中文12\n第二行\n123"], [1, "Ab中\n123\nabc", "Arial", 32],
    [1.5, "  123\n中文", "Consolas", 21],
  ]) {
    const page = await openOverlay(920, 640, 1, scale);
    await selectRect(page, [100, 90], [810, 450]);
    await page.getByRole("button", { name: "文字", exact: true }).click();
    if (font) await chooseSetting(page, "字体", font);
    if (size) await page.getByRole("slider", { name: "字号" }).fill(String(size));
    await dragTextBox(page, 530, 170, 780, 325);
    const input = page.locator("[data-annotation-input]");
    await input.fill(text);
    await settleLayout(page);
    const before = await textBounds(page);
    assert.ok(before[2] > before[0] && before[3] > before[1], "input text is visible");
    if (font) await input.blur();
    else await input.press("Enter");
    await settleLayout(page);
    assert.equal(await input.count(), 0);
    const after = await textBounds(page);
    assert.ok(before.every((edge, i) => Math.abs(edge - after[i]) <= 1),
      JSON.stringify({ scale, text, before, after }));
    await page.close();
  }
  passed.push("文字确认前后位置一致，覆盖不同缩放、字体、多行、缩进、回车和失焦");

  {
    const page = await openOverlay(900, 650, 1);
    await selectRect(page, [60, 70], [560, 320]);
    await page.locator(".konvajs-content").waitFor();
    const undo = page.getByRole("button", { name: "撤销 (Ctrl+Z)", exact: true });
    const redo = page.getByRole("button", { name: "重做 (Ctrl+Shift+Z)", exact: true });
    const exportAnnotation = async () => {
      await page.keyboard.press("Control+s");
      await settleLayout(page);
      return page.evaluate(() => fixture.calls.filter((call) => call.cmd === "screenshot_save").at(-1).args.annotationPng);
    };
    await page.getByRole("button", { name: "画笔", exact: true }).click();
    await page.mouse.move(120, 120);
    await page.mouse.down();
    await page.mouse.move(240, 180, { steps: 5 });
    await page.mouse.up();
    await settleLayout(page);
    const drawn = await exportAnnotation();
    assert.ok(drawn?.startsWith("data:image/png"));
    const undoEnabled = await undo.isEnabled();
    await page.keyboard.press("Control+z");
    assert.equal(await exportAnnotation() === null, true, "Ctrl+Z must remove the stroke from export");
    assert.ok(undoEnabled, "undo becomes available immediately after mouseup");
    assert.ok(await undo.isDisabled() && await redo.isEnabled());
    await page.keyboard.press("Control+Shift+z");
    assert.equal(await exportAnnotation(), drawn);
    await undo.click();
    await page.keyboard.press("Control+y");
    assert.equal(await exportAnnotation(), drawn);
    assert.ok(await undo.isEnabled() && await redo.isDisabled());
    await page.getByRole("button", { name: "文字", exact: true }).click();
    await dragTextBox(page, 280, 180, 480, 260);
    const text = page.locator("textarea");
    await text.pressSequentially("abc");
    await page.keyboard.press("Control+z");
    assert.equal(await text.inputValue(), "");
    assert.ok(await undo.isEnabled() && await redo.isDisabled());
    await text.fill("note");
    await text.press("Enter");
    await page.keyboard.press("Control+z");
    assert.equal(await exportAnnotation(), drawn, "undoing text keeps the previous stroke");
    passed.push("截图标注快捷键与按钮共用撤销栈，文本输入独立撤销");
    await page.close();
  }

  {
    const page = await openOverlay(800, 600, 1);
    await selectRect(page, [80, 80], [380, 280]);
    const canvas = page.locator(".konvajs-content");
    await canvas.waitFor({ state: "attached" });
    await page.locator('[data-screenshot-part="action-rail"] [data-action="save"]').click();
    await settleLayout(page);
    assert.equal(await canvas.count(), 1, "canceling the save dialog must preserve annotations");
    await page.keyboard.press("Control+s");
    await settleLayout(page);
    assert.equal(await page.evaluate(() => fixture.calls.filter((c) => c.cmd === "screenshot_save").length), 2);
    await page.close();
    passed.push("取消另存为后保留标注画布，Ctrl+S 可再次保存");
  }

  for (const [scale, from, to, above] of [
    [1.25, [900, 123], [1084, 252], false],
    [1.5, [980, 448], [1132, 563], true],
    [1, [1017, 23], [1195, 135], false],
  ]) {
    const page = await openOverlay(1200, 600, 1, scale);
    await selectRect(page, from, to);
    const selection = await bounds(page, '[data-screenshot-part="selection-border"]');
    const action = await bounds(page, '[data-screenshot-part="action-bar"]');
    const toolbar = await bounds(page, '[data-screenshot-part="annotation-toolbar"]');
    assert.ok(above ? toolbar.bottom <= selection.top : toolbar.top >= selection.bottom);
    assert.ok(toolbar.left < selection.left && Math.abs(toolbar.right - action.left + 8) <= 0.6,
      "toolbar extends left from the action rail");
    assertInside(toolbar, 1200, 600, "right-edge annotation bar");
    assertNoOverlap(action, toolbar, "right-edge toolbars");
    await assertFullAnnotationRow(page);
    await page.getByRole("button", { name: "直线", exact: true }).click();
    const panel = await bounds(page, '[data-screenshot-part="annotation-property-panel"]');
    assertInside(panel, 1200, 600, "line settings");
    assertNoOverlap(action, panel, "right-edge settings");
    await page.close();
  }
  passed.push("右侧小选区在 100%、125%、150% 缩放下向左完整展开，并避开竖栏");

  {
    const page = await openOverlay(800, 600, 1);
    await selectRect(page, [40, 15], [190, 75]);
    const selection = await bounds(page, '[data-screenshot-part="selection-border"]');
    const action = await bounds(page, '[data-screenshot-part="action-bar"]');
    const toolbar = await bounds(page, '[data-screenshot-part="annotation-toolbar"]');
    assert.equal(await page.getByRole("button", { name: "测量", exact: true }).count(), 0);
    assert.equal(await page.getByRole("button", { name: "橡皮", exact: true }).count(), 1);
    assert.deepEqual([selection.left, selection.top, selection.width, selection.height], [40, 15, 150, 60]);
    assert.equal(await page.locator('[data-screenshot-part="action-bar"]').getAttribute("data-side"), "right");
    assert.ok(action.left >= selection.right, "small selection keeps action rail on the right");
    assert.ok(Math.abs(action.top - 8) <= 0.6, "top-limited rail clamps to the viewport margin");
    assert.ok(toolbar.top >= selection.bottom, "small selection keeps annotation bar below");
    assert.ok(toolbar.left >= action.right + 7.4, "full row fits past the rail on the right");
    await assertFullAnnotationRow(page);
    assertInside(action, 800, 600, "small action bar");
    assertInside(toolbar, 800, 600, "small annotation bar");
    assertNoOverlap(action, toolbar, "small selection toolbars");
    await assertNormalButtons(page, '[data-screenshot-part="action-rail"]', 32, "small action rail");
    await assertNormalButtons(page, '[data-screenshot-part="annotation-toolbar"]', 30, "small annotation toolbar");
    const actions = await page.locator('[data-screenshot-part="action-rail"] button')
      .evaluateAll(buttons => buttons.map(button => button.dataset.action));
    assert.deepEqual(actions.slice(-3), ["save", "pin", "copy"]);
    assert.ok(!actions.includes("x"));
    const lastTool = page.locator('[data-screenshot-part="annotation-toolbar-row"] button').last();
    assert.equal(await lastTool.getAttribute("aria-label"), "取消 (Esc)");
    await lastTool.click();
    await page.waitForFunction(() => fixture.calls.some(call => call.cmd === "screenshot_cancel"));
    passed.push("竖栏底部依次为保存、贴图、复制，编辑栏末尾关闭截图");
    passed.push("左上角小选区的编辑栏在竖栏右边完整展开");
    await page.close();
  }

  {
    const page = await openOverlay(800, 600, 2);
    await selectRect(page, [540, 300], [724, 466]);
    let action = await bounds(page, '[data-screenshot-part="action-bar"]');
    let toolbar = await bounds(page, '[data-screenshot-part="annotation-toolbar"]');
    assert.equal(await page.locator('[data-screenshot-part="action-bar"]').getAttribute("data-side"), "right");
    assert.ok(Math.abs(action.bottom - 466) <= 0.6, "action rail bottom aligns short selection bottom");
    assert.ok(toolbar.top >= 466, "right selection keeps annotation bar below");
    assert.ok(Math.abs(toolbar.right - 792) <= 0.6, "below bar shifts left at the screen margin");
    await assertFullAnnotationRow(page);
    assertInside(action, 800, 600, "right action bar");
    assertInside(toolbar, 800, 600, "right annotation bar");
    assertNoOverlap(action, toolbar, "right selection toolbars");
    await assertNormalButtons(page, '[data-screenshot-part="action-rail"]', 32, "right action rail");
    await assertNormalButtons(page, '[data-screenshot-part="annotation-toolbar"]', 30, "right annotation toolbar");
    passed.push("800x600 (540,300)-(724,466): 横栏优先下方且保持正常尺寸");

    await page.locator('[data-screenshot-part="action-rail"] [data-action="radius"]').click();
    await page.locator('[data-screenshot-part="radius-panel"]').waitFor();
    await page.evaluate(async () => {
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
    });
    action = await bounds(page, '[data-screenshot-part="action-bar"]');
    toolbar = await bounds(page, '[data-screenshot-part="annotation-toolbar"]');
    const radius = await bounds(page, '[data-screenshot-part="radius-panel"]');
    assertInside(action, 800, 600, "radius action cluster");
    assertInside(radius, 800, 600, "radius panel");
    assertInside(toolbar, 800, 600, "radius annotation bar");
    assertNoOverlap(action, toolbar, "radius panel toolbars");
    assert.ok(Math.abs(action.bottom - 466) <= 0.6, "radius cluster keeps bottom alignment");
    assert.ok(Math.abs(toolbar.right - 792) <= 0.6, "radius panel preserves the screen margin");
    await assertFullAnnotationRow(page);
    await assertNormalButtons(page, '[data-screenshot-part="action-rail"]', 32, "radius action rail");
    passed.push("靠右圆角面板整块翻转且不越界");
    await page.close();
  }

  {
    const page = await openOverlay(800, 600, 3);
    await selectRect(page, [112, 442], [279, 577]);
    const selection = await bounds(page, '[data-screenshot-part="selection-border"]');
    const action = await bounds(page, '[data-screenshot-part="action-bar"]');
    const toolbar = await bounds(page, '[data-screenshot-part="annotation-toolbar"]');
    assert.equal(await page.locator('[data-screenshot-part="action-bar"]').getAttribute("data-side"), "right");
    assert.ok(Math.abs(action.bottom - selection.bottom) <= 0.6, "bottom selection aligns action bottom");
    assert.ok(toolbar.bottom <= selection.top + 0.6, "bottom selection flips annotation bar above");
    assert.ok(Math.abs(toolbar.left - action.right - 8) <= 0.6, "above bar uses the wider gap when neither side fits");
    assertInside(action, 800, 600, "bottom action bar");
    assertInside(toolbar, 800, 600, "bottom annotation bar");
    assertNoOverlap(action, toolbar, "bottom selection toolbars");
    await assertNormalButtons(page, '[data-screenshot-part="action-rail"]', 32, "bottom action rail");
    await assertNormalButtons(page, '[data-screenshot-part="annotation-toolbar"]', 30, "bottom annotation toolbar");
    passed.push("800x600 (112,442)-(279,577): 贴底横栏翻至上侧且不交叠");

    await page.mouse.move(150, 446);
    await page.mouse.down();
    await page.mouse.move(790, 586, { steps: 6 });
    await page.waitForTimeout(40);
    await page.mouse.up();
    await page.evaluate(async () => {
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
    });
    const moved = await bounds(page, '[data-screenshot-part="selection-border"]');
    assert.ok(Math.abs(moved.right - 800) <= 0.6, `moved right edge ${moved.right}`);
    assert.ok(Math.abs(moved.bottom - 600) <= 0.6, `moved bottom edge ${moved.bottom}`);
    assert.ok(Math.abs(moved.width - 167) <= 0.6 && Math.abs(moved.height - 135) <= 0.6,
      "moving preserves selection size");
    passed.push("移动选区在右/下边界反向夹紧且保持尺寸");
    await page.close();
  }

  {
    const page = await openOverlay(220, 600, 4);
    await selectRect(page, [10, 20], [60, 70]);
    const toolbar = await bounds(page, '[data-screenshot-part="annotation-toolbar"]');
    const mode = await page.locator('[data-screenshot-part="annotation-toolbar"]').getAttribute("data-layout-mode");
    const overflow = await page.locator('[data-screenshot-part="annotation-toolbar-row"]')
      .evaluate((node) => getComputedStyle(node).overflowX);
    assert.equal(mode, "scroll");
    assert.equal(overflow, "auto");
    assertInside(toolbar, 220, 600, "narrow annotation toolbar");
    await assertNormalButtons(page, '[data-screenshot-part="annotation-toolbar"]', 30, "narrow annotation toolbar");
    const closeSelector = '[data-screenshot-part="annotation-toolbar-row"] button[aria-label="取消 (Esc)"]';
    const close = await bounds(page, closeSelector);
    assert.ok(Math.abs(toolbar.right - close.right - 6) < 1, "close stays at the right edge");
    await page.locator('[data-screenshot-part="annotation-toolbar-row"]').evaluate(row => {
      row.scrollLeft = row.scrollWidth;
    });
    assert.deepEqual(await bounds(page, closeSelector), close, "scrolling tools keeps close in place");
    passed.push("极窄宽度使用单行滚动且按钮不缩小");
    await page.close();
  }

  {
    const page = await openMockPage("pin-tools-abc", { viewport: { width: 160, height: 320 } });
    await page.waitForFunction(() => fixture.calls.some((call) => call.cmd === "plugin:event|listen"));
    await page.keyboard.press("e");
    await page.waitForFunction(() => fixture.calls.some((call) => call.cmd === "pin_edit_state" && call.args.editing === true));
    await page.evaluate(() => fixture.setPinTools({
      revision: 1,
      visible: true,
      editing: true,
      scaleMenuOpen: false,
    }));
    await waitForPinToolsPresentRequest(page, 1);
    await page.setViewportSize({ width: 640, height: 160 });
    await waitForPinToolsReady(page);
    await page.keyboard.press("Control+z");
    await page.keyboard.press("Control+Enter");
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => fixture.calls.filter((call) => call.cmd === "plugin:event|emit_to").length === 3);
    let emits = await page.evaluate(() => fixture.calls.filter((call) => call.cmd === "plugin:event|emit_to"));
    assert.deepEqual(emits.map((call) => call.args), [
      { target: { kind: "AnyLabel", label: "pin-abc" }, event: "pin:command", payload: "undo" },
      { target: { kind: "AnyLabel", label: "pin-abc" }, event: "pin:command", payload: "commit" },
      { target: { kind: "AnyLabel", label: "pin-abc" }, event: "pin:command", payload: "cancel" },
    ]);
    await page.evaluate(() => fixture.setPinTools({
      revision: 2,
      visible: true,
      editing: false,
      scaleMenuOpen: false,
    }));
    await settleLayout(page);
    await page.keyboard.press("Control+c");
    await page.keyboard.press("Control+s");
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => {
      const commands = fixture.calls.map((call) => call.cmd);
      return commands.includes("pin_copy") && commands.includes("pin_save") && commands.includes("pin_close");
    });
    passed.push("贴图工具 E / Ctrl+Z / Ctrl+Enter / Esc / Ctrl+C / Ctrl+S 快捷键链路完整");
    await page.close();
  }

  {
    const page = await openMockPage("pin-keys", { viewport: { width: 640, height: 480 } });
    await page.waitForFunction(() => fixture.calls.some((call) => call.cmd === "plugin:event|listen"));
    await page.keyboard.press("e");
    await page.keyboard.press("Control+c");
    await page.keyboard.press("Control+s");
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => {
      const commands = fixture.calls.map((call) => call.cmd);
      return commands.includes("pin_edit_state")
        && commands.includes("pin_copy")
        && commands.includes("pin_save")
        && commands.includes("pin_close");
    });
    passed.push("工具条隐藏时贴图窗口仍响应编辑、复制、保存和关闭快捷键");
    await page.close();
  }

  {
    const page = await openMockPage("pin-abc", { viewport: { width: 640, height: 480 } });
    await page.waitForFunction(() => fixture.calls.some((call) =>
      call.cmd === "plugin:event|listen" && call.args.event === "pin:context-menu-action"));
    await page.mouse.click(48, 48, { button: "right" });
    await page.waitForFunction(() => fixture.calls.some((call) =>
      call.cmd === "pin_show_context_menu" && call.args.pinId === "abc"));
    const menuCall = await page.evaluate(() => fixture.calls.find((call) => call.cmd === "pin_show_context_menu"));
    assert.deepEqual(menuCall.args, {
      pinId: "abc",
      x: 48,
      y: 48,
      toolsVisible: false,
      shadowEnabled: true,
      opacity: 100,
      editing: false,
      canUndo: false,
      currentWidth: 640,
      currentHeight: 480,
      originalWidth: null,
      originalHeight: null,
      groups: [],
      currentGroup: "",
    });

    await page.evaluate(() => fixture.emit("pin:context-menu-action", { action: "tools" }));
    await page.waitForFunction(() => fixture.calls.some((call) =>
      call.cmd === "pin_tools_show" && call.args.pinId === "abc" && call.args.visible === true));

    await page.evaluate(() => fixture.emit("pin:context-menu-action", { action: "group:create" }));
    const groupDialog = page.getByRole("dialog");
    await groupDialog.waitFor();
    const groupName = page.getByPlaceholder("输入分组名称");
    await groupName.press("e");
    assert.equal(await groupName.inputValue(), "e", "typing in group name does not trigger pin shortcuts");
    await page.keyboard.press("Escape");
    await groupDialog.waitFor({ state: "hidden" });
    assert.equal(await page.evaluate(() => fixture.calls.some((call) => call.cmd === "pin_close")), false,
      "Escape closes the group dialog without closing the pin");
    assert.equal(await page.evaluate(() => fixture.calls.some((call) =>
      call.cmd === "pin_edit_state" && call.args.editing === true)), false,
    "typing in group name does not enter pin edit mode");

    await page.evaluate(() => fixture.emit("pin:context-menu-action", { action: "tools" }));
    await page.waitForFunction(() => fixture.calls.some((call) =>
      call.cmd === "pin_tools_show" && call.args.pinId === "abc" && call.args.visible === false));

    await page.evaluate(() => {
      fixture.ackToolsAction = true;
      fixture.emit("pin:context-menu-action", { action: "image:adjust" });
    });
    await page.waitForFunction(() => fixture.calls.some((call) =>
      call.cmd === "pin_tools_show" && call.args.pinId === "abc" && call.args.visible === true));
    await page.waitForFunction(() => fixture.calls.some((call) =>
      call.cmd === "plugin:event|listen" && call.args.event === "pin:tools-action-ack"));
    await page.waitForFunction(() => fixture.calls.some((call) =>
      call.cmd === "plugin:event|emit_to" && call.args.event === "pin:tools-action"));
    assert.equal(await page.evaluate(() => fixture.calls.find((call) =>
      call.cmd === "plugin:event|emit_to" && call.args.event === "pin:tools-action").args.payload), "adjust");
    await page.waitForTimeout(150);
    assert.equal(await page.evaluate(() => fixture.calls.filter((call) =>
      call.cmd === "plugin:event|emit_to" && call.args.event === "pin:tools-action").length), 1,
    "toolbar acknowledges the adjustment panel request");
    passed.push("原生右键菜单可按光标打开，工具条、分组和图像调整动作正常路由");
    await page.close();
  }

  {
    const page = await openMockPage("pin-tools-hidden", { viewport: { width: 160, height: 256 } });
    await page.waitForFunction(() => fixture.calls.some((call) => call.cmd === "pin_tools_state"));
    await settleLayout(page);
    assert.deepEqual(
      await page.evaluate(() => fixture.calls.find((call) => call.cmd === "pin_tools_state").args),
      { pinId: "hidden" },
    );
    assert.equal(await page.evaluate(() => fixture.calls.some((call) => call.cmd === "pin_tools_present")), false);
    await assertPinToolsReadyState(page, false, "initial hidden toolbar");
    passed.push("贴图工具初始隐藏，读取快照后等待真实显示请求再呈现");
    await page.close();
  }

  {
    const page = await openMockPage("pin-tools-jitter", { viewport: { width: 160, height: 256 } }, {
      deferPinToolsPresent: true,
    });
    await page.waitForFunction(() => fixture.calls.some((call) => call.cmd === "pin_tools_state"));
    await assertPinToolsReadyState(page, false, "normal/edit start");

    let revision = 1;
    for (let cycle = 0; cycle < 3; cycle += 1) {
      await presentPinToolsState(page, {
        revision,
        visible: true,
        editing: false,
        scaleMenuOpen: false,
      }, { width: 160, height: 256 }, `cycle ${cycle} normal`);
      const rail = await bounds(page, '.pin-tools-root [data-toolbar-part="floating-tool-rail"]');
      assert.ok(Math.abs(rail.left) <= 0.6, `cycle ${cycle} normal rail left ${rail.left}`);
      assert.ok(Math.abs(rail.top) <= 0.6, `cycle ${cycle} normal rail top ${rail.top}`);
      revision += 1;

      await presentPinToolsState(page, {
        revision,
        visible: true,
        editing: true,
        scaleMenuOpen: false,
      }, { width: 640, height: 160 }, `cycle ${cycle} editing`, true);
      const toolbar = await bounds(page, '[data-screenshot-part="annotation-toolbar"]');
      assert.equal(await page.getByRole("button", { name: "测量", exact: true }).count(), 0);
      assert.ok(toolbar.width > toolbar.height,
        `cycle ${cycle} editing toolbar should be horizontal (${toolbar.width}x${toolbar.height})`);
      assert.ok(Math.abs(toolbar.left) <= 0.6, `cycle ${cycle} editing toolbar left ${toolbar.left}`);
      assert.ok(Math.abs(toolbar.top - 4) <= 0.6, `cycle ${cycle} editing toolbar top ${toolbar.top}`);
      assertInside(toolbar, 640, 160, `cycle ${cycle} editing toolbar`);
      await assertNormalButtons(page, '[data-screenshot-part="annotation-toolbar"]', 30,
        `cycle ${cycle} editing toolbar`);
      if (cycle === 0) {
        await page.getByRole("button", { name: "直线", exact: true }).click();
        await page.getByRole("button", { name: "粗细" }).click();
        const slider = page.getByRole("slider", { name: "粗细" });
        await slider.waitFor();
        await slider.press("ArrowRight");
        assertInside(await bounds(page, ".annotation-width-card"), 640, 160, "pin width card");
        await page.keyboard.press("Escape");
        await slider.waitFor({ state: "hidden" });
        await chooseSetting(page, "线型", "虚线");
        const patches = await page.evaluate(() => fixture.calls.filter((call) =>
          call.cmd === "plugin:event|emit_to" && call.args.event === "pin:annotation-config"
        ).map((call) => call.args.payload));
        assert.deepEqual(patches, [{ strokeWidth: 5 }, { lineStyle: "dashed" }]);
        await page.getByRole("button", { name: "直线", exact: true }).click();
      }
      revision += 1;
    }
    passed.push("常规/编辑态连续往返 3 次，原生尺寸切换期间保持隐藏且左对齐无抖动");
    await page.close();
  }

  {
    const page = await openMockPage("pin-tools-stale", { viewport: { width: 160, height: 256 } }, {
      pinTools: { revision: 20, visible: false, editing: false, scaleMenuOpen: false },
      deferPinToolsPresent: true,
    });
    await page.waitForFunction(() => fixture.calls.some((call) => call.cmd === "pin_tools_state"));
    const presentCount = () => page.evaluate(() => fixture.calls.filter((call) =>
      call.cmd === "pin_tools_present").length);
    const presentRevisions = () => page.evaluate(() => fixture.calls
      .filter((call) => call.cmd === "pin_tools_present" && call.args.pinId === "stale")
      .map((call) => call.args.revision));

    await page.evaluate(() => fixture.setPinTools({
      revision: 19,
      visible: true,
      editing: true,
      scaleMenuOpen: false,
    }));
    await settleLayout(page);
    assert.equal(await presentCount(), 0, "older state revision does not request presentation");
    await assertPinToolsReadyState(page, false, "stale state");

    await page.evaluate(() => fixture.setPinTools({
      revision: 21,
      visible: true,
      editing: false,
      scaleMenuOpen: false,
    }));
    await waitForPinToolsPresentRequest(page, 21);
    await page.evaluate(() => fixture.setPinTools({
      revision: 22,
      visible: true,
      editing: true,
      scaleMenuOpen: false,
    }));
    await waitForPinToolsPresentRequest(page, 22);
    await page.evaluate(() => fixture.resolvePinToolsPresent(21, true));
    await settleLayout(page);
    await assertPinToolsReadyState(page, false, "stale present result");

    await page.setViewportSize({ width: 640, height: 160 });
    await page.evaluate(() => fixture.resolvePinToolsPresent(22, true));
    await waitForPinToolsReady(page);
    assert.ok(Math.abs((await bounds(page, '[data-screenshot-part="annotation-toolbar"]')).left) <= 0.6,
      "newest editing revision remains left-aligned");

    await page.evaluate(() => fixture.setPinTools({
      revision: 21,
      visible: false,
      editing: false,
      scaleMenuOpen: false,
    }));
    await settleLayout(page);
    await assertPinToolsReadyState(page, true, "pre-ready older event");
    assert.equal(await page.locator('[data-screenshot-part="annotation-toolbar"]').count(), 1);

    await page.evaluate(() => fixture.setPinTools({
      revision: 23,
      visible: false,
      editing: false,
      scaleMenuOpen: false,
    }));
    await page.waitForFunction(() => document.querySelector(".pin-tools-root")
      ?.getAttribute("data-pin-tools-ready") === "false");
    await settleLayout(page);
    await assertPinToolsReadyState(page, false, "closed toolbar");
    const presentBeforeReopen = await presentCount();

    await page.evaluate(() => fixture.setPinTools({
      revision: 22,
      visible: true,
      editing: false,
      scaleMenuOpen: false,
    }));
    await settleLayout(page);
    assert.equal(await presentCount(), presentBeforeReopen, "stale reopen does not present");
    await assertPinToolsReadyState(page, false, "stale reopen");

    await presentPinToolsState(page, {
      revision: 24,
      visible: true,
      editing: false,
      scaleMenuOpen: false,
    }, { width: 160, height: 256 }, "reopen");
    const reopenedRail = await bounds(page, '.pin-tools-root [data-toolbar-part="floating-tool-rail"]');
    assert.ok(Math.abs(reopenedRail.left) <= 0.6 && Math.abs(reopenedRail.top) <= 0.6,
      `reopen rail origin ${reopenedRail.left},${reopenedRail.top}`);
    assert.deepEqual((await presentRevisions()).filter((revision) => revision >= 21), [21, 22, 24]);
    passed.push("过期状态与过期展示回包被丢弃，关闭后同 revision 旧重开请求无效且新 revision 正常呈现");
    await page.close();
  }

}

try {
  await verifyTextBox();
  if (!process.argv.includes('--text-box')) await verifyLayouts();
  console.log(`Passed ${passed.length} screenshot layout groups:\n${passed.map((item) => `- ${item}`).join("\n")}`);
} finally {
  await browser.close();
}
