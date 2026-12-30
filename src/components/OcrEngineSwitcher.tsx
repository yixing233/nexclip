import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Icon } from "../icons";
import { subscribeEvent } from "../ipc/events";
import {
  ocrEngineCancelDownload,
  ocrEngineDownload,
  ocrEngineDownloadState,
  ocrEnginesList,
  type DownloadProgress,
  type EngineInfo,
} from "../ipc/ocr";
import { settingsGet, settingsSet } from "../ipc/settings";

export interface OcrEngineSwitcherProps {
  tone: "dark" | "surface";
  disabled?: boolean;
  onSelectEngine: (engineId: string) => void;
}

const FALLBACK_ENGINES: EngineInfo[] = [
  {
    id: "windows",
    name: "Windows OCR",
    description: "系统内置离线识别，无需下载。",
    version: "系统",
    downloadBytes: null,
    installed: true,
    builtIn: true,
    supported: true,
    licenseUrl: null,
    projectUrl: null,
  },
  {
    id: "rapidocr",
    name: "RapidOCR",
    description: "通用离线识别引擎。",
    version: "0.2.0",
    downloadBytes: 24_700_000,
    installed: false,
    builtIn: false,
    supported: true,
    licenseUrl: null,
    projectUrl: null,
  },
  {
    id: "rapidocr-v5",
    name: "PP-OCRv5 极速版（DirectML）",
    description: "GPU 加速常驻推理，速度与精度均衡。",
    version: "5.0",
    downloadBytes: 46_559_695,
    installed: false,
    builtIn: false,
    supported: true,
    licenseUrl: null,
    projectUrl: null,
  },
  {
    id: "rapidocr-v5-server",
    name: "PP-OCRv5 旗舰版（DirectML）",
    description: "Server 旗舰高精度，GPU 加速。",
    version: "5.0-server",
    downloadBytes: 197_894_185,
    installed: false,
    builtIn: false,
    supported: true,
    licenseUrl: null,
    projectUrl: null,
  },
  {
    id: "paddleocr",
    name: "PaddleOCR",
    description: "PaddleOCR-json 本地离线引擎。",
    version: "1.4.1",
    downloadBytes: 51_500_000,
    installed: false,
    builtIn: false,
    supported: true,
    licenseUrl: null,
    projectUrl: null,
  },
];

function shortEngineLabel(id: string, name?: string): string {
  switch (id) {
    case "windows":
      return "Windows";
    case "rapidocr":
      return "RapidOCR";
    case "rapidocr-v5":
      return "v5 极速";
    case "rapidocr-v5-server":
      return "v5 旗舰";
    case "paddleocr":
      return "PaddleOCR";
    default:
      return name || id;
  }
}

function formatSizeMb(bytes: number | null): string {
  if (!bytes || bytes <= 0) return "";
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function progressPercent(progress: DownloadProgress | null): number {
  if (!progress || !progress.total || progress.total <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round((progress.downloaded / progress.total) * 100)));
}

function errorMessage(error: unknown): string {
  if (typeof error === "string" && error.trim()) return error.trim();
  if (error instanceof Error && error.message.trim()) return error.message.trim();
  return "操作失败";
}

export function OcrEngineSwitcher({ tone, disabled = false, onSelectEngine }: OcrEngineSwitcherProps) {
  const [engines, setEngines] = useState<EngineInfo[]>([]);
  const [currentEngine, setCurrentEngine] = useState<string>("windows");
  const [download, setDownload] = useState<DownloadProgress | null>(null);
  const [open, setOpen] = useState(false);
  const [busyError, setBusyError] = useState<string | null>(null);
  const [menuPos, setMenuPos] = useState<{ left: number; top: number; above: boolean } | null>(null);

  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const autoSwitchRef = useRef<string | null>(null);
  const onSelectRef = useRef(onSelectEngine);
  onSelectRef.current = onSelectEngine;

  const loadState = useCallback(async () => {
    try {
      const [list, settings, activeDownload] = await Promise.all([
        ocrEnginesList(),
        settingsGet(),
        ocrEngineDownloadState(),
      ]);
      const ocrOnly = list.filter((item) => item.category !== "formula");
      setEngines(ocrOnly.length > 0 ? ocrOnly : FALLBACK_ENGINES);
      setCurrentEngine(settings.ocrEngine || "windows");
      setDownload(
        activeDownload && (activeDownload.status === "downloading" || activeDownload.status === "installing")
          ? activeDownload
          : null,
      );
    } catch {
      setEngines((prev) => (prev.length > 0 ? prev : FALLBACK_ENGINES));
    }
  }, []);

  useEffect(() => {
    void loadState();
  }, [loadState]);

  const activateEngine = useCallback(async (engineId: string) => {
    setBusyError(null);
    setCurrentEngine(engineId);
    setOpen(false);
    try {
      await settingsSet({ ocrEngine: engineId });
    } catch {
      // Still run one-shot recognition even if settings persistence is unavailable in mock mode.
    }
    onSelectRef.current(engineId);
  }, []);

  useEffect(() => {
    let active = true;
    const stop = subscribeEvent<DownloadProgress>("ocr-engine-download-progress", ({ payload }) => {
      if (!active) return;
      if (payload.status === "downloading" || payload.status === "installing") {
        setDownload(payload);
        setBusyError(null);
        return;
      }
      setDownload(null);
      if (payload.status === "ready") {
        void ocrEnginesList().then((list) => {
          if (!active) return;
          const ocrOnly = list.filter((item) => item.category !== "formula");
          if (ocrOnly.length > 0) setEngines(ocrOnly);
          if (autoSwitchRef.current === payload.engineId) {
            autoSwitchRef.current = null;
            void activateEngine(payload.engineId);
          }
        }).catch(() => {});
      } else if (payload.status === "error") {
        if (autoSwitchRef.current === payload.engineId) {
          autoSwitchRef.current = null;
        }
        setBusyError(payload.error || "模型下载失败");
      } else if (payload.status === "cancelled") {
        if (autoSwitchRef.current === payload.engineId) {
          autoSwitchRef.current = null;
        }
      }
    });
    return () => {
      active = false;
      stop();
    };
  }, [activateEngine]);

  const updatePosition = useCallback(() => {
    const btn = triggerRef.current;
    if (!btn) return;
    const rect = btn.getBoundingClientRect();
    const menuWidth = 286;
    const estimatedHeight = 250;
    const margin = 8;
    const spaceBelow = window.innerHeight - rect.bottom - margin;
    const spaceAbove = rect.top - margin;
    const above = spaceBelow < estimatedHeight && spaceAbove > spaceBelow;
    const left = Math.max(margin, Math.min(rect.right - menuWidth, window.innerWidth - menuWidth - margin));
    const top = above ? Math.max(margin, rect.top - 6) : Math.min(window.innerHeight - margin, rect.bottom + 6);
    setMenuPos({ left, top, above });
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    updatePosition();
    const onRelayout = () => updatePosition();
    window.addEventListener("resize", onRelayout);
    window.addEventListener("scroll", onRelayout, true);
    return () => {
      window.removeEventListener("resize", onRelayout);
      window.removeEventListener("scroll", onRelayout, true);
    };
  }, [open, updatePosition]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener("mousedown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("mousedown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open]);

  const handleDownload = async (engineId: string) => {
    setBusyError(null);
    autoSwitchRef.current = engineId;
    try {
      await ocrEngineDownload(engineId);
      const list = await ocrEnginesList();
      const ocrOnly = list.filter((item) => item.category !== "formula");
      if (ocrOnly.length > 0) setEngines(ocrOnly);
      const ready = list.find((item) => item.id === engineId)?.installed;
      if (ready && autoSwitchRef.current === engineId) {
        autoSwitchRef.current = null;
        await activateEngine(engineId);
      }
    } catch (error) {
      autoSwitchRef.current = null;
      setBusyError(errorMessage(error));
    }
  };

  const handleCancel = async (engineId: string) => {
    autoSwitchRef.current = null;
    try {
      await ocrEngineCancelDownload(engineId);
    } catch {
      // ignore cancel errors
    }
  };

  const activeEngineInfo = engines.find((item) => item.id === currentEngine);
  const activeDownloadPct = progressPercent(download);
  const isDownloading = Boolean(download);
  const triggerLabel = isDownloading
    ? `${shortEngineLabel(download!.engineId)} ${download!.status === "installing" ? "安装中" : `${activeDownloadPct}%`}`
    : shortEngineLabel(currentEngine, activeEngineInfo?.name);

  const menu = open && menuPos ? createPortal(
    <div
      ref={menuRef}
      className={`ocr-engine-popover tone-${tone}${menuPos.above ? " is-above" : ""}`}
      data-screenshot-part="ocr-engine-menu"
      role="region"
      aria-label="选择 OCR 识别模型"
      style={{ left: menuPos.left, top: menuPos.top }}
      onMouseDown={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
    >
      <div className="ocr-engine-popover-head">
        <span>OCR 识别模型</span>
        <span className="ocr-engine-popover-sub">切换后立即重新识别</span>
      </div>
      <div className="ocr-engine-list" role="list">
        {engines.map((engine) => {
          const selected = engine.id === currentEngine;
          const downloadingThis = download?.engineId === engine.id;
          const otherDownloading = isDownloading && !downloadingThis;
          const canActivateRow = engine.installed && engine.supported && !disabled;
          const badgeText = engine.id === "rapidocr-v5-server"
            ? "旗舰 GPU"
            : engine.id === "rapidocr-v5"
              ? "极速 GPU"
              : null;
          const sizeLabel = formatSizeMb(engine.downloadBytes);

          return (
            <div
              key={engine.id}
              className={`ocr-engine-item${selected ? " is-selected" : ""}${!engine.supported ? " is-disabled" : ""}`}
              role="listitem"
              tabIndex={canActivateRow ? 0 : undefined}
              onClick={() => {
                if (!canActivateRow) return;
                void activateEngine(engine.id);
              }}
              onKeyDown={(event) => {
                if (event.target !== event.currentTarget || !canActivateRow) return;
                if (event.key === "Enter" || event.key === " ") {
                  event.preventDefault();
                  void activateEngine(engine.id);
                }
              }}
            >
              <div className="ocr-engine-item-main">
                <div className="ocr-engine-item-title-row">
                  <span className="ocr-engine-item-name">{shortEngineLabel(engine.id, engine.name)}</span>
                  {badgeText && <span className="ocr-engine-tag">{badgeText}</span>}
                  {engine.builtIn && <span className="ocr-engine-tag muted">内置</span>}
                </div>
                <div className="ocr-engine-item-desc">
                  {engine.installed
                    ? engine.builtIn
                      ? "系统自带，免下载"
                      : "已安装，点击切换"
                    : sizeLabel
                      ? `需下载 ${sizeLabel}`
                      : engine.description}
                </div>
              </div>
              <div className="ocr-engine-item-action" onClick={(event) => event.stopPropagation()}>
                {engine.installed ? (
                  selected ? (
                    <span className="ocr-engine-check" aria-label="当前模型">
                      <Icon name="check" size={14} />
                    </span>
                  ) : (
                    <button
                      type="button"
                      className="ocr-engine-action-btn"
                      disabled={disabled}
                      onClick={() => void activateEngine(engine.id)}
                    >
                      切换
                    </button>
                  )
                ) : downloadingThis ? (
                  <div className="ocr-engine-downloading">
                    <Icon name="spinner" size={13} className="spin" />
                    <span>{download?.status === "installing" ? "安装" : `${activeDownloadPct}%`}</span>
                    <button
                      type="button"
                      className="ocr-engine-cancel-btn"
                      aria-label="取消下载"
                      onClick={() => void handleCancel(engine.id)}
                    >
                      <Icon name="x" size={12} />
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    className="ocr-engine-action-btn primary"
                    disabled={!engine.supported || otherDownloading}
                    onClick={() => void handleDownload(engine.id)}
                  >
                    <Icon name="download" size={12} />
                    <span>下载</span>
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>
      {busyError && (
        <div className="ocr-engine-error" role="alert">
          {busyError}
        </div>
      )}
    </div>,
    document.body,
  ) : null;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={`ocr-engine-trigger tone-${tone}${open ? " is-open" : ""}`}
        data-screenshot-part="ocr-engine-switcher"
        aria-expanded={open}
        title="切换或下载 OCR 识别模型"
        disabled={disabled && !isDownloading}
        onMouseDown={(event) => {
          event.stopPropagation();
        }}
        onClick={(event) => {
          event.stopPropagation();
          setOpen((prev) => {
            const next = !prev;
            if (next) void loadState();
            return next;
          });
        }}
      >
        {isDownloading && <Icon name="spinner" size={12} className="spin" />}
        <span className="ocr-engine-trigger-label">{triggerLabel}</span>
        <Icon name="chevronDown" size={12} />
      </button>
      {menu}
    </>
  );
}
