import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);

let playwright;
if (process.env.NEXCLIP_PLAYWRIGHT) {
  playwright = require(process.env.NEXCLIP_PLAYWRIGHT);
} else {
  try {
    playwright = require("playwright");
  } catch {
    playwright = require("playwright-core");
  }
}

const { chromium } = playwright;
const rootDir = fileURLToPath(new URL("../", import.meta.url));
const viteBin = fileURLToPath(new URL("../node_modules/vite/bin/vite.js", import.meta.url));
const baseUrl = process.env.NEXCLIP_TEST_URL || "http://127.0.0.1:1437";
const results = [];
const layoutDiagnostics = [];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function startIsolatedServer() {
  if (process.env.NEXCLIP_TEST_URL) return () => {};
  const port = new URL(baseUrl).port || "1437";
  const child = spawn(
    process.execPath,
    [viteBin, "--host", "127.0.0.1", "--port", port, "--strictPort"],
    { cwd: rootDir, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
  );
  let logs = "";
  child.stdout.on("data", (chunk) => { logs += chunk.toString(); });
  child.stderr.on("data", (chunk) => { logs += chunk.toString(); });
  const cleanup = () => {
    if (!child.pid) return;
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/pid", String(child.pid), "/t", "/f"], {
        windowsHide: true,
        stdio: "ignore",
      });
    } else {
      child.kill("SIGTERM");
    }
  };
  for (let attempt = 0; attempt < 80; attempt++) {
    if (child.exitCode != null) {
      throw new Error(`Vite 提前退出 (${child.exitCode})\n${logs}`);
    }
    try {
      const response = await fetch(`${baseUrl}/scripts/transfer-harness.html`);
      if (response.ok) return cleanup;
    } catch {
      // Server still warming up.
    }
    await sleep(150);
  }
  cleanup();
  throw new Error(`独立 Vite 启动超时\n${logs}`);
}

async function openPage(browser) {
  const page = await browser.newPage({ viewport: { width: 820, height: 760 } });
  await page.addInitScript(() => {
    const now = Date.now();
    const imageDataUrl =
      "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='16' height='16'%3E"
      + "%3Crect width='16' height='16' fill='%232563EB'/%3E%3C/svg%3E";
    const state = window.fixture = {
      calls: [],
      listeners: new Map(),
      callbacks: new Map(),
      next: 1,
      messages: [
        {
          id: 1,
          text: "缓存文本消息",
          entryType: "Text",
          imagePath: null,
          origin: 2,
          isManual: true,
          deviceName: "Desktop",
          createdAt: now - 120_000,
          isFromSelf: true,
        },
        {
          id: 2,
          text: "",
          entryType: "Image",
          imagePath: imageDataUrl,
          origin: 1,
          isManual: true,
          deviceName: "Phone",
          createdAt: now - 110_000,
          isFromSelf: false,
        },
      ],
      files: [
        {
          fileId: "cached-received",
          fileName: "cached-report.pdf",
          size: 2.5 * 1024 * 1024,
          deviceId: "phone",
          deviceName: "Phone",
          createdAt: new Date(now - 300_000).toISOString(),
          downloadUrl: "",
          receivedAt: now - 300_000,
          isFromSelf: false,
        },
        {
          fileId: "cached-sent",
          fileName: "cached-upload.zip",
          size: 4096,
          deviceId: "phone",
          deviceName: "Phone",
          createdAt: new Date(now - 240_000).toISOString(),
          downloadUrl: "C:/fixture/cached-upload.zip",
          receivedAt: now - 240_000,
          isFromSelf: true,
        },
      ],
      offers: [],
      offerResponses: [],
      cancelCalls: [],
      downloadCalls: [],
      openCalls: [],
      saveImageCalls: [],
      uploadRuns: [],
      pendingUploads: new Map(),
      holdUploads: false,
      failPaths: new Set(["C:/fixture/fail.bin"]),
      refreshCalls: 0,
      fileQueries: 0,
      chatQueries: 0,
      devices: [
        { id: "self", name: "Desktop", online: true, isCurrent: true },
        { id: "phone", name: "Phone", online: true, lastSeenAt: null },
        { id: "tablet", name: "Tablet", online: false, lastSeenAt: new Date().toISOString() },
      ],
    };

    const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    state.emit = (event, payload) => {
      for (const [id, listener] of state.listeners) {
        if (listener.event === event) {
          state.callbacks.get(listener.handler)?.({ event, id, payload });
        }
      }
    };

    window.isTauri = true;
    window.__TAURI_INTERNALS__ = {
      metadata: {
        currentWindow: { label: "main" },
        currentWebview: { label: "main" },
      },
      transformCallback(fn) {
        const id = state.next++;
        state.callbacks.set(id, fn);
        return id;
      },
      unregisterCallback(id) {
        state.callbacks.delete(id);
      },
      convertFileSrc(filePath) {
        return filePath;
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
        if (cmd === "history_thumbnail" || cmd === "history_image_path") return imageDataUrl;
        if (cmd === "chat_query") {
          state.chatQueries += 1;
          return structuredClone(state.messages);
        }
        if (cmd === "chat_clear") {
          const includeTransferFiles = args.includeTransferFiles !== false;
          const removed = state.messages.length + (includeTransferFiles ? state.files.length : 0);
          state.messages = [];
          if (includeTransferFiles) state.files = [];
          return removed;
        }
        if (cmd === "transfer_files_query") {
          state.fileQueries += 1;
          return structuredClone(state.files);
        }
        if (cmd === "devices_cached") {
          return structuredClone(state.devices);
        }
        if (cmd === "sync_devices_refresh") {
          state.refreshCalls += 1;
          return;
        }
        if (cmd === "sync_pending_file_offers") {
          return structuredClone(state.offers);
        }
        if (cmd === "sync_respond_file_offer") {
          state.offerResponses.push(structuredClone(args));
          const offerId = args.offer?.offerId;
          if (offerId) state.offers = state.offers.filter((offer) => offer.offerId !== offerId);
          return;
        }
        if (cmd === "sync_cancel_file_transfer") {
          state.cancelCalls.push(structuredClone(args));
          const pending = state.pendingUploads.get(args.transferId);
          if (pending) {
            state.pendingUploads.delete(args.transferId);
            pending.reject(new Error("已取消"));
          }
          return;
        }
        if (cmd === "download_transfer_file") {
          state.downloadCalls.push(structuredClone(args));
          const savedPath = `C:/fixture/saved/${args.fileName}`;
          const file = state.files.find((item) => item.fileId === args.fileId);
          if (file) file.downloadUrl = savedPath;
          return savedPath;
        }
        if (cmd === "open_in_explorer") {
          state.openCalls.push(structuredClone(args));
          return;
        }
        if (cmd === "save_image_as") {
          state.saveImageCalls.push(structuredClone(args));
          return `C:/fixture/images/${args.id}.png`;
        }
        if (cmd === "pick_files" || cmd === "pick_images") {
          return [];
        }
        if (cmd === "sync_send_text") {
          const id = state.messages.reduce((max, item) => Math.max(max, item.id), 0) + 1;
          const message = {
            id,
            text: args.text,
            entryType: "Text",
            imagePath: null,
            origin: 2,
            isManual: true,
            deviceName: "Desktop",
            createdAt: Date.now(),
            isFromSelf: true,
          };
          state.messages.push(message);
          state.emit("clipboard-changed", message);
          return { id };
        }
        if (cmd === "sync_send_file") {
          const total = args.inlineFileBase64 ? atob(args.inlineFileBase64).length : 2048;
          const run = { ...args, total };
          state.uploadRuns.push(run);
          state.emit("transfer-progress", {
            transferId: args.transferId,
            sentBytes: 0,
            totalBytes: total,
            percent: 0,
          });
          if (state.failPaths.has(args.filePath)) {
            state.failPaths.delete(args.filePath);
            await delay(10);
            throw new Error("simulated upload failure");
          }
          if (state.holdUploads) {
            await new Promise((resolve, reject) => {
              state.pendingUploads.set(args.transferId, { resolve, reject });
            });
          }
          await delay(10);
          state.emit("transfer-progress", {
            transferId: args.transferId,
            sentBytes: total,
            totalBytes: total,
            percent: 100,
          });
          const slash = Math.max(args.filePath.lastIndexOf("/"), args.filePath.lastIndexOf("\\"));
          const fileName = args.inlineFileName || args.filePath.slice(slash + 1);
          const target = state.devices.find((device) => device.id === args.targetDeviceIds?.[0]);
          const file = {
            fileId: `file-${state.files.length + 1}`,
            fileName,
            size: total,
            deviceId: target?.id ?? "phone",
            deviceName: target?.name ?? "Phone",
            createdAt: new Date().toISOString(),
            downloadUrl: `C:/fixture/sent/${fileName}`,
            receivedAt: Date.now(),
            isFromSelf: true,
          };
          state.files.push(file);
          state.emit("file-transferred", file);
          return structuredClone(file);
        }
      },
    };
  });

  await page.goto(`${baseUrl}/scripts/transfer-harness.html`);
  await page.locator(".chat-composer textarea").waitFor();
  await page.getByRole("button", { name: "Phone · 在线", exact: true }).waitFor();
  await page.waitForTimeout(160);
  return page;
}

const toggleMounted = (page) =>
  page.evaluate(() => window.dispatchEvent(new Event("transfer-harness-toggle")));

function fileModal(page) {
  return page.locator(".ant-modal-content")
    .filter({ has: page.locator(".ant-modal-title", { hasText: "文件互传" }) })
    .last();
}

function readFileModalLayout(modal) {
  return modal.evaluate((content) => {
    const normalize = (value) => (value || "").replace(/\s+/g, "");
    const rectOf = (element) => {
      if (!element) return null;
      const rect = element.getBoundingClientRect();
      return {
        top: rect.top,
        bottom: rect.bottom,
        left: rect.left,
        right: rect.right,
        width: rect.width,
        height: rect.height,
      };
    };
    const isVisible = (element) => {
      if (!element) return false;
      const style = getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      if (
        style.display === "none"
        || style.visibility === "hidden"
        || parseFloat(style.opacity) <= 0
        || rect.width <= 0
        || rect.height <= 0
      ) return false;
      const hit = document.elementFromPoint(
        rect.left + rect.width / 2,
        rect.top + rect.height / 2,
      );
      return hit === element || element.contains(hit);
    };

    const footer = content.querySelector(".ant-modal-footer");
    const actions = footer?.querySelector(".file-transfer-modal-actions") ?? null;
    const buttons = actions ? [...actions.querySelectorAll("button")] : [];
    const closeButton = buttons.find((button) => normalize(button.textContent) === "关闭") ?? null;
    const sendButton = buttons.find((button) => normalize(button.textContent) === "发送文件") ?? null;
    const body = content.querySelector(".ant-modal-body");
    const history = content.querySelector(".file-transfer-history");
    const contentRect = rectOf(content);

    return {
      viewport: { width: window.innerWidth, height: window.innerHeight },
      content: contentRect,
      centerOffset: contentRect
        ? (contentRect.top + contentRect.bottom) / 2 - window.innerHeight / 2
        : null,
      footer: rectOf(footer),
      footerVisible: isVisible(footer),
      close: { rect: rectOf(closeButton), visible: isVisible(closeButton) },
      send: { rect: rectOf(sendButton), visible: isVisible(sendButton) },
      body: body
        ? {
          clientHeight: body.clientHeight,
          scrollHeight: body.scrollHeight,
          scrollTop: body.scrollTop,
          overflowY: getComputedStyle(body).overflowY,
        }
        : null,
      history: history
        ? { clientWidth: history.clientWidth, scrollWidth: history.scrollWidth }
        : null,
      historyCount: content.querySelectorAll(".file-transfer-history-item").length,
      taskCount: content.querySelectorAll(".transfer-task").length,
    };
  });
}

async function waitForStableViewportLayout(page, modal, viewport) {
  await page.setViewportSize(viewport);
  await page.waitForFunction(({ width, height }) =>
    window.innerWidth === width && window.innerHeight === height, viewport);
  await page.waitForTimeout(220);

  let previous = null;
  let stableSamples = 0;
  for (let attempt = 0; attempt < 40; attempt++) {
    const current = await modal.evaluate((content) => {
      const body = content.querySelector(".ant-modal-body");
      if (body && body.scrollTop !== 0) body.scrollTop = 0;
      return new Promise((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => {
          const rect = content.getBoundingClientRect();
          resolve({
            top: rect.top,
            bottom: rect.bottom,
            left: rect.left,
            right: rect.right,
            bodyClientHeight: body?.clientHeight ?? 0,
            bodyScrollHeight: body?.scrollHeight ?? 0,
          });
        }));
      });
    });
    if (
      previous
      && ["top", "bottom", "left", "right", "bodyClientHeight", "bodyScrollHeight"]
        .every((key) => Math.abs(current[key] - previous[key]) <= 0.5)
    ) {
      stableSamples += 1;
      if (stableSamples >= 3) return current;
    } else {
      stableSamples = 0;
    }
    previous = current;
    await page.waitForTimeout(50);
  }
  throw new Error(`Modal 在 ${viewport.width}x${viewport.height} 下布局未稳定`);
}

function assertWithinViewport(rect, viewport, label) {
  assert.ok(rect, `${label} 不存在`);
  assert.ok(
    rect.top >= -0.5 && rect.bottom <= viewport.height + 0.5,
    `${label} 垂直越界: top=${rect.top.toFixed(2)}, bottom=${rect.bottom.toFixed(2)}, viewport=${viewport.height}`,
  );
  assert.ok(
    rect.left >= -0.5 && rect.right <= viewport.width + 0.5,
    `${label} 水平越界: left=${rect.left.toFixed(2)}, right=${rect.right.toFixed(2)}, viewport=${viewport.width}`,
  );
}

function assertFooterInViewport(layout, viewport, label) {
  assert.equal(layout.footerVisible, true, `${label} footer 不可见`);
  assertWithinViewport(layout.footer, viewport, `${label} footer`);
  for (const [name, button] of [["关闭", layout.close], ["发送文件", layout.send]]) {
    assert.equal(button.visible, true, `${label} ${name} 按钮不可见`);
    assertWithinViewport(button.rect, viewport, `${label} ${name} 按钮`);
  }
}

async function openFileModal(page) {
  await page.locator(".chat-composer").getByRole("button", { name: "发送文件", exact: true }).click();
  const modal = fileModal(page);
  await modal.waitFor({ state: "visible" });
  await modal.locator(".ant-modal-title").filter({ hasText: "文件互传" }).first().waitFor();
  return modal;
}

async function ensureFileModal(page) {
  const existing = fileModal(page);
  if (await existing.isVisible().catch(() => false)) return existing;
  return openFileModal(page);
}

async function closeFileModal(modal) {
  const closeButton = modal.locator(".file-transfer-modal-actions")
    .getByRole("button", { name: "关闭", exact: true });
  if (await closeButton.count()) {
    await closeButton.first().click();
  } else {
    await modal.locator(".ant-modal-close").click();
  }
  await modal.waitFor({ state: "hidden" });
}

function historyItem(modal, fileName) {
  return modal.locator(".file-transfer-history .file-transfer-history-item")
    .filter({ hasText: fileName })
    .first();
}

async function readHistoryCard(item) {
  return item.evaluate((element) => {
    const normalize = (value) => (value || "").replace(/\s+/g, " ").trim();
    const attributes = [element, ...element.querySelectorAll("[title], [aria-label]")]
      .flatMap((node) => [node.getAttribute("title"), node.getAttribute("aria-label")])
      .filter(Boolean)
      .join(" ");
    return {
      text: normalize(element.innerText),
      attributes: normalize(attributes),
    };
  });
}

async function waitForHistoryPath(page, fileName, expectedPath) {
  await page.waitForFunction(({ name, target }) => {
    const items = [...document.querySelectorAll(".file-transfer-history-item")];
    const item = items.find((element) => element.innerText.includes(name));
    if (!item) return false;
    const values = [
      item.innerText,
      ...[item, ...item.querySelectorAll("[title], [aria-label]")].flatMap((node) => [
        node.getAttribute("title"),
        node.getAttribute("aria-label"),
      ]),
    ].filter(Boolean).join(" ");
    return values.includes(target);
  }, { name: fileName, target: expectedPath }, { timeout: 5000 });
}

async function chooseOnlineDevice(page, modal, deviceName) {
  const select = modal.locator(".transfer-device-select").first();
  if (await select.count()) {
    await select.click();
    const dropdown = page.locator(".ant-select-dropdown:visible").last();
    await dropdown.waitFor({ state: "visible" });
    const options = dropdown.locator(".ant-select-item-option");
    const tablet = options.filter({ hasText: "Tablet" }).first();
    if (await tablet.count()) {
      const disabled = await tablet.evaluate((element) =>
        element.getAttribute("aria-disabled") === "true"
        || element.classList.contains("ant-select-item-option-disabled"));
      assert.equal(disabled, true, "离线设备不应可选");
    }
    await options.filter({ hasText: deviceName }).first().click();
    await modal.getByText("已选择 1 台接收设备", { exact: true }).waitFor();
    return;
  }
  await modal.getByRole("button", { name: new RegExp(deviceName) }).first().click();
}

const readChip = (locator) => locator.evaluate((element) => {
  const status = element.querySelector(".device-chip-status");
  const dot = element.querySelector(".device-dot");
  const visible = (node) => {
    if (!node) return false;
    const style = getComputedStyle(node);
    const bounds = node.getBoundingClientRect();
    return style.display !== "none"
      && style.visibility !== "hidden"
      && parseFloat(style.opacity) > 0
      && bounds.width > 0
      && bounds.height > 0;
  };
  return {
    ariaLabel: element.getAttribute("aria-label"),
    innerText: element.innerText.trim(),
    statusText: status?.textContent?.trim() ?? null,
    statusVisible: visible(status),
    dotVisible: visible(dot),
    dotColor: dot ? getComputedStyle(dot).backgroundColor : null,
  };
});

async function runChecks(browser) {
  const page = await openPage(browser);
  const composer = page.locator(".chat-composer textarea");
  const chatScroll = page.locator(".chat-scroll");

  await chatScroll.getByText("缓存文本消息", { exact: true }).waitFor();
  await chatScroll.locator('img[alt="互传图片"]').waitFor();
  assert.equal(await chatScroll.locator('img[alt="互传图片"]').count(), 1);
  assert.equal(await chatScroll.locator(".chat-file-bubble").count(), 0);
  const initialChatText = await chatScroll.innerText();
  assert.equal(initialChatText.includes("cached-report.pdf"), false);
  assert.equal(initialChatText.includes("cached-upload.zip"), false);
  results.push("缓存文件不进入 .chat-scroll，文本与图片消息照常显示");

  const toolbar = page.locator(".transfer-toolbar");
  const allDevices = toolbar.getByRole("button", { name: /所有设备/ });
  const onlinePhone = toolbar.getByRole("button", { name: "Phone · 在线", exact: true });
  const offlineTablet = toolbar.getByRole("button", { name: "Tablet · 离线", exact: true });
  assert.equal(await allDevices.count(), 1);
  assert.equal(await onlinePhone.count(), 1);
  assert.equal(await offlineTablet.count(), 1);
  const phoneInfo = await readChip(onlinePhone);
  assert.equal(phoneInfo.ariaLabel, "Phone · 在线");
  assert.equal(phoneInfo.statusVisible, false);
  assert.equal(phoneInfo.dotVisible, true);
  assert.equal(phoneInfo.dotColor, "rgb(74, 222, 128)");
  assert.equal(phoneInfo.innerText.includes("在线"), false);
  const tabletInfo = await readChip(offlineTablet);
  assert.equal(tabletInfo.ariaLabel, "Tablet · 离线");
  assert.equal(tabletInfo.statusText, "离线");
  assert.equal(tabletInfo.statusVisible, true);
  assert.equal(tabletInfo.innerText.includes("离线"), true);

  const bar = toolbar.locator(".device-chip-bar");
  await page.evaluate(() => fixture.emit("devices-changed", [
    ...fixture.devices,
    ...Array.from({ length: 10 }, (_, i) => ({ id: "extra-" + i, name: "Device " + i, online: true })),
  ]));
  await bar.getByText("Device 9", { exact: true }).waitFor({ state: "attached" });
  assert.ok(await bar.evaluate(el => el.scrollWidth > el.clientWidth
    && el.clientHeight === el.offsetHeight && getComputedStyle(el, "::-webkit-scrollbar").display === "none"));
  const chatTop = await chatScroll.evaluate(el => el.scrollTop);
  await onlinePhone.hover();
  await page.mouse.wheel(0, 100);
  await page.waitForFunction(() => document.querySelector(".device-chip-bar").scrollLeft > 0);
  await page.mouse.wheel(0, -100);
  await page.waitForFunction(() => document.querySelector(".device-chip-bar").scrollLeft === 0);
  await page.mouse.wheel(80, 0);
  await page.waitForFunction(() => document.querySelector(".device-chip-bar").scrollLeft > 0);
  assert.equal(await chatScroll.evaluate(el => el.scrollTop), chatTop);
  assert.equal(await bar.locator('[aria-pressed="true"]').count(), 0);
  await page.evaluate(() => fixture.emit("devices-changed", fixture.devices));
  await bar.getByText("Device 9", { exact: true }).waitFor({ state: "detached" });
  results.push("设备栏隐藏滚动条，滚轮双向横移并保留原生横滚，不改变接收设备或聊天位置");

  let modal = await openFileModal(page);
  await modal.locator(".file-transfer-history").waitFor();
  let historyItems = modal.locator(".file-transfer-history .file-transfer-history-item");
  await historyItems.first().waitFor();
  assert.equal(await historyItems.count(), 2);
  assert.equal(await modal.getByText("所有设备", { exact: true }).count(), 0);

  const receivedCard = historyItem(modal, "cached-report.pdf");
  const sentCard = historyItem(modal, "cached-upload.zip");
  const receivedInfo = await readHistoryCard(receivedCard);
  assert.match(receivedInfo.text, /收到/);
  assert.match(receivedInfo.text, /Phone/);
  assert.match(receivedInfo.text, /2\.5 MB/);
  assert.match(receivedInfo.text, /(\d{1,2}:\d{2}|今天|分钟前|刚刚)/);
  const sentInfo = await readHistoryCard(sentCard);
  assert.match(sentInfo.text, /发出/);
  assert.match(sentInfo.text, /Phone/);
  assert.match(sentInfo.text, /4 KB/);
  assert.match(sentInfo.text, /(\d{1,2}:\d{2}|今天|分钟前|刚刚)/);
  assert.ok(
    `${sentInfo.text} ${sentInfo.attributes}`.includes("C:/fixture/cached-upload.zip"),
    "已有路径应显示在历史卡",
  );
  assert.equal(await receivedCard.getByRole("button", { name: "保存文件 cached-report.pdf" }).count(), 1);
  assert.equal(await receivedCard.getByRole("button", { name: "打开文件 cached-report.pdf" }).count(), 1);
  assert.equal(await receivedCard.getByRole("button", { name: "打开文件 cached-report.pdf" }).isDisabled(), true);
  results.push("文件互传模态框历史卡展示收发、设备、大小、时间与路径操作");

  for (const viewport of [
    { width: 420, height: 560 },
    { width: 320, height: 420 },
    { width: 820, height: 760 },
  ]) {
    const label = `${viewport.width}x${viewport.height}`;
    await waitForStableViewportLayout(page, modal, viewport);
    const layout = await readFileModalLayout(modal);
    assertWithinViewport(layout.content, viewport, `${label} modal-content`);
    assert.ok(
      Math.abs(layout.centerOffset) <= 20,
      `${label} content 垂直中心偏差 ${layout.centerOffset.toFixed(2)}px 超过 20px`,
    );
    assertFooterInViewport(layout, viewport, label);
    assert.ok(
      layout.history.scrollWidth <= layout.history.clientWidth + 1,
      `${label} 历史区域横向溢出`,
    );
    layoutDiagnostics.push({
      viewport: label,
      content: {
        top: Number(layout.content.top.toFixed(2)),
        bottom: Number(layout.content.bottom.toFixed(2)),
        left: Number(layout.content.left.toFixed(2)),
        right: Number(layout.content.right.toFixed(2)),
      },
      centerOffset: Number(layout.centerOffset.toFixed(2)),
      footer: {
        top: Number(layout.footer.top.toFixed(2)),
        bottom: Number(layout.footer.bottom.toFixed(2)),
      },
      close: {
        top: Number(layout.close.rect.top.toFixed(2)),
        bottom: Number(layout.close.rect.bottom.toFixed(2)),
      },
      send: {
        top: Number(layout.send.rect.top.toFixed(2)),
        bottom: Number(layout.send.rect.bottom.toFixed(2)),
      },
    });
  }
  results.push("420x560、320x420 与 820x760 下模态框 content 居中，footer 关闭/发送按钮始终可见且无横向溢出");

  await receivedCard.getByRole("button", { name: "保存文件 cached-report.pdf" }).click();
  await page.waitForFunction(() =>
    fixture.downloadCalls.some((call) => call.fileId === "cached-received"));
  const saveCall = await page.evaluate(() =>
    fixture.downloadCalls.find((call) => call.fileId === "cached-received"));
  assert.deepEqual(saveCall, { fileId: "cached-received", fileName: "cached-report.pdf" });
  const savedPath = "C:/fixture/saved/cached-report.pdf";
  await waitForHistoryPath(page, "cached-report.pdf", savedPath);
  const openButton = receivedCard.getByRole("button", { name: "打开文件 cached-report.pdf" });
  assert.equal(await openButton.isDisabled(), false);
  await openButton.click();
  await page.waitForFunction((target) =>
    fixture.openCalls.some((call) => call.path === target), savedPath);
  const openCall = await page.evaluate((target) =>
    fixture.openCalls.find((call) => call.path === target), savedPath);
  assert.deepEqual(openCall, { path: savedPath });
  results.push("历史卡保存调用 download_transfer_file，路径打开调用 open_in_explorer");

  await closeFileModal(modal);
  modal = await openFileModal(page);
  historyItems = modal.locator(".file-transfer-history .file-transfer-history-item");
  assert.equal(await historyItems.count(), 2);
  await waitForHistoryPath(page, "cached-report.pdf", savedPath);
  results.push("关闭并重开文件互传模态框后历史与已保存路径仍保留");

  await closeFileModal(modal);
  await toggleMounted(page);
  await page.waitForFunction(() => !document.querySelector(".chat-composer textarea"));
  await toggleMounted(page);
  await page.locator(".chat-composer textarea").waitFor();
  await page.getByRole("button", { name: "Phone · 在线", exact: true }).waitFor();
  await chatScroll.getByText("缓存文本消息", { exact: true }).waitFor();
  modal = await openFileModal(page);
  assert.equal(await modal.locator(".file-transfer-history .file-transfer-history-item").count(), 2);
  await waitForHistoryPath(page, "cached-report.pdf", savedPath);
  results.push("组件卸载重挂后聊天记录、文件历史和保存路径均从缓存恢复");

  await closeFileModal(modal);
  await page.evaluate(() => {
    fixture.holdUploads = true;
    fixture.emit("tauri://drag-drop", {
      paths: ["C:/fixture/dropped-report.bin"],
      position: { x: 10, y: 10 },
    });
  });
  modal = fileModal(page);
  await modal.waitFor({ state: "visible" });
  await modal.locator(".file-transfer-modal-file").filter({ hasText: "dropped-report.bin" }).waitFor();
  assert.equal(await page.evaluate(() =>
    fixture.calls.some((call) => call.cmd === "sync_send_file")), false);
  const sendModalButton = modal.getByRole("button", { name: "发送文件", exact: true });
  assert.equal(await sendModalButton.isDisabled(), true);
  await chooseOnlineDevice(page, modal, "Phone");
  assert.equal(await sendModalButton.isDisabled(), false);
  await sendModalButton.click();
  await page.waitForFunction(() => fixture.uploadRuns.length === 1);
  const firstRun = await page.evaluate(() => fixture.uploadRuns[0]);
  assert.deepEqual(firstRun.targetDeviceIds, ["phone"]);
  assert.equal(firstRun.filePath, "C:/fixture/dropped-report.bin");
  results.push("拖拽仅打开文件互传模态框，选定一台在线设备后点发送文件才调用 sync_send_file");

  const activeTask = modal.locator(".transfer-task")
    .filter({ hasText: "dropped-report.bin" })
    .first();
  await activeTask.waitFor();
  assert.equal(await page.locator(".chat-bottom-dock .transfer-task").count(), 0);
  const outsideTaskCount = await page.evaluate(() =>
    [...document.querySelectorAll(".transfer-task")]
      .filter((element) => !element.closest(".ant-modal")).length);
  assert.equal(outsideTaskCount, 0);
  await page.evaluate((transferId) => {
    fixture.emit("transfer-progress", {
      transferId,
      sentBytes: 1024,
      totalBytes: 2048,
      percent: 50,
    });
  }, firstRun.transferId);
  await activeTask.getByText("50%", { exact: true }).waitFor();
  assert.equal(
    await activeTask.locator(".transfer-progress-fill").first().evaluate((element) => element.style.width),
    "50%",
  );
  await activeTask.getByRole("button", { name: "取消发送 dropped-report.bin", exact: true }).click();
  await page.waitForFunction((transferId) =>
    fixture.cancelCalls.some((call) => call.transferId === transferId), firstRun.transferId);
  const cancelCall = await page.evaluate((transferId) =>
    fixture.cancelCalls.find((call) => call.transferId === transferId), firstRun.transferId);
  assert.deepEqual(cancelCall, { transferId: firstRun.transferId });
  await activeTask.getByText("已取消", { exact: true }).waitFor();
  await page.evaluate(() => { fixture.holdUploads = false; });
  results.push("发送进度、取消按钮与任务状态全部位于文件互传模态框并走真实 invoke");

  await page.evaluate(() => {
    fixture.emit("tauri://drag-drop", {
      paths: ["C:/fixture/fail.bin"],
      position: { x: 10, y: 10 },
    });
  });
  modal = fileModal(page);
  await modal.locator(".file-transfer-modal-file").filter({ hasText: "fail.bin" }).waitFor();
  await chooseOnlineDevice(page, modal, "Phone");
  await modal.getByRole("button", { name: "发送文件", exact: true }).click();
  await page.waitForFunction(() => fixture.uploadRuns.length === 2);
  const errorTask = modal.locator(".transfer-task.error").filter({ hasText: "fail.bin" }).first();
  await errorTask.waitFor();
  assert.equal(await errorTask.getByRole("button", { name: "重试", exact: true }).count(), 1);
  await errorTask.getByRole("button", { name: "重试", exact: true }).click();
  await page.waitForFunction(() => fixture.uploadRuns.length === 3);
  const retryRun = await page.evaluate(() => fixture.uploadRuns[2]);
  assert.deepEqual(retryRun.targetDeviceIds, ["phone"]);
  await historyItem(modal, "fail.bin").waitFor();
  await waitForHistoryPath(page, "fail.bin", "C:/fixture/sent/fail.bin");
  await page.waitForFunction(() => {
    const tasks = [...document.querySelectorAll(".ant-modal-content .transfer-task")];
    return !tasks.some((element) => element.innerText.includes("fail.bin"));
  }, undefined, { timeout: 7000 });
  results.push("模态框内失败项可重试，成功后写入文件历史并自动收起任务");

  await page.evaluate(() => {
    const liveFile = {
      fileId: "live-arrival",
      fileName: "live-arrival.txt",
      size: 1024,
      deviceId: "phone",
      deviceName: "Phone",
      createdAt: new Date().toISOString(),
      downloadUrl: "C:/fixture/live-arrival.txt",
      receivedAt: Date.now(),
      isFromSelf: false,
    };
    fixture.files.push(liveFile);
    fixture.emit("file-transferred", liveFile);
  });
  await historyItem(modal, "live-arrival.txt").waitFor();
  const liveInfo = await readHistoryCard(historyItem(modal, "live-arrival.txt"));
  assert.match(liveInfo.text, /收到/);
  assert.ok(`${liveInfo.text} ${liveInfo.attributes}`.includes("C:/fixture/live-arrival.txt"));
  await page.waitForFunction(() =>
    document.querySelectorAll(".file-transfer-history .file-transfer-history-item").length === 4);
  const fileNames = [
    "cached-report.pdf",
    "cached-upload.zip",
    "fail.bin",
    "live-arrival.txt",
  ];
  const chatTextWithFiles = await chatScroll.innerText();
  for (const fileName of fileNames) {
    assert.equal(chatTextWithFiles.includes(fileName), false, `${fileName} 不应进入聊天列表`);
  }
  results.push("file-transferred 实时追加模态框历史，且所有文件记录均不污染 .chat-scroll");

  await closeFileModal(modal);
  modal = await openFileModal(page);
  assert.equal(await modal.locator(".file-transfer-history .file-transfer-history-item").count(), 4);
  await historyItem(modal, "live-arrival.txt").waitFor();
  results.push("实时新增的文件记录在关闭重开模态框后仍存在");

  await page.evaluate(() => {
    const offer = {
      offerId: "offer-live",
      fileId: "incoming-live",
      fileName: "incoming-offer.txt",
      size: 10240,
      sha256: "fixture-sha256",
      deviceId: "phone",
      deviceName: "Phone",
      ip: null,
      targetDeviceIds: [],
      transferPort: null,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    };
    fixture.offers = [offer];
    fixture.emit("file-transfer-offer", offer);
  });
  const offerModal = page.locator(".ant-modal-content:visible")
    .filter({ hasText: "incoming-offer.txt" })
    .last();
  await offerModal.waitFor({ state: "visible" });
  await offerModal.getByRole("button", { name: /^接\s*受$/ }).click();
  await page.waitForFunction(() => fixture.offerResponses.length === 1);
  const offerResponse = await page.evaluate(() => fixture.offerResponses[0]);
  assert.equal(offerResponse.offer.offerId, "offer-live");
  assert.equal(offerResponse.accept, true);
  modal = await ensureFileModal(page);
  await page.evaluate(() => {
    fixture.emit("transfer-progress", {
      transferId: "receive:offer-live",
      direction: "receive",
      offerId: "offer-live",
      fileId: "incoming-live",
      fileName: "incoming-offer.txt",
      sentBytes: 4096,
      receivedBytes: 4096,
      totalBytes: 10240,
      percent: 40,
      status: "receiving",
    });
  });
  const receiveTask = modal.locator(".transfer-task")
    .filter({ hasText: "incoming-offer.txt" })
    .first();
  await receiveTask.waitFor();
  await receiveTask.getByText("40%", { exact: true }).waitFor();
  await receiveTask.getByRole("button", { name: "取消接收 incoming-offer.txt", exact: true }).click();
  await page.waitForFunction(() =>
    fixture.cancelCalls.some((call) => String(call.transferId).includes("offer-live")));
  const receiveCancel = await page.evaluate(() =>
    fixture.cancelCalls.find((call) => String(call.transferId).includes("offer-live")));
  assert.ok(String(receiveCancel.transferId).includes("offer-live"));
  await receiveTask.getByText("已取消", { exact: true }).waitFor();
  results.push("接收 offer 接受、接收进度与取消均走真实 mock 协议");

  await closeFileModal(modal);

  await composer.fill("line one");
  await composer.press("Shift+Enter");
  await composer.type("line two");
  assert.equal(await composer.inputValue(), "line one\nline two");
  await composer.press("Enter");
  await page.waitForTimeout(100);
  assert.equal(await page.evaluate(() =>
    fixture.calls.filter((call) => call.cmd === "sync_send_text").length), 0);
  assert.equal(await composer.inputValue(), "line one\nline two");

  let phoneChip = toolbar.getByRole("button", { name: "Phone · 在线", exact: true });
  let tabletChip = toolbar.getByRole("button", { name: "Tablet · 离线", exact: true });
  await phoneChip.click();
  await tabletChip.click();
  assert.equal(await phoneChip.getAttribute("aria-pressed"), "true");
  assert.equal(await tabletChip.getAttribute("aria-pressed"), "true");

  await toggleMounted(page);
  await page.waitForFunction(() => !document.querySelector(".chat-composer textarea"));
  await toggleMounted(page);
  phoneChip = page.getByRole("button", { name: "Phone · 在线", exact: true });
  tabletChip = page.getByRole("button", { name: "Tablet · 离线", exact: true });
  await phoneChip.waitFor();
  await tabletChip.waitFor();
  assert.equal(await composer.inputValue(), "line one\nline two");
  assert.equal(await phoneChip.getAttribute("aria-pressed"), "true");
  assert.equal(await tabletChip.getAttribute("aria-pressed"), "true");
  results.push("多设备选择、草稿和 Shift+Enter 多行内容在卸载重挂后保留");

  await composer.press("Enter");
  await page.waitForFunction(() =>
    fixture.calls.filter((call) => call.cmd === "sync_send_text").length === 1);
  const sentText = await page.evaluate(() =>
    fixture.calls.find((call) => call.cmd === "sync_send_text").args);
  assert.equal(sentText.text, "line one\nline two");
  assert.deepEqual(sentText.targetDeviceIds, ["phone", "tablet"]);
  assert.equal(await composer.inputValue(), "");
  await page.waitForFunction(() =>
    document.querySelector(".chat-scroll")?.innerText.includes("line one"));
  results.push("Enter 仍将多行文本发送给多台所选设备并显示在聊天列表");

  await page.evaluate(() => {
    fixture.devices = fixture.devices.map((device) =>
      device.id === "tablet" ? { ...device, online: true } : device);
    fixture.emit("devices-changed", fixture.devices);
  });
  const onlineTablet = toolbar.getByRole("button", { name: "Tablet · 在线", exact: true });
  await onlineTablet.waitFor();
  const onlineTabletInfo = await readChip(onlineTablet);
  assert.equal(onlineTabletInfo.statusVisible, false);
  assert.equal(onlineTabletInfo.dotVisible, true);
  assert.equal(onlineTabletInfo.dotColor, "rgb(74, 222, 128)");
  const refreshBefore = await page.evaluate(() => fixture.refreshCalls);
  await page.getByRole("button", { name: "刷新在线状态" }).click();
  await page.waitForFunction((before) => fixture.refreshCalls > before, refreshBefore);

  await allDevices.click();
  assert.equal(await allDevices.getAttribute("aria-pressed"), "true");
  assert.equal(await phoneChip.getAttribute("aria-pressed"), "false");
  assert.equal(await onlineTablet.getAttribute("aria-pressed"), "false");
  await composer.fill("broadcast hello");
  await composer.press("Enter");
  await page.waitForFunction(() =>
    fixture.calls.filter((call) => call.cmd === "sync_send_text").length === 2);
  const broadcastText = await page.evaluate(() =>
    fixture.calls.filter((call) => call.cmd === "sync_send_text").at(-1).args);
  assert.equal(broadcastText.text, "broadcast hello");
  assert.deepEqual(broadcastText.targetDeviceIds, []);

  await page.evaluate(() => {
    const imageDataUrl =
      "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='16' height='16'%3E"
      + "%3Crect width='16' height='16' fill='%23F97316'/%3E%3C/svg%3E";
    fixture.messages.push({
      id: 3,
      text: "",
      entryType: "Image",
      imagePath: imageDataUrl,
      origin: 1,
      isManual: true,
      deviceName: "Phone",
      createdAt: Date.now(),
      isFromSelf: false,
    });
    fixture.emit("clipboard-changed", null);
  });
  await page.waitForFunction(() =>
    document.querySelectorAll(".chat-scroll img[alt=\"互传图片\"]").length === 2);
  results.push("在线状态刷新、文本多选/广播和实时图片消息仍保留在聊天流程");

  const clearChatButton = toolbar.getByRole("button", { name: "清空聊天记录", exact: true });
  await clearChatButton.click();
  const confirmClear = page.locator(".ant-popover:visible")
    .getByRole("button", { name: /^清\s*空$/ })
    .last();
  await confirmClear.waitFor({ state: "visible" });
  await confirmClear.click();
  await page.waitForFunction(() =>
    fixture.calls.some((call) => call.cmd === "chat_clear"));
  const clearCall = await page.evaluate(() =>
    fixture.calls.find((call) => call.cmd === "chat_clear"));
  assert.deepEqual(clearCall.args, { includeTransferFiles: false });
  await page.waitForFunction(() =>
    !document.querySelector(".chat-scroll")?.innerText.includes("缓存文本消息"));
  assert.equal(await page.locator('.chat-scroll img[alt="互传图片"]').count(), 0);
  assert.equal(await page.evaluate(() => fixture.files.length), 4);
  const chatAfterClear = await chatScroll.innerText();
  for (const fileName of fileNames) {
    assert.equal(chatAfterClear.includes(fileName), false);
  }

  modal = await openFileModal(page);
  historyItems = modal.locator(".file-transfer-history .file-transfer-history-item");
  await historyItems.first().waitFor();
  assert.equal(await historyItems.count(), 4);
  for (const fileName of fileNames) {
    await historyItem(modal, fileName).waitFor();
  }
  results.push("清空聊天记录传 includeTransferFiles=false，文本/图片清空而模态框文件历史保留");
  await page.close();
}

let stopServer = () => {};
let browser;
try {
  stopServer = await startIsolatedServer();
  browser = await chromium.launch({ channel: "msedge", headless: true });
  await runChecks(browser);
  console.log(JSON.stringify({
    passed: results.length,
    checks: results,
    layout: layoutDiagnostics,
  }, null, 2));
} finally {
  await browser?.close();
  stopServer();
}
