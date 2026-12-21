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
        if (cmd === "screenshot_overlay_ready") return null;
        if (cmd === "window_at_point") return null;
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

async function openOverlay(width, height, revision) {
  const page = await openMockPage("overlay-0", { viewport: { width, height } });
  await page.waitForFunction(() => fixture.calls.some((call) => call.cmd === "screenshot_pending_start"));
  await page.evaluate((payload) => fixture.emit("screenshot:start", payload), overlayPayload(revision, width, height));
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

try {
  {
    const page = await openOverlay(800, 600, 1);
    await selectRect(page, [40, 15], [190, 75]);
    const selection = await bounds(page, '[data-screenshot-part="selection-border"]');
    const action = await bounds(page, '[data-screenshot-part="action-bar"]');
    const toolbar = await bounds(page, '[data-screenshot-part="annotation-toolbar"]');
    assert.deepEqual([selection.left, selection.top, selection.width, selection.height], [40, 15, 150, 60]);
    assert.equal(await page.locator('[data-screenshot-part="action-bar"]').getAttribute("data-side"), "right");
    assert.ok(action.left >= selection.right, "small selection keeps action rail on the right");
    assert.ok(Math.abs(action.top - 8) <= 0.6, "top-limited rail clamps to the viewport margin");
    assert.ok(toolbar.top >= selection.bottom, "small selection keeps annotation bar below");
    assert.ok(Math.abs(toolbar.left - selection.left) <= 0.6, "annotation bar expands from selection left");
    assertInside(action, 800, 600, "small action bar");
    assertInside(toolbar, 800, 600, "small annotation bar");
    assertNoOverlap(action, toolbar, "small selection toolbars");
    await assertNormalButtons(page, '[data-screenshot-part="action-rail"]', 32, "small action rail");
    await assertNormalButtons(page, '[data-screenshot-part="annotation-toolbar"]', 30, "small annotation toolbar");
    passed.push("800x600 (40,15)-(190,75): 竖栏靠右、横栏左锚且无重叠");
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
    assert.ok(Math.abs(toolbar.left - 540) <= 0.6, "below bar starts at selection left");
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
    assert.ok(Math.abs(toolbar.left - 540) <= 0.6, "radius panel does not pull below bar away from selection left");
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
    assert.ok(Math.abs(toolbar.left - selection.left) <= 0.6, "above bar stays anchored to selection left");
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

    await page.evaluate(() => fixture.emit("pin:context-menu-action", { action: "image:adjust" }));
    await page.waitForFunction(() => fixture.calls.some((call) =>
      call.cmd === "pin_tools_show" && call.args.pinId === "abc" && call.args.visible === true));
    await page.waitForFunction(() => fixture.calls.some((call) =>
      call.cmd === "plugin:event|listen" && call.args.event === "pin:tools-action-ack"));
    await page.waitForFunction(() => fixture.calls.some((call) =>
      call.cmd === "plugin:event|emit_to" && call.args.event === "pin:tools-action"));
    await page.evaluate(() => fixture.emit("pin:tools-action-ack", "adjust"));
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
      assert.ok(toolbar.width > toolbar.height,
        `cycle ${cycle} editing toolbar should be horizontal (${toolbar.width}x${toolbar.height})`);
      assert.ok(Math.abs(toolbar.left) <= 0.6, `cycle ${cycle} editing toolbar left ${toolbar.left}`);
      assert.ok(Math.abs(toolbar.top - 4) <= 0.6, `cycle ${cycle} editing toolbar top ${toolbar.top}`);
      assertInside(toolbar, 640, 160, `cycle ${cycle} editing toolbar`);
      await assertNormalButtons(page, '[data-screenshot-part="annotation-toolbar"]', 30,
        `cycle ${cycle} editing toolbar`);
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

  console.log(`Passed ${passed.length} screenshot layout groups:\n${passed.map((item) => `- ${item}`).join("\n")}`);
} finally {
  await browser.close();
}
