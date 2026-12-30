// 贴图工具条窗口(独立窗口,label = pin-tools-{id})。
// 参考 flashot src/pin/PinControls.tsx:44px 宽竖排、32x32 图标按钮、颜色语义。
//
// 常规窗口宽 160px = 左侧 44px 可见竖条 + 右侧 116px 透明区。编辑时窗口扩展承载标注工具栏。
// 这样做的原因:WebView 窗口内的内容无法渲染到窗口边界之外,
// antd/portal tooltip 在窄窗口里容易被裁剪。加宽透明区后,
// tooltip 自绘在透明区内即可完整显示,视觉上仍是"竖条 + 悬浮气泡"。
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { removePinFromGroup } from "../utils/pinGroups";
import { FloatingToolButton, FloatingToolDivider, FloatingToolRail } from "../components/FloatingToolRail";
import AnnotationToolbar from "../components/annotation/Toolbar";
import { DEFAULT_ANNOTATION_CONFIG, type AnnotationConfig, type AnnotationSelection, type Tool } from "../components/annotation/editor";

const SCALES = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3];
/// 可见竖条宽度(与 Rust TOOLS_W 中的左半部分对应)
const RAIL_W = 44;
const RAIL_H = 256;
type PinCommand = "commit" | "cancel" | "undo" | "redo" | "delete";

type AnnotationState = {
  tool: Tool;
  config: AnnotationConfig;
  canUndo: boolean;
  canRedo: boolean;
};

type PinToolsState = {
  revision: number;
  visible: boolean;
  editing: boolean;
  scaleMenuOpen: boolean;
};

function pinIdFromToolsLabel(label: string): string | null {
  const m = /^pin-tools-(.+)$/.exec(label);
  return m ? m[1] : null;
}

function isEditableTarget(target: EventTarget | null): boolean {
  return target instanceof HTMLElement
    && (target.tagName === "INPUT"
      || target.tagName === "TEXTAREA"
      || target.tagName === "SELECT"
      || target.isContentEditable);
}

export default function PinTools() {
  const pinId = pinIdFromToolsLabel(getCurrentWindow().label);
  const [toolsState, setToolsState] = useState<PinToolsState | null>(null);
  const [presentedRevision, setPresentedRevision] = useState<number | null>(null);
  const [copied, setCopied] = useState(false);
  const [tip, setTip] = useState<{ text: string; y: number } | null>(null);
  const [annotationTool, setAnnotationTool] = useState<Tool>("select");
  const [annotationSelection, setAnnotationSelection] = useState<AnnotationSelection | null>(null);
  const [annotationConfig, setAnnotationConfig] = useState<AnnotationConfig>({ ...DEFAULT_ANNOTATION_CONFIG });
  const [annotationHistory, setAnnotationHistory] = useState({ canUndo: false, canRedo: false });
  const [viewport, setViewport] = useState({ width: window.innerWidth, height: window.innerHeight });
  const [adjustOpen, setAdjustOpen] = useState(false);
  const [adj, setAdj] = useState({ grayscale: false, brightness: 0, contrast: 0, saturation: 0 });
  const copiedTimer = useRef<number | undefined>(undefined);
  const stateRef = useRef<PinToolsState | null>(null);
  const requestedRevisionRef = useRef<number | null>(null);

  useEffect(() => () => window.clearTimeout(copiedTimer.current), []);

  const acceptToolsState = (next: PinToolsState, fromSnapshot = false) => {
    const current = stateRef.current;
    if (current && next.revision < current.revision) return;
    if (fromSnapshot && current && next.revision === current.revision) return;
    stateRef.current = next;
    setToolsState(next);
  };

  // 先监听状态事件，再查询快照，避免启动阶段漏掉更早的 revision。
  useEffect(() => {
    if (!pinId) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void (async () => {
      unlisten = await listen<PinToolsState>("pin:tools-state", ({ payload }) => {
        if (!disposed) acceptToolsState(payload);
      });
      if (disposed) {
        unlisten();
        return;
      }
      try {
        const snapshot = await invoke<PinToolsState>("pin_tools_state", { pinId });
        if (!disposed) acceptToolsState(snapshot, true);
      } catch (error) {
        console.error("[贴图工具条] 状态恢复失败", error);
      }
    })();
    return () => {
      disposed = true;
      unlisten?.();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pinId]);

  const visible = toolsState?.visible ?? false;
  const editing = toolsState?.editing ?? false;
  const scaleMenu = toolsState?.scaleMenuOpen ?? false;
  const stateRevision = toolsState?.revision ?? null;
  const ready = Boolean(visible && stateRevision !== null && presentedRevision === stateRevision);

  useLayoutEffect(() => {
    if (!pinId || stateRevision === null) return;
    if (!visible) {
      requestedRevisionRef.current = null;
      setPresentedRevision((current) => (current === null ? current : null));
      return;
    }

    const revision = stateRevision;
    if (presentedRevision === revision || requestedRevisionRef.current === revision) return;
    requestedRevisionRef.current = revision;
    let cancelled = false;
    let firstRaf = 0;
    let secondRaf = 0;
    let cancelViewportWait: (() => void) | null = null;

    const waitForPaintedFrames = () => new Promise<void>((resolve) => {
      firstRaf = window.requestAnimationFrame(() => {
        secondRaf = window.requestAnimationFrame(() => resolve());
      });
    });

    void (async () => {
      try {
        // 绘制一帧隐藏的新模式布局，再调整原生窗口，避免显示上一帧的竖栏。
        await waitForPaintedFrames();
        if (cancelled) return;
        const presented = await invoke<boolean>("pin_tools_present", { pinId, revision });
        if (cancelled || !presented) return;
        // 原生 resize 可能晚于 IPC 返回，等窗口切到目标方向后再解锁绘制。
        await new Promise<void>((resolve) => {
          const matchesMode = () => editing
            ? window.innerWidth >= window.innerHeight
            : window.innerHeight >= window.innerWidth;
          if (matchesMode()) {
            resolve();
            return;
          }

          const finish = () => {
            window.removeEventListener("resize", onResize);
            if (cancelViewportWait === finish) cancelViewportWait = null;
            resolve();
          };
          const onResize = () => {
            if (matchesMode()) finish();
          };
          cancelViewportWait = finish;
          window.addEventListener("resize", onResize);
        });
        if (cancelled) return;
        setViewport({ width: window.innerWidth, height: window.innerHeight });
        await waitForPaintedFrames();
        if (cancelled) return;
        setPresentedRevision(revision);
      } catch (error) {
        console.error("[贴图工具条] 展示失败", error);
      } finally {
        if (requestedRevisionRef.current === revision) requestedRevisionRef.current = null;
      }
    })();

    return () => {
      cancelled = true;
      cancelViewportWait?.();
      cancelViewportWait = null;
      if (firstRaf) window.cancelAnimationFrame(firstRaf);
      if (secondRaf) window.cancelAnimationFrame(secondRaf);
      if (requestedRevisionRef.current === revision) requestedRevisionRef.current = null;
    };
  }, [pinId, stateRevision, visible, presentedRevision]);

  useEffect(() => {
    const updateViewport = () => setViewport({ width: window.innerWidth, height: window.innerHeight });
    window.addEventListener("resize", updateViewport);
    return () => window.removeEventListener("resize", updateViewport);
  }, []);

  useEffect(() => {
    if (!editing) return;
    setAdjustOpen(false);
    setTip(null);
  }, [editing]);

  useEffect(() => {
    const unState = listen<AnnotationState>("pin:annotation-state", ({ payload }) => {
      setAnnotationSelection(null);
      setAnnotationTool(payload.tool);
      setAnnotationConfig(payload.config);
      setAnnotationHistory({ canUndo: payload.canUndo, canRedo: payload.canRedo });
    });
    const unSelection = getCurrentWindow().listen<AnnotationSelection | null>("pin:annotation-selection", ({ payload }) => {
      setAnnotationSelection(payload);
      if (payload) setAnnotationTool("select");
    });
    const unHistory = listen<{ canUndo: boolean; canRedo: boolean }>("pin:annotation-history", ({ payload }) => {
      setAnnotationHistory(payload);
    });
    return () => {
      void unState.then((unlisten) => unlisten());
      void unSelection.then((unlisten) => unlisten());
      void unHistory.then((unlisten) => unlisten());
    };
  }, []);

  useEffect(() => {
    const un = listen<string>("pin:tools-action", ({ payload }) => {
      if (payload !== "adjust") return;
      setAdjustOpen(true);
      if (pinId) {
        void invoke("pin_tools_scale_menu", { pinId, open: false }).catch(() => {});
        void getCurrentWindow().emitTo(`pin-${pinId}`, "pin:tools-action-ack", "adjust").catch(() => {});
      }
    });
    return () => { void un.then((f) => f()); };
  }, []);

  const doCopy = async () => {
    if (!pinId) return;
    try {
      await invoke("pin_copy", { pinId });
      setCopied(true);
      window.clearTimeout(copiedTimer.current);
      copiedTimer.current = window.setTimeout(() => setCopied(false), 1200);
    } catch {
      /* 忽略 */
    }
  };

  const sendPinCommand = (command: PinCommand) => {
    if (!pinId) return;
    void getCurrentWindow().emitTo(`pin-${pinId}`, "pin:command", command).catch(() => {});
  };

  const closePin = () => {
    if (!pinId) return;
    removePinFromGroup(pinId);
    void invoke("pin_close", { pinId }).catch(() => {});
  };

  const toggleEdit = () => {
    if (!pinId) return;
    if (editing) {
      sendPinCommand("commit");
      return;
    }
    setAdjustOpen(false);
    setTip(null);
    // 编辑态下工具条保持可见(否则鼠标一动就找不到"完成"按钮)
    void invoke("pin_edit_state", { pinId, editing: true }).catch(() => {});
  };

  const changeAnnotationTool = (nextTool: Tool) => {
    setAnnotationTool(nextTool);
    void getCurrentWindow().emitTo(`pin-${pinId}`, "pin:annotation-tool", nextTool).catch(() => {});
  };

  const changeAnnotationConfig = (patch: Partial<AnnotationConfig>) => {
    setAnnotationConfig((current) => ({ ...current, ...patch }));
    void getCurrentWindow().emitTo(`pin-${pinId}`, "pin:annotation-config", patch).catch(() => {});
  };

  // 独立工具条窗口通常持有键盘焦点，快捷键需在此完整处理。
  useEffect(() => {
    if (!pinId) return;
    const onKey = (e: KeyboardEvent) => {
      if (isEditableTarget(e.target)) return;
      const mod = e.ctrlKey || e.metaKey;
      const key = e.key.toLowerCase();
      if (editing) {
        if (e.key === "Escape") {
          e.preventDefault();
          sendPinCommand("cancel");
        } else if (mod && !e.altKey && e.key === "Enter") {
          e.preventDefault();
          sendPinCommand("commit");
        } else if (mod && !e.altKey && key === "z") {
          e.preventDefault();
          sendPinCommand(e.shiftKey ? "redo" : "undo");
        } else if (e.key === "Delete" || e.key === "Backspace") {
          e.preventDefault();
          sendPinCommand("delete");
        }
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        closePin();
      } else if (!mod && !e.altKey && key === "e") {
        e.preventDefault();
        toggleEdit();
      } else if (mod && !e.altKey && key === "c") {
        e.preventDefault();
        void doCopy();
      } else if (mod && !e.altKey && key === "s") {
        e.preventDefault();
        void invoke("pin_save", { pinId }).catch(() => {});
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pinId, editing]);

  if (!pinId) return null;

  const editToolbarMaxWidth = Math.min(600, Math.max(0, viewport.width - 16));
  const editToolbarOverflowMode = editToolbarMaxWidth < 571 ? "scroll" : "wrap";

  return (
    <div
      className="pin-tools-root"
      data-pin-tools-ready={ready ? "true" : "false"}
      style={{
        width: "100vw", height: "100vh", position: "relative", background: "transparent",
        visibility: ready ? "visible" : "hidden",
      }}
      onMouseDown={(e) => e.stopPropagation()}
      onWheel={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.preventDefault()}
    >
      {!editing && (
        <div style={{ position: "absolute", left: 0, top: 0 }}>
          <FloatingToolRail maxHeight={viewport.height}>
            <FloatingToolButton
              icon="penLine" label="编辑 (E)"
              onTooltipChange={(text, y) => setTip(text ? { text, y } : null)}
              onClick={toggleEdit}
            />
            <FloatingToolButton
              icon="sliders" label="图像调整" active={adjustOpen}
              onTooltipChange={(text, y) => setTip(text ? { text, y } : null)}
              onClick={() => setAdjustOpen((v) => !v)}
            />
            <FloatingToolButton
              icon="radius" label="缩放" active={scaleMenu}
              onTooltipChange={(text, y) => setTip(text ? { text, y } : null)}
              onClick={() => {
                void invoke("pin_tools_scale_menu", { pinId, open: !scaleMenu }).catch(() => {});
              }}
            />
            {scaleMenu && (
              <div style={{ display: "flex", flexDirection: "column", gap: 2, width: "100%", padding: "2px 3px" }}>
                {SCALES.map((s) => (
                  <button
                    key={s}
                    onClick={() => {
                      void invoke("pin_set_scale_abs", { pinId, percent: Math.round(s * 100) }).catch(() => {});
                      void invoke("pin_tools_scale_menu", { pinId, open: false }).catch(() => {});
                    }}
                    style={{
                      border: "none", background: "rgba(255,255,255,0.08)", color: "#e5e7eb",
                      fontSize: 10, padding: "4px 0", borderRadius: 4, cursor: "pointer",
                    }}
                    onMouseEnter={(e) => (e.currentTarget.style.background = "rgba(255,255,255,0.2)")}
                    onMouseLeave={(e) => (e.currentTarget.style.background = "rgba(255,255,255,0.08)")}
                  >
                    {Math.round(s * 100)}%
                  </button>
                ))}
              </div>
            )}
            <FloatingToolDivider />
            <FloatingToolButton
              icon={copied ? "check" : "copy"} label={copied ? "已复制" : "复制 (Ctrl+C)"} tone="primary"
              onTooltipChange={(text, y) => setTip(text ? { text, y } : null)}
              onClick={() => void doCopy()}
            />
            <FloatingToolButton
              icon="save" label="保存为… (Ctrl+S)" tone="success"
              onTooltipChange={(text, y) => setTip(text ? { text, y } : null)}
              onClick={() => void invoke("pin_save", { pinId }).catch(() => {})}
            />
            <FloatingToolDivider />
            <FloatingToolButton
              icon="x" label="关闭 (Esc)" tone="danger"
              onTooltipChange={(text, y) => setTip(text ? { text, y } : null)}
              onClick={closePin}
            />
          </FloatingToolRail>
        </div>
      )}

      {editing && (
        <div
          style={{
            position: "absolute", left: 0, top: 4,
            width: viewport.width,
            maxHeight: Math.max(100, viewport.height - 8),
            overflow: "auto", display: "flex", flexDirection: "column",
            alignItems: "flex-start", gap: 6,
          }}
          onMouseDown={(event) => event.stopPropagation()}
        >
          <AnnotationToolbar
            editor={null}
            selection={annotationSelection}
            onSelectionConfigChange={patch => {
              void getCurrentWindow().emitTo(`pin-${pinId}`, "pin:selection-config", patch).catch(() => {});
            }}
            tool={annotationTool}
            maxWidth={editToolbarMaxWidth}
            overflowMode={editToolbarOverflowMode}
            canUndo={annotationHistory.canUndo}
            canRedo={annotationHistory.canRedo}
            onUndo={() => sendPinCommand("undo")}
            onRedo={() => sendPinCommand("redo")}
            onToolChange={changeAnnotationTool}
            config={annotationConfig}
            onConfigChange={changeAnnotationConfig}
            onCommit={() => sendPinCommand("commit")}
            onCancel={() => sendPinCommand("cancel")}
            tooltipPlacement="bottom"
          />
        </div>
      )}

      {/* 图像调整面板:竖条右侧展开(窗口已加宽到 160px) */}
      {adjustOpen && !editing && (
        <div
          style={{
            position: "absolute", left: RAIL_W + 6, top: 0, width: 108,
            background: "rgb(30,30,30)", borderRadius: 8, padding: 8,
            border: "1px solid rgba(255,255,255,0.1)",
            boxShadow: "0 2px 8px rgba(0,0,0,0.2)",
            display: "flex", flexDirection: "column", gap: 6,
            color: "#e5e7eb", fontSize: 11,
          }}
          onMouseDown={(e) => e.stopPropagation()}
        >
          <label style={{ display: "flex", alignItems: "center", gap: 4, cursor: "pointer" }}>
            <input
              type="checkbox" checked={adj.grayscale}
              onChange={(e) => setAdj((v) => ({ ...v, grayscale: e.target.checked }))}
            />
            灰度
          </label>
          <AdjSlider label="亮度" value={adj.brightness} onChange={(v) => setAdj((s) => ({ ...s, brightness: v }))} />
          <AdjSlider label="对比" value={adj.contrast} onChange={(v) => setAdj((s) => ({ ...s, contrast: v }))} />
          <AdjSlider label="饱和" value={adj.saturation} onChange={(v) => setAdj((s) => ({ ...s, saturation: v }))} />
          <div style={{ display: "flex", gap: 4 }}>
            <button
              onClick={() => {
                void invoke("pin_apply_adjustments", {
                  pinId,
                  grayscale: adj.grayscale,
                  brightness: adj.brightness,
                  contrast: adj.contrast,
                  saturation: adj.saturation,
                }).then(() => {
                  // 应用后重置面板值(已烘焙进原图)
                  setAdj({ grayscale: false, brightness: 0, contrast: 0, saturation: 0 });
                  setAdjustOpen(false);
                }).catch((e) => console.error("[贴图调整] 应用失败", e));
              }}
              style={panelBtn("#2563eb")}
            >
              应用
            </button>
            <button
              onClick={() => {
                setAdj({ grayscale: false, brightness: 0, contrast: 0, saturation: 0 });
                setAdjustOpen(false);
              }}
              style={panelBtn("#4b5563")}
            >
              取消
            </button>
          </div>
        </div>
      )}

      {/* 自绘 tooltip:渲染到右侧透明区,不受竖条尺寸限制 */}
      {tip && (
        <div
          style={{
            position: "absolute", left: RAIL_W + 6, top: tip.y,
            transform: "translateY(-50%)",
            padding: "4px 10px", borderRadius: 6,
            background: "rgba(38,38,44,0.96)", color: "#f0f0f5",
            fontSize: 12, whiteSpace: "nowrap",
            border: "1px solid rgba(255,255,255,0.12)",
            boxShadow: "0 2px 6px rgba(0,0,0,0.22)",
            pointerEvents: "none", zIndex: 100,
          }}
        >
          {tip.text}
        </div>
      )}
    </div>
  );
}

/// 调整滑条(-100..100)
function AdjSlider({ label, value, onChange }: { label: string; value: number; onChange: (v: number) => void }) {
  return (
    <label style={{ display: "flex", flexDirection: "column", gap: 2 }}>
      <span style={{ display: "flex", justifyContent: "space-between" }}>
        <span>{label}</span>
        <span style={{ fontVariantNumeric: "tabular-nums", opacity: 0.75 }}>{value}</span>
      </span>
      <input
        type="range" min={-100} max={100} value={value}
        onChange={(e) => onChange(Number(e.target.value))}
        style={{ width: "100%" }}
      />
    </label>
  );
}

function panelBtn(bg: string): React.CSSProperties {
  return {
    flex: 1, padding: "3px 0", border: "none", borderRadius: 5, cursor: "pointer",
    background: bg, color: "#fff", fontSize: 11,
  };
}
