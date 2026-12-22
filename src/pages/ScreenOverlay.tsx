// 截图覆盖窗:对齐 flashot 交互。
// 冻结屏 + 拖拽选区(移动/8 手柄缩放) + 窗口悬停高亮(点击自动选窗) +
// 放大镜 + 取色器 + 标注 + 图像调整 + 圆角 + OCR + 复制/保存/贴图/长截图。
// 每显示器一个窗口(label=overlay-{id}),选区坐标为显示器本地 CSS 像素。
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import type { CaptureStartPayload, FlashPayload, ScrollProgress, ScreenshotRect } from "../ipc/screenshot";
import {
  monitorIdFromLabel,
  screenshotCancel,
  screenshotCopy,
  screenshotOcr,
  screenshotOverlayReady,
  screenshotPendingStart,
  screenshotPin,
  screenshotSave,
  scrollCaptureStart,
} from "../ipc/screenshot";
import { subscribeEvent } from "../ipc/events";
import { smartExec } from "../ipc/chat";
import { AnnotationEditor, DEFAULT_ANNOTATION_CONFIG, type AnnotationConfig, type Tool } from "../components/annotation/editor";
import AnnotationToolbar from "../components/annotation/Toolbar";
import SelectionSize from "../components/SelectionSize";
import { inside, useSmartSelection, type SmartSelection } from "../utils/useSmartSelection";
import { readBarcode } from "../utils/readBarcode";
import { FloatingToolButton, FloatingToolDivider, FloatingToolRail } from "../components/FloatingToolRail";
import { Icon } from "../icons";
import { clampSelectionRect, computeScreenshotLayout, resizeWithRatio, SCREENSHOT_LAYOUT } from "../utils/screenshotLayout";

type Phase = "idle" | "crosshair" | "selecting" | "committed" | "scrolling" | "flash";

const MIN_SELECT = SCREENSHOT_LAYOUT.minSelection;
const MAG_SIZE = 132; // 放大镜边长
const backgrounds = { desktop: "截图", transparent: "透明", white: "白色", black: "黑色" };
type Board = keyof typeof backgrounds;
type SidePanel = "none" | "radius" | "board";
const DEFAULT_LAYOUT_MEASURE = {
  actionWidth: SCREENSHOT_LAYOUT.actionRailWidth,
  actionHeight: SCREENSHOT_LAYOUT.actionRailHeight,
  annotationHeight: SCREENSHOT_LAYOUT.annotationHeight,
};
type LayoutMeasure = {
  actionWidth: number;
  actionHeight: number;
  annotationHeight: number;
};

type DragMode =
  | { kind: "none" }
  | { kind: "new"; startX: number; startY: number; candidate?: SmartSelection }
  | { kind: "move"; startX: number; startY: number; orig: ScreenshotRect }
  | { kind: "resize"; startX: number; startY: number; orig: ScreenshotRect; handle: string };

function cropAnnotationBase(frame: HTMLCanvasElement, rect: ScreenshotRect, scale: number, board: Board = "desktop") {
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(rect.width * scale));
  canvas.height = Math.max(1, Math.round(rect.height * scale));
  const ctx = canvas.getContext("2d")!;
  if (board !== "desktop") {
    if (board !== "transparent") {
      ctx.fillStyle = board;
      ctx.fillRect(0, 0, canvas.width, canvas.height);
    }
    return canvas;
  }
  ctx.drawImage(
    frame, Math.round(rect.x * scale), Math.round(rect.y * scale), canvas.width, canvas.height,
    0, 0, canvas.width, canvas.height,
  );
  return canvas;
}

type OcrState =
  | { status: "loading" }
  | { status: "success"; text: string }
  | { status: "error"; message: string };

export default function ScreenOverlay() {
  const [payload, setPayload] = useState<CaptureStartPayload | null>(null);
  const [phase, setPhase] = useState<Phase>("idle");
  const [sel, setSel] = useState<ScreenshotRect | null>(null);
  const [aspectRatio, setAspectRatio] = useState<number | null>(null);
  const [hover, setHover] = useState<{ x: number; y: number } | null>(null);
  const smart = useSmartSelection(phase === "crosshair" ? payload : null);
  const lastSelection = useRef<ScreenshotRect | null>(null);
  const [board, setBoard] = useState<Board>("desktop");
  const [refreshing, setRefreshing] = useState(false);
  const [magnifier, setMagnifier] = useState({ zoom: 8, grid: false });
  const [tool, setTool] = useState<Tool | null>(null); // null=未开启标注
  const [annEditor, setAnnEditor] = useState<AnnotationEditor | null>(null);
  const [canUndo, setCanUndo] = useState(false);
  const [canRedo, setCanRedo] = useState(false);
  const [annConfig, setAnnConfig] = useState<AnnotationConfig>({ ...DEFAULT_ANNOTATION_CONFIG });
  const [cornerRadius, setCornerRadius] = useState(0);
  const [sidePanel, setSidePanel] = useState<SidePanel>("none"); // 右侧条侧面板
  const [layoutMeasure, setLayoutMeasure] = useState<LayoutMeasure>(DEFAULT_LAYOUT_MEASURE);
  const [scrollState, setScrollState] = useState<ScrollProgress | null>(null);
  const [flashRect, setFlashRect] = useState<ScreenshotRect | null>(null);
  const [pickedColor, setPickedColor] = useState<string | null>(null);
  const [picking, setPicking] = useState(false); // 取色模式:下一次点击屏幕取色
  const [imgError, setImgError] = useState<string | null>(null);
  /// 像素缓存是否就绪(懒加载完成;标注/放大镜/取色依赖)
  const [canvasReady, setCanvasReady] = useState(false);
  const [shotHotkey, setShotHotkey] = useState("F1"); // 截图快捷键(文案显示用)
  const [ocrState, setOcrState] = useState<OcrState | null>(null);
  const [scanningCode, setScanningCode] = useState(false);
  const codeScan = useRef<AbortController | null>(null);
  const resultTitle = scanningCode ? "二维码与条形码" : "OCR 识别结果";
  const [ocrCopying, setOcrCopying] = useState(false);
  const [ocrCopied, setOcrCopied] = useState(false);
  const [ocrCopyError, setOcrCopyError] = useState<string | null>(null);

  useEffect(() => {
    const load = () => void import("../ipc/settings").then(({ settingsGet }) =>
      settingsGet().then((s) => {
        if (s.hotkeyScreenshot) setShotHotkey(s.hotkeyScreenshot);
        if (s.captureOptions) setMagnifier(s.captureOptions);
      }),
    ).catch(() => {});
    load();
    return subscribeEvent("settings-changed", load);
  }, []);

  const [drag, setDrag] = useState<DragMode>({ kind: "none" });
  const frameImgRef = useRef<HTMLImageElement | null>(null);
  const frameCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const frameDataRef = useRef<ImageData | null>(null);
  const magCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const annHostRef = useRef<HTMLDivElement | null>(null);
  const annotationToolbarRef = useRef<HTMLDivElement | null>(null);
  const actionBarRef = useRef<HTMLDivElement | null>(null);
  const frameRevisionRef = useRef(0);
  const frameLoadCleanupRef = useRef<(() => void) | null>(null);
  const flashTimerRef = useRef<number | null>(null);
  const activeFrameRevisionRef = useRef<number | null>(null);
  const ocrRequestRef = useRef(0);
  const ocrLoadingRef = useRef(false);
  const ocrCopyingRef = useRef(false);
  const ocrCopiedTimerRef = useRef<number | null>(null);
  const overlayLabel = getCurrentWindow().label;
  const monitorId = monitorIdFromLabel(overlayLabel);
  const logicalSize = payload
    ? { w: payload.monitorWidth / payload.scaleFactor, h: payload.monitorHeight / payload.scaleFactor }
    : { w: 0, h: 0 };

  const finish = useCallback(() => {
    annEditor?.destroy();
    setAnnEditor(null);
    setTool(null);
  }, [annEditor]);

  const runOcr = useCallback(async (barcode = false) => {
    if (!sel || monitorId === null || ocrLoadingRef.current) return;
    ocrLoadingRef.current = true;
    const request = ++ocrRequestRef.current;
    ocrCopyingRef.current = false;
    setOcrCopied(false);
    if (ocrCopiedTimerRef.current !== null) {
      window.clearTimeout(ocrCopiedTimerRef.current);
      ocrCopiedTimerRef.current = null;
    }
    setOcrCopying(false);
    setOcrCopyError(null);
    setScanningCode(barcode);
    setOcrState({ status: "loading" });
    try {
      let text: string;
      if (barcode) {
        const frame = frameCanvasRef.current;
        if (!frame) throw new Error("画面仍在准备，请稍后重试");
        const scan = new AbortController();
        codeScan.current = scan;
        text = await readBarcode(cropAnnotationBase(frame, sel, payload?.scaleFactor ?? 1), scan.signal);
      } else {
        text = await screenshotOcr(monitorId, sel);
      }
      if (request !== ocrRequestRef.current) return;
      setOcrState({ status: "success", text });
    } catch (error) {
      if (request !== ocrRequestRef.current) return;
      setOcrState({ status: "error", message: ocrErrorText(error) });
    } finally {
      if (request === ocrRequestRef.current) ocrLoadingRef.current = false;
    }
  }, [monitorId, sel, payload]);

  useEffect(() => () => codeScan.current?.abort(), [payload?.revision]);

  const closeOcr = useCallback(() => {
    ocrRequestRef.current += 1;
    ocrLoadingRef.current = false;
    ocrCopyingRef.current = false;
    setOcrCopied(false);
    if (ocrCopiedTimerRef.current !== null) {
      window.clearTimeout(ocrCopiedTimerRef.current);
      ocrCopiedTimerRef.current = null;
    }
    setOcrCopying(false);
    setOcrCopyError(null);
    setOcrState(null);
    if (scanningCode) {
      codeScan.current?.abort();
      return;
    }
    finish();
    void screenshotCancel().catch((error) => console.error("关闭 OCR 结果失败", error));
  }, [finish, scanningCode]);

  const copyOcrText = useCallback(async () => {
    if (ocrState?.status !== "success" || !ocrState.text.trim() || ocrCopyingRef.current) return;
    const request = ocrRequestRef.current;
    ocrCopyingRef.current = true;
    setOcrCopying(true);
    setOcrCopyError(null);
    try {
      await smartExec({ kind: "copy_text", arg: ocrState.text });
      if (request === ocrRequestRef.current) {
        setOcrCopied(true);
        if (ocrCopiedTimerRef.current !== null) window.clearTimeout(ocrCopiedTimerRef.current);
        ocrCopiedTimerRef.current = window.setTimeout(() => {
          setOcrCopied(false);
          ocrCopiedTimerRef.current = null;
        }, 1500);
      }
    } catch (error) {
      if (request === ocrRequestRef.current) setOcrCopyError(ocrErrorText(error));
    } finally {
      if (request === ocrRequestRef.current) {
        ocrCopyingRef.current = false;
        setOcrCopying(false);
      }
    }
  }, [ocrState]);

  useEffect(() => () => {
    if (ocrCopiedTimerRef.current !== null) window.clearTimeout(ocrCopiedTimerRef.current);
  }, []);

  /** 应用启动载荷(事件与 pending 拉取共用) */
  const startSession = useCallback((p: CaptureStartPayload) => {
    // 同一轮所有显示器共用 revision，必须先核对屏幕，避免其他屏的帧抢占本轮回报。
    if (p.monitorId !== monitorId || p.revision <= frameRevisionRef.current) return;
    frameRevisionRef.current = p.revision;
    activeFrameRevisionRef.current = p.revision;
    if (flashTimerRef.current !== null) window.clearTimeout(flashTimerRef.current);
    setFlashRect(null);
    setScrollState(null);
    setDrag({ kind: "none" });
    setAspectRatio(null);
    setHover(null);
    setSidePanel("none");
    setBoard("desktop");
    setRefreshing(false);
    setPicking(false);
    frameLoadCleanupRef.current?.();
    frameImgRef.current = null;
    frameCanvasRef.current = null;
    frameDataRef.current = null;
    setPayload(p);
    setPhase("crosshair");
    setSel(null);
    setTool(null);
    setPickedColor(null);
    setImgError(null);
    setCanvasReady(false);
    setCornerRadius(0);
    setAnnConfig({ ...DEFAULT_ANNOTATION_CONFIG });
    ocrRequestRef.current += 1;
    ocrLoadingRef.current = false;
    ocrCopyingRef.current = false;
    setOcrCopying(false);
    setOcrCopyError(null);
    setOcrState(null);
    // 兜底:图片/像素缓存万一卡住,1.2s 后无条件回报就绪(否则后端静默取消 → 表现为快捷键失效)
    const readySent = { v: false };
    const isCurrent = () => activeFrameRevisionRef.current === p.revision;
    const sendReady = () => {
      if (readySent.v || !isCurrent()) return;
      readySent.v = true;
      void screenshotOverlayReady(p.revision, p.monitorId);
    };
    const guard = window.setTimeout(() => {
      if (!isCurrent()) return;
      if (!frameImgRef.current) setImgError("冻结帧加载较慢…");
      sendReady();
    }, 1200);

    const img = new Image();
    img.crossOrigin = "anonymous"; // CORS 模式加载,保证 canvas getImageData 不被污染
    img.onload = () => {
      if (!isCurrent()) return;
      frameImgRef.current = img;
      setImgError(null);
      window.clearTimeout(guard);
      // 关键:图片就绪立即回报 → 覆盖窗马上显示。
      // canvas 像素缓存(4K 约 300-800ms)改为懒加载,不阻塞首屏。
      sendReady();
      // 空闲时后台准备像素缓存(放大镜/取色/标注底图用)
      const idle = (window as unknown as { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => void }).requestIdleCallback;
      const prepare = () => {
        if (!isCurrent() || frameCanvasRef.current) return;
        const c = document.createElement("canvas");
        c.width = p.frameWidth;
        c.height = p.frameHeight;
        const ctx = c.getContext("2d", { willReadFrequently: true })!;
        ctx.drawImage(img, 0, 0);
        frameCanvasRef.current = c;
        try {
          frameDataRef.current = ctx.getImageData(0, 0, p.frameWidth, p.frameHeight);
        } catch (e) {
          console.warn("冻结帧像素缓存失败(canvas 污染)", e);
          frameDataRef.current = null;
        }
        setCanvasReady(true);
      };
      if (idle) idle(prepare, { timeout: 800 });
      else window.setTimeout(prepare, 50);
    };
    img.onerror = () => {
      if (!isCurrent()) return;
      // 加载失败也回报(避免后端死等),并显示错误提示而不是黑屏
      setImgError("冻结帧加载失败");
      window.clearTimeout(guard);
      sendReady();
    };
    frameLoadCleanupRef.current = () => {
      window.clearTimeout(guard);
      img.onload = null;
      img.onerror = null;
    };
    img.src = p.frameUrl;
  }, [monitorId]);

  // 握手监听 + 首次创建窗口补偿拉取
  useEffect(() => {
    let disposed = false;
    const un = listen<CaptureStartPayload>("screenshot:start", ({ payload: p }) => {
      if (!disposed) startSession(p);
    }, { target: overlayLabel });
    if (monitorId !== null) {
      void un.then(() => {
        if (disposed) return;
        return screenshotPendingStart(monitorId).then((p) => { if (p && !disposed) startSession(p); });
      }).catch((e) => console.warn("截图会话恢复失败", e));
    }
    return () => {
      disposed = true;
      activeFrameRevisionRef.current = null;
      frameLoadCleanupRef.current?.();
      void un.then((f) => f());
    };
  }, [monitorId, overlayLabel, startSession]);

  // 会话结束清理
  useEffect(() => {
    const un = listen<number>("screenshot:end", ({ payload: revision }) => {
      if (revision < frameRevisionRef.current) return;
      frameRevisionRef.current = revision;
      activeFrameRevisionRef.current = null;
      frameLoadCleanupRef.current?.();
      frameImgRef.current = null;
      frameCanvasRef.current = null;
      frameDataRef.current = null;
      setPayload(null);
      setPhase("idle");
      setSel(null);
      setTool(null);
      setScrollState(null);
      ocrRequestRef.current += 1;
      ocrLoadingRef.current = false;
      ocrCopyingRef.current = false;
      setOcrCopying(false);
      setOcrCopyError(null);
      setOcrState(null);
    });
    return () => { void un.then((f) => f()); };
  }, []);

  // 快速截图闪烁反馈(无会话,独立显示);rect 物理坐标 → 逻辑坐标
  useEffect(() => {
    const un = listen<FlashPayload>("screenshot:flash", ({ payload: p }) => {
      if (p.monitorId !== monitorId || activeFrameRevisionRef.current !== null) return;
      if (flashTimerRef.current !== null) window.clearTimeout(flashTimerRef.current);
      const s = p.scaleFactor || 1;
      setPhase("flash");
      setFlashRect(
        p.rect
          ? { x: p.rect[0] / s, y: p.rect[1] / s, width: p.rect[2] / s, height: p.rect[3] / s }
          : null,
      );
      flashTimerRef.current = window.setTimeout(() => {
        flashTimerRef.current = null;
        setPhase("idle");
        setFlashRect(null);
      }, p.durationMs);
    }, { target: overlayLabel });
    return () => {
      if (flashTimerRef.current !== null) window.clearTimeout(flashTimerRef.current);
      void un.then((f) => f());
    };
  }, [monitorId, overlayLabel]);

  // 长截图进度
  useEffect(() => {
    // 由 screenshot:end 统一收尾，旧长截图的延迟回调不能覆盖新会话。
    const un = listen<ScrollProgress>("scroll:progress", ({ payload: p }) => {
      if (activeFrameRevisionRef.current !== null) setScrollState(p);
    }, { target: overlayLabel });
    return () => { void un.then((f) => f()); };
  }, [overlayLabel]);

  // ---- 鼠标:选区新建/移动/缩放 ----

  const rectFromDrag = (a: { x: number; y: number }, b: { x: number; y: number }): ScreenshotRect => ({
    x: Math.min(a.x, b.x),
    y: Math.min(a.y, b.y),
    width: Math.abs(a.x - b.x),
    height: Math.abs(a.y - b.y),
  });

  const onMouseDown = (e: React.MouseEvent) => {
    if (phase === "flash" || phase === "scrolling" || refreshing) return;
    if (e.button !== 0) return;
    const p = { x: e.clientX, y: e.clientY };
    // 取色模式:点击屏幕任意处取色并退出取色(优先级最高,否则被标注工具守卫拦截)
    if (picking) {
      const hex = pixelHexAt(p.x, p.y);
      if (hex) setPickedColor(hex);
      setPicking(false);
      e.stopPropagation();
      return;
    }
    // Konva 先处理命中图形的按下事件，空白处才移动整个选区。
    if (phase === "committed" && sel && (!tool || tool === "select")
      && annHostRef.current?.contains(e.target as Node) && !annEditor?.hasSelection()) {
      setSidePanel("none");
      setDrag({ kind: "move", startX: p.x, startY: p.y, orig: sel });
      return;
    }
    if (tool) return; // 标注模式下 Konva 处理
    if (phase === "crosshair") {
      const candidate = smart.hit && inside(smart.hit.rect, p) ? smart.hit : undefined;
      setDrag({ kind: "new", startX: p.x, startY: p.y, candidate });
      setSel({ x: p.x, y: p.y, width: 0, height: 0 });
      setPhase("selecting");
      return;
    }
    if (phase === "committed") {
      // 点击面板/操作条以外区域:自动收起二级面板,然后触发重新选区
      if (sidePanel !== "none") setSidePanel("none");
      // 标注画布区域内的事件由 Konva 处理,不能触发"重新选区"
      if (annHostRef.current?.contains(e.target as Node)) return;
      // 空白处按下 → 重新开始选择;边框带/手柄由各自元素处理(冒泡 stopPropagation)
      setDrag({ kind: "new", startX: p.x, startY: p.y });
      setSel({ x: p.x, y: p.y, width: 0, height: 0 });
      setPhase("selecting");
    }
  };

  const adjustedRect = (d: Extract<DragMode, { orig: ScreenshotRect }>, p: { x: number; y: number }) => {
    const bounds = { width: logicalSize.w, height: logicalSize.h };
    if (d.kind === "resize") {
      if (!aspectRatio) return resizeRect(d, p, logicalSize);
      return resizeWithRatio(d.orig, d.handle, p.x - d.startX, p.y - d.startY, aspectRatio, bounds);
    }
    return clampSelectionRect({
      ...d.orig,
      x: d.orig.x + p.x - d.startX,
      y: d.orig.y + p.y - d.startY,
    }, bounds);
  };

  const applySelection = (orig: ScreenshotRect, next: ScreenshotRect, move = false) => {
    setSel(next);
    const frame = frameCanvasRef.current;
    if (!annEditor || !frame || (orig.x === next.x && orig.y === next.y
      && orig.width === next.width && orig.height === next.height)) return;
    // 拖动中只裁剪预览，松手或确认尺寸后才重建底图并调整 Konva 画布。
    annEditor.updateViewport(
      cropAnnotationBase(frame, next, payload?.scaleFactor ?? 1, board), next.width, next.height,
      move ? 0 : orig.x - next.x, move ? 0 : orig.y - next.y,
    );
  };


  const onMouseMove = (e: React.MouseEvent) => {
    const p = { x: e.clientX, y: e.clientY };
    setHover(p);
    // 放大镜重绘
    drawMagnifier(p);

    if (phase === "crosshair") smart.move(p);

    if (drag.kind === "new") {
      setSel(clampSelectionRect(rectFromDrag({ x: drag.startX, y: drag.startY }, p), { width: logicalSize.w, height: logicalSize.h }, 0));
    } else if (drag.kind !== "none") {
      setSel(adjustedRect(drag, p));
    }
  };

  const onMouseUp = (e: React.MouseEvent) => {
    if (drag.kind === "none") return;
    setDrag({ kind: "none" });
    if (drag.kind !== "new" && phase === "committed") {
      const next = adjustedRect(drag, { x: e.clientX, y: e.clientY });
      applySelection(drag.orig, next, drag.kind === "move");
      return;
    }
    if (phase === "selecting" && drag.kind === "new") {
      const end = { x: e.clientX, y: e.clientY };
      const next = clampSelectionRect(rectFromDrag({ x: drag.startX, y: drag.startY }, end),
        { width: logicalSize.w, height: logicalSize.h }, 0);
      if (next.width < MIN_SELECT || next.height < MIN_SELECT) {
        // 单击锁定按下时看到的控件，晚到的探测结果不能替换它。
        if (drag.candidate && next.width < MIN_SELECT && next.height < MIN_SELECT && inside(drag.candidate.rect, end)) {
          setSel(drag.candidate.rect);
          setPhase("committed");
        } else {
          setSel(null);
          setPhase("crosshair");
        }
        return;
      }
      setSel(next);
      setPhase("committed");
      if (e.ctrlKey) void doCopy(next);
    }
  };

  useEffect(() => {
    if (phase === "committed" && sel && drag.kind === "none") lastSelection.current = sel;
  }, [phase, sel, drag.kind]);


  // ---- 键盘 ----
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (phase === "flash" || phase === "scrolling" || e.defaultPrevented || e.isComposing) return;
      if (refreshing) {
        if (e.key === "Escape") void screenshotCancel();
        return;
      }
      if (ocrState) {
        if (e.key === "Escape") {
          e.preventDefault();
          closeOcr();
        } else if (e.key === "Enter" && ocrState.status === "success") {
          e.preventDefault();
          void copyOcrText();
        } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "c"
          && ocrState.status === "success" && !window.getSelection()?.toString()) {
          e.preventDefault();
          void copyOcrText();
        }
        return;
      }
      if (phase === "committed" && sel && drag.kind === "none" && !picking && !e.altKey
        && ["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(e.key)
        && !(e.target instanceof HTMLElement && e.target.closest('input,textarea,[contenteditable=true],[role=combobox]'))) {
        e.preventDefault();
        const step = (e.ctrlKey ? 10 : 1) / (payload?.scaleFactor ?? 1);
        const dx = e.key === "ArrowLeft" ? -step : e.key === "ArrowRight" ? step : 0;
        const dy = e.key === "ArrowUp" ? -step : e.key === "ArrowDown" ? step : 0;
        const next = adjustedRect(e.shiftKey
          ? { kind: "resize", handle: dx ? "e" : "s", orig: sel, startX: 0, startY: 0 }
          : { kind: "move", orig: sel, startX: 0, startY: 0 }, { x: dx, y: dy });
        applySelection(sel, next, !e.shiftKey);
        return;
      }
      if (phase === "committed" && annEditor && (e.ctrlKey || e.metaKey) && !e.altKey) {
        const key = e.key.toLowerCase();
        if (key === "z" || (key === "y" && !e.shiftKey)) {
          const target = e.target;
          if (target instanceof HTMLElement && (target.isContentEditable
            || target instanceof HTMLTextAreaElement || target instanceof HTMLInputElement)) return;
          e.preventDefault();
          if (key === "y" || e.shiftKey) annEditor.redo();
          else annEditor.undo();
          return;
        }
      }
      if (e.key === "Escape") {
        e.preventDefault();
        // 取色模式下 Esc 先退出取色,不取消会话
        if (picking) {
          setPicking(false);
          return;
        }
        if (phase === "committed") {
          setDrag({ kind: "none" });
          setAspectRatio(null);
          setSidePanel("none");
          setBoard("desktop");
          setPhase("crosshair");
          setSel(null);
          setTool(null);
          annEditor?.destroy();
          setAnnEditor(null);
        } else {
          void screenshotCancel();
        }
      } else if (e.key === "Enter" && phase === "committed" && sel) {
        e.preventDefault();
        void doCopy();
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "c" && phase === "committed" && sel) {
        e.preventDefault();
        void doCopy();
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s" && phase === "committed" && sel) {
        e.preventDefault();
        void doSave();
      } else if ((e.key === "Delete" || e.key === "Backspace") && tool === "select" && annEditor) {
        annEditor.deleteSelected();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase, sel, annEditor, tool, picking, ocrState, closeOcr, copyOcrText, cornerRadius, payload, aspectRatio, drag, board, refreshing]);

  // ---- 放大镜 ----
  const drawMagnifier = (p: { x: number; y: number }) => {
    const canvas = magCanvasRef.current;
    const frame = frameImgRef.current;
    const scale = payload?.scaleFactor ?? 1;
    const { zoom, grid } = magnifier;
    if (!canvas || !frame || phase === "idle" || zoom <= 0) return;
    const ctx = canvas.getContext("2d")!;
    const srcSize = MAG_SIZE / zoom;
    const sx = Math.round(p.x * scale) + 0.5 - srcSize / 2;
    const sy = Math.round(p.y * scale) + 0.5 - srcSize / 2;
    ctx.imageSmoothingEnabled = false;
    ctx.clearRect(0, 0, MAG_SIZE, MAG_SIZE);
    ctx.drawImage(frame, sx, sy, srcSize, srcSize, 0, 0, MAG_SIZE, MAG_SIZE);
    if (grid) {
      ctx.strokeStyle = "rgba(0,0,0,.32)";
      ctx.beginPath();
      for (let i = (MAG_SIZE / 2 + zoom / 2) % zoom + .5; i < MAG_SIZE; i += zoom) {
        ctx.moveTo(i, 0); ctx.lineTo(i, MAG_SIZE);
        ctx.moveTo(0, i); ctx.lineTo(MAG_SIZE, i);
      }
      ctx.stroke();
    }
  };

  /** 光标处像素颜色(hex) */
  const pixelHexAt = (x: number, y: number): string | null => {
    const data = frameDataRef.current;
    const scale = payload?.scaleFactor ?? 1;
    if (!data) return null;
    const px = Math.min(data.width - 1, Math.max(0, Math.round(x * scale)));
    const py = Math.min(data.height - 1, Math.max(0, Math.round(y * scale)));
    const i = (py * data.width + px) * 4;
    const hex = (v: number) => v.toString(16).padStart(2, "0").toUpperCase();
    return `#${hex(data.data[i])}${hex(data.data[i + 1])}${hex(data.data[i + 2])}`;
  };

  // ---- 兜底 Esc(仅异常态:idle 无 payload 时正常交互层不存在) ----
  // 正常 Esc 语义由下方主监听处理;此处防止状态异常时全屏窗吞输入无路可退。
  useEffect(() => {
    if (phase !== "idle") return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        void screenshotCancel();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase]);

  // ---- 标注初始化 ----
  // flashot 设计:选区确认后标注工具条默认展开,编辑器常驻(tool=select 默认),
  // 拖动过程中像素缓存可能刚就绪，此时仍按拖动前的选区初始化。
  const editorRect = drag.kind === "move" || drag.kind === "resize" ? drag.orig : sel;

  useEffect(() => {
    if (phase !== "committed") return;
    if (annHostRef.current && !annEditor) {
      const frame = frameCanvasRef.current;
      const sel0 = editorRect;
      const scale = payload?.scaleFactor ?? 1;
      // 像素缓存懒加载中 → 等 canvasReady 变化后重跑本 effect
      if (!frame || !sel0) return;
      // 裁剪选区物理底图(马赛克/模糊/放大镜的像素来源)
      const cc = cropAnnotationBase(frame, sel0, scale, board);
      const syncHistory = () => {
        setCanUndo(ed.canUndo());
        setCanRedo(ed.canRedo());
      };
      const ed = new AnnotationEditor(annHostRef.current, cc, sel0.width, sel0.height, scale, syncHistory);
      syncHistory();
      ed.setConfig(annConfig);
      ed.setTool(tool ?? "select");
      setAnnEditor(ed);
      setTool(tool ?? "select");
    }
  }, [phase, canvasReady, editorRect, annEditor, annConfig, tool, payload, board]);

  // 标注样式随属性面板变化实时应用
  useEffect(() => {
    annEditor?.setConfig(annConfig);
  }, [annConfig, annEditor]);

  // 离开 committed(重选/滚动/取消)时销毁编辑器,防止容器 DOM 卸载后残留旧实例
  useEffect(() => {
    if (phase !== "committed" && annEditor) {
      annEditor.destroy();
      setAnnEditor(null);
      setTool(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase]);

  const exportAnnotation = (): string | null => {
    if (!annEditor || !annEditor.hasShapes() || !sel || !payload) return null;
    return annEditor.toDataURL(payload.scaleFactor);
  };

  // 由 screenshot:end 销毁编辑器。取消文件对话框或操作失败时，保留选区和标注。
  const changeBoard = (mode: Board) => {
    const frame = frameCanvasRef.current;
    if (frame && sel && mode !== board) {
      annEditor?.updateViewport(cropAnnotationBase(frame, sel, payload?.scaleFactor ?? 1, mode), sel.width, sel.height, 0, 0);
    }
    setPicking(false);
    setBoard(mode);
    setSidePanel("none");
  };

  const refreshFrame = async () => {
    if (!payload || !sel || refreshing) return;
    const revision = payload.revision;
    setRefreshing(true);
    setImgError(null);
    let replaced = false;
    try {
      const frameUrl = await invoke<string>("screenshot_refresh", { revision, monitorId });
      replaced = true;
      const img = new Image();
      img.crossOrigin = "anonymous";
      img.src = frameUrl;
      await img.decode();
      if (activeFrameRevisionRef.current !== revision) return;
      const frame = document.createElement("canvas");
      frame.width = payload.frameWidth;
      frame.height = payload.frameHeight;
      const ctx = frame.getContext("2d")!;
      ctx.drawImage(img, 0, 0);
      frameDataRef.current = ctx.getImageData(0, 0, frame.width, frame.height);
      frameCanvasRef.current = frame;
      frameImgRef.current = img;
      setPayload({ ...payload, frameUrl });
      setCanvasReady(true);
      annEditor?.updateViewport(cropAnnotationBase(frame, sel, payload.scaleFactor, board), sel.width, sel.height, 0, 0);
    } catch (error) {
      if (activeFrameRevisionRef.current !== revision) return;
      if (replaced) void screenshotCancel();
      else setImgError(`刷新失败，${String(error)}`);
    } finally {
      if (activeFrameRevisionRef.current === revision) setRefreshing(false);
    }
  };

  const doCopy = async (rect = sel) => {
    if (!rect || monitorId === null) return;
    try {
      await screenshotCopy(monitorId, rect, exportAnnotation(), cornerRadius, board);
    } catch (e) {
      if (activeFrameRevisionRef.current === payload?.revision) setImgError(`复制失败: ${String(e)}`);
    }
  };

  const doSave = async () => {
    if (!sel || monitorId === null) return;
    try {
      await screenshotSave(monitorId, sel, exportAnnotation(), cornerRadius, board);
    } catch (e) {
      if (activeFrameRevisionRef.current === payload?.revision) setImgError(`保存失败: ${String(e)}`);
    }
  };

  const doPin = async () => {
    if (!sel || monitorId === null) return;
    try {
      console.info("[贴图] 调用 screenshot_pin", { monitorId, sel });
      await screenshotPin(monitorId, sel, exportAnnotation(), board);
      console.info("[贴图] 调用成功");
    } catch (e) {
      // 关键:不再静默 —— 失败时在屏幕上提示并打日志,避免"点了没反应"无从排查
      console.error("[贴图] 失败", e);
      if (activeFrameRevisionRef.current === payload?.revision) setImgError(`贴图失败: ${String(e)}`);
    }
  };

  const doScroll = async () => {
    if (!sel || monitorId === null || !payload) return;
    setPhase("scrolling");
    setScrollState({ rounds: 0, height: Math.round(sel.height * payload.scaleFactor), done: false, aborted: false });
    try {
      await scrollCaptureStart(monitorId, sel);
    } catch (e) {
      setPhase("committed");
      console.error("长截图启动失败", e);
    }
  };

  const startPicking = () => {
    setPickedColor(null);
    setPicking(true);
  };

  const preview = smart.hit ?? (phase === "selecting" && drag.kind === "new"
    && sel && sel.width < MIN_SELECT && sel.height < MIN_SELECT ? drag.candidate : null);
  const committedSelection = phase === "committed" ? sel : null;
  const committed = committedSelection !== null
    && committedSelection.width >= MIN_SELECT
    && committedSelection.height >= MIN_SELECT;
  const screenshotLayout = committed && committedSelection
    ? computeScreenshotLayout({
        bounds: { width: logicalSize.w, height: logicalSize.h },
        selection: committedSelection,
        actionSize: { width: layoutMeasure.actionWidth, height: layoutMeasure.actionHeight },
        annotationSize: { width: SCREENSHOT_LAYOUT.annotationNaturalWidth, height: layoutMeasure.annotationHeight },
      })
    : null;
  const settingsAbove = !!screenshotLayout && screenshotLayout.annotation.y >= 54 && (
    screenshotLayout.annotation.placement === "above"
    || screenshotLayout.annotation.y + screenshotLayout.annotation.height + 54 > logicalSize.h
  );
  const settingsHeight = tool && tool !== "select" ? 54 : 0;

  useLayoutEffect(() => {
    if (!committed) {
      setLayoutMeasure((current) => (
        current.actionWidth === DEFAULT_LAYOUT_MEASURE.actionWidth
        && current.actionHeight === DEFAULT_LAYOUT_MEASURE.actionHeight
        && current.annotationHeight === DEFAULT_LAYOUT_MEASURE.annotationHeight
          ? current
          : DEFAULT_LAYOUT_MEASURE
      ));
      return;
    }
    const next = {
      actionWidth: actionBarRef.current?.offsetWidth ?? DEFAULT_LAYOUT_MEASURE.actionWidth,
      actionHeight: actionBarRef.current?.offsetHeight ?? DEFAULT_LAYOUT_MEASURE.actionHeight,
      annotationHeight: annotationToolbarRef.current?.offsetHeight ?? DEFAULT_LAYOUT_MEASURE.annotationHeight,
    };
    setLayoutMeasure((current) => (
      current.actionWidth === next.actionWidth
      && current.actionHeight === next.actionHeight
      && current.annotationHeight === next.annotationHeight
        ? current
        : next
    ));
  }, [
    committed,
    sel?.x,
    sel?.y,
    sel?.width,
    sel?.height,
    logicalSize.w,
    logicalSize.h,
    tool,
    sidePanel,
    screenshotLayout?.annotation.maxWidth,
    screenshotLayout?.annotation.y,
  ]);

  if (phase === "idle" || (!payload && phase !== "flash")) {
    // 兜底交互层:绝不能渲染空内容 —— 全屏置顶窗若无任何交互层,
    // 会吞掉整个系统的鼠标输入(表现为"系统卡死")。点击/Esc 均可取消。
    return (
      <div
        style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.35)", cursor: "pointer" }}
        onClick={() => void screenshotCancel()}
        onContextMenu={(e) => { e.preventDefault(); void screenshotCancel(); }}
      >
        <div style={{
          position: "absolute", top: "45%", left: "50%", transform: "translate(-50%,-50%)",
          background: "rgba(24,26,32,0.95)", color: "#e5e7eb", fontSize: 14,
          padding: "12px 24px", borderRadius: 10, textAlign: "center",
        }}>
          截图初始化中…<br />
          <span style={{ fontSize: 12, color: "#9ca3af" }}>点击任意处或按 Esc 取消;再次按 {shotHotkey} 也可强制取消</span>
        </div>
      </div>
    );
  }

  return (
    <div
      style={{
        position: "fixed", inset: 0, overflow: "hidden",
        cursor: picking ? "crosshair" : phase === "committed" && !tool ? "default" : phase === "flash" ? "default" : "crosshair",
        background: "transparent",
      }}
      onMouseDown={onMouseDown}
      onMouseMove={onMouseMove}
      onMouseUp={onMouseUp}
      onMouseLeave={() => { if (phase === "crosshair") { smart.clear(); setHover(null); } }}
      onWheel={e => smart.wheel({ x: e.clientX, y: e.clientY }, e.deltaY)}
      onContextMenu={(e) => {
        e.preventDefault();
        if (ocrState) {
          closeOcr();
          return;
        }
        if (phase !== "flash" && phase !== "scrolling") void screenshotCancel();
      }}
    >
      {/* 冻结屏(滚动 HUD 模式隐藏,露出真实桌面) */}
      {payload && phase !== "scrolling" && (
        <img
          crossOrigin="anonymous"
          src={payload.frameUrl}
          draggable={false}
          style={{ position: "absolute", inset: 0, width: "100%", height: "100%", objectFit: "fill", pointerEvents: "none", userSelect: "none" }}
        />
      )}
      {refreshing && <div style={{ position: "absolute", inset: 0, zIndex: 1000, cursor: "progress" }} />}
      {phase === "crosshair" && lastSelection.current && (
        <button type="button" style={{ ...sidePanelStyle, position: "absolute", top: 12, left: "50%", transform: "translateX(-50%)", zIndex: 35, cursor: "pointer" }}
          onMouseDown={e => e.stopPropagation()}
          onClick={e => {
            e.stopPropagation();
            setSel(clampSelectionRect(lastSelection.current!, { width: logicalSize.w, height: logicalSize.h }, MIN_SELECT));
            setPhase("committed");
          }}>复用上次选区</button>
      )}
      {imgError && (
        <div style={{
          position: "absolute", top: "40%", left: "50%", transform: "translate(-50%,-50%)",
          background: "rgba(153,27,27,0.9)", color: "#fff", padding: "10px 20px",
          borderRadius: 8, fontSize: 14, pointerEvents: "none",
        }}>
          {imgError}
        </div>
      )}

      {/* 快速截图闪烁边框 */}
      {phase === "flash" && (
        <div style={{ position: "absolute", inset: 0, pointerEvents: "none" }}>
          <div style={{
            position: "absolute",
            left: flashRect?.x ?? 0, top: flashRect?.y ?? 0,
            width: flashRect?.width ?? "100%", height: flashRect?.height ?? "100%",
            border: "3px solid #2563eb", background: "rgba(37,99,235,0.12)",
            boxShadow: "0 0 0 10000px rgba(0,0,0,0.08)",
          }} />
        </div>
      )}

      {/* 长截图 HUD(点击穿透已由后端设置) */}
      {phase === "scrolling" && (
        <div style={{
          position: "absolute", top: 12, left: "50%", transform: "translateX(-50%)",
          background: "rgba(30,32,38,0.95)", color: "#e5e7eb", fontSize: 13,
          padding: "8px 16px", borderRadius: 10, boxShadow: "0 4px 16px rgba(0,0,0,0.4)",
          pointerEvents: "none", display: "flex", gap: 12, alignItems: "center",
        }}>
          <Icon name="scrollShot" size={16} />
          <span>长截图中… {scrollState?.height ?? 0}px</span>
          <span style={{ color: "#9ca3af" }}>再次按 {shotHotkey} 结束并复制</span>
          {scrollState?.done && (
            <span style={{ color: scrollState.aborted ? "#f87171" : "#4ade80" }}>
              {scrollState.aborted ? "已中止" : "完成"}
            </span>
          )}
        </div>
      )}

      {preview && payload && (
        <div data-screenshot-part="smart-selection" style={{
          position: "absolute", left: preview.rect.x, top: preview.rect.y,
          width: preview.rect.width, height: preview.rect.height, pointerEvents: "none",
          boxShadow: "inset 0 0 0 2px #60a5fa, 0 0 0 100vmax rgba(0,0,0,.26)",
        }}>
          <div style={{
            position: "absolute",
            top: preview.rect.y >= 30 ? -28
              : preview.rect.y + preview.rect.height + 30 <= logicalSize.h ? preview.rect.height + 4 : 4,
            left: Math.min(0, Math.max(-preview.rect.x, logicalSize.w - preview.rect.x - 218)),
            background: "rgba(28,32,40,.94)", color: "#fff", fontSize: 12,
            padding: "3px 8px", borderRadius: 5, whiteSpace: "nowrap", fontVariantNumeric: "tabular-nums",
          }}>
            {Math.round(preview.rect.width * payload.scaleFactor)} × {Math.round(preview.rect.height * payload.scaleFactor)}
            {preview.count > 1 && <span style={{ marginLeft: 10, color: "#bcd6fb" }}>
              滚轮切换 {preview.level + 1}/{preview.count}
            </span>}
          </div>
        </div>
      )}

      {/* 区外变暗 */}
      {!preview && sel && (phase === "selecting" || phase === "committed") && (
        <DimMask rect={sel} width={logicalSize.w} height={logicalSize.h} radius={cornerRadius} />
      )}

      {/* 选区边框 + 8 手柄 + 边框带拖动热区(内部让位给标注画布) */}
      {committed && (
        <>
          <div data-screenshot-part="selection-border" style={{
            position: "absolute", left: sel!.x, top: sel!.y, width: sel!.width, height: sel!.height,
            border: "1.5px solid #2563eb", pointerEvents: "none", boxSizing: "border-box",
            // 圆角与预览保持一致
            borderRadius: Math.min(cornerRadius, sel!.width / 2, sel!.height / 2),
          }} />
          {/* 边框带:四条 8px 热区贴边框内侧,拖动移动选区 */}
          {([
            { key: "n", left: sel!.x + 10, top: sel!.y, width: Math.max(0, sel!.width - 20), height: 8 },
            { key: "s", left: sel!.x + 10, top: sel!.y + sel!.height - 8, width: Math.max(0, sel!.width - 20), height: 8 },
            { key: "w", left: sel!.x, top: sel!.y + 10, width: 8, height: Math.max(0, sel!.height - 20) },
            { key: "e", left: sel!.x + sel!.width - 8, top: sel!.y + 10, width: 8, height: Math.max(0, sel!.height - 20) },
          ]).map((b) => (
            <div
              key={b.key}
              style={{ position: "absolute", left: b.left, top: b.top, width: b.width, height: b.height, cursor: "move", zIndex: 16 }}
              onMouseDown={(e) => {
                if (e.button !== 0 || !sel) return;
                e.stopPropagation();
                setDrag({ kind: "move", startX: e.clientX, startY: e.clientY, orig: sel });
              }}
            />
          ))}
          {HANDLES.map((h) => (
            <div
              key={h.key}
              style={{
                position: "absolute",
                left: handlePos(sel!, h.key).x - 5, top: handlePos(sel!, h.key).y - 5,
                width: 10, height: 10, background: "#fff", border: "1.5px solid #2563eb",
                borderRadius: 2, cursor: h.cursor, zIndex: 17,
              }}
              onMouseDown={(e) => {
                if (e.button !== 0 || !sel) return;
                e.stopPropagation();
                setDrag({ kind: "resize", startX: e.clientX, startY: e.clientY, orig: sel, handle: h.key });
              }}
            />
          ))}
        </>
      )}

      {!preview && sel && phase === "selecting" && sel.width > 0 && (
        <div style={{
          position: "absolute",
          left: sel.x,
          top: Math.max(0, sel.y - 28),
          background: "rgba(37,99,235,0.92)", color: "#fff", fontSize: 12,
          fontFamily: "ui-monospace, monospace",
          padding: "2px 8px", borderRadius: 5, pointerEvents: "none",
          whiteSpace: "nowrap", zIndex: 25,
        }}>
          {Math.round(sel.width * (payload?.scaleFactor ?? 1))} × {Math.round(sel.height * (payload?.scaleFactor ?? 1))}
        </div>
      )}

      {committed && sel && screenshotLayout && !picking && (
        <SelectionSize rect={sel} bounds={{ width: logicalSize.w, height: logicalSize.h }}
          scale={payload?.scaleFactor ?? 1} ratio={aspectRatio}
          avoid={[
            screenshotLayout.action,
            {
              ...screenshotLayout.annotation,
              y: screenshotLayout.annotation.y - (settingsAbove ? settingsHeight : 0),
              height: screenshotLayout.annotation.height + settingsHeight,
            },
            ...(pickedColor ? [{ x: sel.x, y: sel.y - 30, width: 110, height: 26 }] : []),
          ]}
          onApply={(size, ratio) => {
            setAspectRatio(ratio);
            applySelection(sel, clampSelectionRect({ ...sel, ...size }, { width: logicalSize.w, height: logicalSize.h }));
          }}
        />
      )}

      {/* 取色模式/取色结果提示 */}
      {(picking || pickedColor) && committed && (
        <div style={{
          position: "absolute", left: sel!.x, top: sel!.y - 30,
          display: "flex", alignItems: "center", gap: 6,
          background: "rgba(24,26,32,0.95)", color: "#e5e7eb", fontSize: 12,
          padding: "3px 10px", borderRadius: 6, pointerEvents: "none", zIndex: 25,
        }}>
          {picking ? "点击屏幕任意位置取色" : (
            <>
              <span style={{ display: "inline-block", width: 12, height: 12, borderRadius: 3, background: pickedColor!, border: "1px solid #6b7280" }} />
              {pickedColor}
            </>
          )}
        </div>
      )}

      {/* 放大镜(十字/拖选态,悬停窗口时不显示) */}
      {magnifier.zoom > 0 && (phase === "crosshair" || phase === "selecting" || picking) && hover && !preview && (
        <Magnifier
          canvasRef={magCanvasRef}
          x={hover.x}
          y={hover.y}
          boundW={logicalSize.w}
          hex={pixelHexAt(hover.x, hover.y)}
        />
      )}

      {/* 标注画布(选区内,确认后常驻) */}
      {committed && (
        <div style={{
          position: "absolute", left: sel!.x, top: sel!.y, width: sel!.width, height: sel!.height,
          overflow: "hidden", cursor: "move", pointerEvents: picking ? "none" : "auto",
          background: board === "transparent" ? "repeating-conic-gradient(#ddd 0 25%, #fff 0 50%) 0 0 / 16px 16px"
            : board === "desktop" ? undefined : board,
        }}>
          <div ref={annHostRef} style={{
            position: "absolute", inset: 0,
            transform: drag.kind === "resize"
              ? `translate(${drag.orig.x - sel!.x}px, ${drag.orig.y - sel!.y}px)` : undefined,
          }} />
        </div>
      )}

      {/* 标注工具条(选区下方,确认后默认展开;属性面板随工具) */}
      {committed && screenshotLayout && (
        <div
          ref={annotationToolbarRef}
          style={{
            position: "absolute",
            left: screenshotLayout.annotation.x,
            top: screenshotLayout.annotation.y,
            zIndex: 20,
          }}
        >
          <AnnotationToolbar
            editor={annEditor}
            canUndo={!!annEditor && canUndo}
            canRedo={!!annEditor && canRedo}
            tool={tool ?? "select"}
            maxWidth={screenshotLayout.annotation.maxWidth}
            overflowMode={screenshotLayout.annotation.mode}
            settingsAbove={settingsAbove}
            onToolChange={setTool}
            config={annConfig}
            onConfigChange={(p) => setAnnConfig((prev) => ({ ...prev, ...p }))}
          />
        </div>
      )}

      {/* 操作条(选区右侧竖排,flashot 顺序:圆角/取色/OCR ┃ 复制/贴图/保存/长图 ┃ 关闭) */}
      {committed && screenshotLayout && (
        <ActionBar
          barRef={(node) => { actionBarRef.current = node; }}
          x={screenshotLayout.action.x}
          y={screenshotLayout.action.y}
          side={screenshotLayout.action.side}
          railMaxHeight={Math.max(0, logicalSize.h - SCREENSHOT_LAYOUT.margin * 2)}
          panelMaxWidth={Math.max(0, Math.min(
            SCREENSHOT_LAYOUT.actionPanelMaxWidth,
            logicalSize.w - SCREENSHOT_LAYOUT.margin * 2
              - SCREENSHOT_LAYOUT.actionRailWidth - SCREENSHOT_LAYOUT.actionPanelGap,
          ))}
          panel={sidePanel}
          board={board}
          onBoard={changeBoard}
          onRefresh={() => void refreshFrame()}
          onPanel={(p) => setSidePanel((cur) => (cur === p ? "none" : p))}
          cornerRadius={cornerRadius}
          onCornerRadiusChange={setCornerRadius}
          onCopy={() => void doCopy()}
          onPin={() => void doPin()}
          onSave={() => void doSave()}
          onScroll={() => void doScroll()}
          onOcr={() => void runOcr()}
          onBarcode={() => void runOcr(true)}
          ocrLoading={ocrState?.status === "loading"}
          onPick={startPicking}
          picking={picking}
          onCancel={() => void screenshotCancel()}
        />
      )}

      {ocrState && (
        <div
          data-screenshot-part="ocr-overlay"
          style={{
            position: "fixed", inset: 0, zIndex: 100,
            display: "flex", alignItems: "center", justifyContent: "center",
            padding: 24, boxSizing: "border-box",
            background: "rgba(0,0,0,0.58)", cursor: "default", userSelect: "none",
          }}
          onMouseDown={(e) => e.stopPropagation()}
          onMouseMove={(e) => e.stopPropagation()}
          onMouseUp={(e) => e.stopPropagation()}
          onClick={(e) => e.stopPropagation()}
          onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); }}
        >
          <div
            data-screenshot-part="ocr-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="screenshot-ocr-title"
            tabIndex={-1}
            autoFocus
            style={{
              width: "min(560px, calc(100vw - 32px))",
              maxHeight: "calc(100dvh - 40px)",
              display: "flex", flexDirection: "column",
              background: "rgba(37,40,47,0.98)", color: "#e8ebf0",
              border: "1px solid rgba(255,255,255,0.14)", borderRadius: 14,
              boxShadow: "0 20px 56px rgba(0,0,0,0.58), inset 0 1px rgba(255,255,255,0.035)",
              overflow: "hidden",
              outline: "none", userSelect: "text",
            }}
            onContextMenu={(e) => e.stopPropagation()}
          >
            <div style={{
              display: "flex", alignItems: "center", gap: 10,
              padding: "13px 16px 12px", borderBottom: "1px solid rgba(255,255,255,0.09)",
              userSelect: "none",
            }}>
              <Icon name={scanningCode ? "qrCode" : "ocr"} size={17} color="#60a5fa" />
              <div style={{ flex: 1, minWidth: 0 }}>
                <div id="screenshot-ocr-title" style={{ fontSize: 14, lineHeight: 1.35, fontWeight: 600 }}>
                  {resultTitle}
                </div>
                {ocrState.status === "success" && (
                  <div style={{ marginTop: 3, color: "#969eaa", fontSize: 11.5, fontVariantNumeric: "tabular-nums" }}>
                    {ocrTextSummary(ocrState.text)}
                  </div>
                )}
              </div>
              <button
                type="button"
                data-screenshot-part="ocr-close"
                aria-label={`关闭 ${resultTitle}（Esc）`}
                title="关闭（Esc）"
                onClick={closeOcr}
                style={{
                  flex: "0 0 auto", display: "grid", placeItems: "center",
                  width: 30, height: 30, padding: 0, border: 0, borderRadius: 8,
                  color: "#a9b0bb", background: "transparent", cursor: "pointer",
                }}
                onMouseEnter={(e) => { e.currentTarget.style.background = "rgba(255,255,255,0.08)"; e.currentTarget.style.color = "#f3f4f6"; }}
                onMouseLeave={(e) => { e.currentTarget.style.background = "transparent"; e.currentTarget.style.color = "#a9b0bb"; }}
              >
                <Icon name="x" size={16} />
              </button>
            </div>

            <div style={{
              padding: 16, minHeight: 0, overflow: "hidden", boxSizing: "border-box",
            }}>
              {ocrState.status === "loading" && (
                <div
                  data-screenshot-part="ocr-loading"
                  style={{
                    minHeight: 124, display: "flex", alignItems: "center", justifyContent: "center",
                    gap: 10, color: "#a9b0bb", fontSize: 13,
                  }}
                >
                  <Icon name="spinner" size={18} className="spin" />
                  <span>{scanningCode ? "正在识别二维码和条形码…" : "正在识别选区文字…"}</span>
                </div>
              )}
              {ocrState.status === "success" && (
                <>
                  <div
                    data-screenshot-part="ocr-result"
                    aria-label={resultTitle + "文本"}
                    aria-live="polite"
                    style={{
                      width: "100%", minHeight: 116, maxHeight: "min(44vh, 420px)",
                      boxSizing: "border-box", overflowY: "auto",
                      background: "rgba(255,255,255,0.035)", color: "#eef1f5",
                      border: "1px solid rgba(255,255,255,0.10)", borderRadius: 10,
                      padding: "13px 15px", outline: "none",
                      fontFamily: isHexText(ocrState.text)
                        ? "ui-monospace, SFMono-Regular, Consolas, monospace"
                        : "inherit",
                      fontSize: 14, lineHeight: 1.75,
                      userSelect: "text", whiteSpace: "pre-wrap",
                      overflowWrap: "anywhere",
                    }}
                  >
                    {ocrState.text.trim() ? ocrState.text : (
                      <span style={{ display: "block", padding: "28px 0", textAlign: "center", color: "#89919d", fontFamily: "inherit" }}>
                        选区内未检测到文字
                      </span>
                    )}
                  </div>
                  {ocrCopyError && (
                    <div
                      role="alert"
                      style={{ marginTop: 9, color: "#fca5a5", fontSize: 12, userSelect: "none" }}
                    >
                      复制失败：{ocrCopyError}
                    </div>
                  )}
                </>
              )}
              {ocrState.status === "error" && (
                <div
                  data-screenshot-part="ocr-error"
                  role="alert"
                  style={{
                    minHeight: 124, display: "flex", flexDirection: "column",
                    justifyContent: "center", gap: 8, padding: "0 2px",
                  }}
                >
                  <div style={{ color: "#fca5a5", fontSize: 14, fontWeight: 600, userSelect: "none" }}>
                    {scanningCode ? "识码失败" : "OCR 识别失败"}
                  </div>
                  <div style={{
                    color: "#9ca3af", fontSize: 13, lineHeight: 1.6,
                    whiteSpace: "pre-wrap", wordBreak: "break-word", userSelect: "text",
                  }}>
                    {ocrState.message}
                  </div>
                </div>
              )}
            </div>

            <div style={{
              display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12,
              padding: "11px 16px", borderTop: "1px solid rgba(255,255,255,0.09)", userSelect: "none",
            }}>
              <span style={{ color: "#929aa6", fontSize: 11.5, lineHeight: 1.35 }}>
                {ocrState.status === "success" ? "Enter 复制 · Esc 关闭" : "Esc 关闭"}
              </span>
              {ocrState.status === "success" && (
                <OcrButton
                  part="ocr-copy"
                  primary
                  disabled={ocrCopying || !ocrState.text.trim()}
                  onClick={() => void copyOcrText()}
                >
                  {ocrCopying ? (
                    <><Icon name="spinner" size={14} className="spin" /> 复制中…</>
                  ) : ocrCopied ? (
                    <><Icon name="check" size={14} /> 已复制</>
                  ) : (
                    <><Icon name="copy" size={14} /> 复制文本</>
                  )}
                </OcrButton>
              )}
              {ocrState.status === "error" && (
                <OcrButton part="ocr-retry" primary onClick={() => void runOcr(scanningCode)}>
                  重试
                </OcrButton>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

/** 选区右侧竖排操作条:圆角/取色/OCR ┃ 复制/贴图/保存/长图 ┃ 关闭(侧面板弹在左侧) */
function ActionBar(props: {
  barRef: (node: HTMLDivElement | null) => void;
  x: number; y: number; side: "right" | "left";
  railMaxHeight: number; panelMaxWidth: number;
  panel: SidePanel;
  onPanel: (p: SidePanel) => void;
  board: Board;
  onBoard: (mode: Board) => void;
  onRefresh: () => void;
  cornerRadius: number;
  onCornerRadiusChange: (r: number) => void;
  onCopy: () => void; onPin: () => void; onSave: () => void; onScroll: () => void;
  onOcr: () => void; ocrLoading: boolean;
  onBarcode: () => void;
  onPick: () => void; picking: boolean; onCancel: () => void;
}) {
  const { x, y, side, panel } = props;
  const blank = props.board !== "desktop";
  return (
    // 二级卡片跟随竖栏；竖栏在右时面板在右，竖栏翻到选区左侧时面板在更左侧。
    <div
      ref={props.barRef}
      data-screenshot-part="action-bar"
      data-side={side}
      style={{
        position: "absolute", left: x, top: y, zIndex: 30,
        width: "max-content",
        display: "flex", flexDirection: side === "left" ? "row-reverse" : "row",
        alignItems: "flex-start", gap: SCREENSHOT_LAYOUT.actionPanelGap,
      }}
      onMouseDown={(e) => e.stopPropagation()} // 面板/按钮点击不冒泡(滑条不触发重选)
    >
      <FloatingToolRail maxHeight={props.railMaxHeight} dataPart="action-rail">
        <FloatingToolButton tooltipPlacement={side} icon="radius" label="圆角" active={panel === "radius"} onClick={() => props.onPanel("radius")} />
        <FloatingToolButton tooltipPlacement={side} disabled={blank} icon="pipette" label="取色" active={props.picking} onClick={props.onPick} />
        <FloatingToolButton tooltipPlacement={side} disabled={blank} icon="scrollShot" label="长截图" onClick={props.onScroll} />
        <FloatingToolButton
          tooltipPlacement={side}
          icon="ocr"
          label="提取文字（OCR）"
          dataPart="ocr-entry"
          disabled={blank || props.ocrLoading}
          onClick={props.onOcr}
        />
        <FloatingToolButton tooltipPlacement={side} disabled={blank} icon="qrCode" label="识别二维码和条形码" onClick={props.onBarcode} />
        <FloatingToolButton tooltipPlacement={side} disabled={blank} icon="refresh" label="刷新截图" onClick={props.onRefresh} />
        <FloatingToolButton tooltipPlacement={side} icon="palette" label="画板" active={blank || panel === "board"} onClick={() => props.onPanel("board")} />
        <FloatingToolDivider />
        <FloatingToolButton tooltipPlacement={side} icon="copy" label="复制 (Enter / Ctrl+C)" tone="primary" onClick={props.onCopy} />
        <FloatingToolButton tooltipPlacement={side} icon="pin" label="贴图置顶" onClick={props.onPin} />
        <FloatingToolButton tooltipPlacement={side} icon="save" label="另存为 (Ctrl+S)" tone="success" onClick={props.onSave} />
        <FloatingToolDivider />
        <FloatingToolButton tooltipPlacement={side} icon="x" label="取消 (Esc)" tone="danger" onClick={props.onCancel} />
      </FloatingToolRail>
      {panel === "board" && (
        <div style={{ ...sidePanelStyle, gap: 4, padding: 6, maxWidth: props.panelMaxWidth }}>
          {(Object.keys(backgrounds) as Board[]).map(mode => (
            <button type="button" key={mode} aria-pressed={props.board === mode}
              style={{ color: "inherit", background: props.board === mode ? "#3975dd" : "#ffffff0d", padding: "6px 9px", borderRadius: 6, cursor: "pointer", border: 0 }}
              onClick={() => props.onBoard(mode)}>{backgrounds[mode]}</button>
          ))}
        </div>
      )}
      {panel === "radius" && (
        <RadiusPanel
          value={props.cornerRadius}
          onChange={props.onCornerRadiusChange}
          maxWidth={props.panelMaxWidth}
        />
      )}
    </div>
  );
}

function RadiusPanel({
  value, onChange, maxWidth,
}: {
  value: number; onChange: (r: number) => void; maxWidth: number;
}) {
  const scrollable = maxWidth < 210;
  return (
    <div
      data-screenshot-part="radius-panel"
      style={{
        ...sidePanelStyle,
        maxWidth,
        boxSizing: "border-box",
        ...(scrollable ? { overflowX: "auto", overflowY: "hidden", flexWrap: "nowrap" } : {}),
      }}
    >
      <span style={sideRowStyle as React.CSSProperties}>圆角</span>
      <input
        type="range" min={0} max={64} value={value}
        onChange={(e) => onChange(Number(e.target.value))}
        style={{ width: 110 }}
      />
      <span style={{ width: 30, textAlign: "right", fontVariantNumeric: "tabular-nums" }}>{value}px</span>
    </div>
  );
}

const sidePanelStyle: React.CSSProperties = {
  display: "flex", alignItems: "center", gap: 10, padding: "8px 12px",
  borderRadius: 10, background: "rgba(30,30,30,0.92)",
  border: "1px solid rgba(255,255,255,0.1)",
  color: "#e5e7eb", fontSize: 12, boxShadow: "0 2px 8px rgba(0,0,0,0.2)",
  flexWrap: "wrap", width: "max-content", maxWidth: 260,
};
const sideRowStyle: React.CSSProperties = { display: "flex", alignItems: "center", gap: 6 };

function OcrButton({
  part, primary, disabled, onClick, children,
}: {
  part: string; primary?: boolean; disabled?: boolean; onClick: () => void; children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      data-screenshot-part={part}
      disabled={disabled}
      onClick={onClick}
      style={{
        minWidth: 68, height: 34, padding: "0 14px", borderRadius: 8,
        border: primary ? "1px solid transparent" : "1px solid rgba(255,255,255,0.14)",
        background: primary ? "#2563eb" : "rgba(55,65,81,0.9)",
        color: "#fff", fontSize: 13, fontFamily: "inherit",
        display: "inline-flex", alignItems: "center", justifyContent: "center", gap: 7,
        cursor: disabled ? "not-allowed" : "pointer", opacity: disabled ? 0.5 : 1,
      }}
    >
      {children}
    </button>
  );
}

function ocrTextSummary(text: string): string {
  const lines = text.split(/\r?\n/).filter((line) => line.trim()).length;
  const characters = Array.from(text.replace(/\r?\n/g, "").trim()).length;
  return `${lines} 行 · ${characters} 字`;
}

function isHexText(text: string): boolean {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  return lines.length > 0 && lines.every((line) => line.length >= 12 && /^[\da-f]+$/i.test(line));
}

/// 区外变暗遮罩:单个 path + fill-rule=evenodd 挖出圆角选区。
/// 圆角外的四个小角也在此 path 内(即"全屏减去圆角矩形"),因此角部同样变暗。
function DimMask({
  rect, width, height, radius = 0,
}: {
  rect: ScreenshotRect;
  width: number;
  height: number;
  /** 圆角半径(CSS 像素);0 = 直角 */
  radius?: number;
}) {
  const r = Math.max(0, Math.min(radius, rect.width / 2, rect.height / 2));
  const { x, y, width: w, height: h } = rect;
  const rr = r;
  // 圆角矩形子路径(顺时针)
  const rounded = [
    `M ${x + rr} ${y}`,
    `H ${x + w - rr}`,
    `A ${rr} ${rr} 0 0 1 ${x + w} ${y + rr}`,
    `V ${y + h - rr}`,
    `A ${rr} ${rr} 0 0 1 ${x + w - rr} ${y + h}`,
    `H ${x + rr}`,
    `A ${rr} ${rr} 0 0 1 ${x} ${y + h - rr}`,
    `V ${y + rr}`,
    `A ${rr} ${rr} 0 0 1 ${x + rr} ${y}`,
    "Z",
  ].join(" ");
  // 外框(逆时针)+ 内圆角矩形(顺时针)→ evenodd 得到"外框减内框"
  const outer = `M 0 0 H ${width} V ${height} H 0 Z`;
  return (
    <svg
      width={width}
      height={height}
      style={{ position: "absolute", left: 0, top: 0, pointerEvents: "none" }}
    >
      <path
        d={`${outer} ${rounded}`}
        fill="rgba(0,0,0,0.45)"
        fillRule="evenodd"
      />
    </svg>
  );
}

/** 放大镜 + 取色提示 */
function Magnifier({
  canvasRef, x, y, boundW, hex,
}: {
  canvasRef: React.MutableRefObject<HTMLCanvasElement | null>;
  x: number; y: number; boundW: number; hex: string | null;
}) {
  const size = MAG_SIZE + 26;
  const offset = 28;
  // 靠右时翻转到左侧
  const flip = x + size + offset > boundW;
  const left = flip ? x - size - offset : x + offset;
  return (
    <div
      style={{
        position: "absolute", left: Math.max(0, left), top: Math.max(0, Math.min(y - size / 2, innerHeight - size - 14)), pointerEvents: "none",
        background: "rgba(30,32,38,0.95)", borderRadius: 8, padding: 6,
        boxShadow: "0 4px 16px rgba(0,0,0,0.4)", zIndex: 30,
      }}
    >
      <canvas
        ref={canvasRef}
        width={MAG_SIZE}
        height={MAG_SIZE}
        style={{ display: "block", borderRadius: 4, border: "1px solid #4b5563" }}
      />
      <div style={{ color: "#e5e7eb", fontSize: 12, marginTop: 4, textAlign: "center" }}>
        {hex ?? "—"}
        {hex && (
          <span style={{ display: "inline-block", width: 12, height: 12, borderRadius: 3, background: hex, marginLeft: 6, verticalAlign: "middle", border: "1px solid #6b7280" }} />
        )}
      </div>
    </div>
  );
}

// ---- 手柄几何 ----

type HandleKey = "nw" | "n" | "ne" | "e" | "se" | "s" | "sw" | "w";

const HANDLES: { key: HandleKey; cursor: string }[] = [
  { key: "nw", cursor: "nwse-resize" },
  { key: "n", cursor: "ns-resize" },
  { key: "ne", cursor: "nesw-resize" },
  { key: "e", cursor: "ew-resize" },
  { key: "se", cursor: "nwse-resize" },
  { key: "s", cursor: "ns-resize" },
  { key: "sw", cursor: "nesw-resize" },
  { key: "w", cursor: "ew-resize" },
];

function handlePos(r: ScreenshotRect, key: HandleKey): { x: number; y: number } {
  const cx = r.x + r.width / 2;
  const cy = r.y + r.height / 2;
  const right = r.x + r.width;
  const bottom = r.y + r.height;
  switch (key) {
    case "nw": return { x: r.x, y: r.y };
    case "n": return { x: cx, y: r.y };
    case "ne": return { x: right, y: r.y };
    case "e": return { x: right, y: cy };
    case "se": return { x: right, y: bottom };
    case "s": return { x: cx, y: bottom };
    case "sw": return { x: r.x, y: bottom };
    case "w": return { x: r.x, y: cy };
  }
}

/** 8 向缩放:按拖动增量调整矩形(以原矩形为基准) */
function resizeRect(
  drag: { startX: number; startY: number; orig: ScreenshotRect; handle: string },
  p: { x: number; y: number },
  bound: { w: number; h: number },
): ScreenshotRect {
  const dx = p.x - drag.startX;
  const dy = p.y - drag.startY;
  const o = drag.orig;
  let x1 = o.x, y1 = o.y, x2 = o.x + o.width, y2 = o.y + o.height;
  const h = drag.handle;
  if (h.includes("w")) x1 = o.x + dx;
  if (h.includes("e")) x2 = o.x + o.width + dx;
  if (h.includes("n")) y1 = o.y + dy;
  if (h.includes("s")) y2 = o.y + o.height + dy;
  // 防翻转:边最小 4px
  if (x2 - x1 < MIN_SELECT) {
    if (h.includes("w")) x1 = x2 - MIN_SELECT; else x2 = x1 + MIN_SELECT;
  }
  if (y2 - y1 < MIN_SELECT) {
    if (h.includes("n")) y1 = y2 - MIN_SELECT; else y2 = y1 + MIN_SELECT;
  }
  const r = { x: x1, y: y1, width: x2 - x1, height: y2 - y1 };
  // clamp 到屏幕内
  const cx = Math.min(Math.max(0, r.x), bound.w - MIN_SELECT);
  const cy = Math.min(Math.max(0, r.y), bound.h - MIN_SELECT);
  const shiftX = r.x - cx;
  const shiftY = r.y - cy;
  return {
    x: cx, y: cy,
    width: Math.min(r.width + shiftX, bound.w - cx),
    height: Math.min(r.height + shiftY, bound.h - cy),
  };
}

function ocrErrorText(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return String(error);
}
