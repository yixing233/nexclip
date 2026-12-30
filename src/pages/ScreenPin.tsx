// 贴图窗口(图片 + 可选标注编辑层),label = pin-{id}。
// 编辑态由工具条窗口 pin-tools-{id} 通过 pin:edit 事件切换。
import { useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { subscribeEvent } from "../ipc/events";
import { pinDropData } from "../utils/pinDrop";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { LogicalSize } from "@tauri-apps/api/dpi";
import PinRegion, { type PinRegionBounds } from "../components/PinRegion";
import { pinIdFromLabel, pinImageUrl } from "../ipc/screenshot";
import { AnnotationEditor, DEFAULT_ANNOTATION_CONFIG, type AnnotationConfig, type Tool } from "../components/annotation/editor";
import PinContextMenu from "../components/PinContextMenu";
import { removePinFromGroup } from "../utils/pinGroups";
import { PIN_OPACITY_MIN, PIN_OPACITY_STEP, usePinOpacity } from "../utils/usePinOpacity";
import { Icon } from "../icons";

type PinCommand = "commit" | "cancel" | "undo" | "redo" | "delete";
const PIN_DRAG_THRESHOLD = 4;

function isEditableTarget(target: EventTarget | null): boolean {
  return target instanceof HTMLElement
    && (target.tagName === "INPUT"
      || target.tagName === "TEXTAREA"
      || target.tagName === "SELECT"
      || target.isContentEditable);
}

export default function ScreenPin() {
  const pinId = pinIdFromLabel(getCurrentWindow().label);
  const [src, setSrc] = useState<string | null>(null);
  const [text, setText] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [region, setRegion] = useState<"crop" | "mini" | null>(null);
  const [mini, setMini] = useState<{ width: number; height: number; x: number; y: number } | null>(null);
  const [problem, setProblem] = useState("");
  const [dropping, setDropping] = useState(false);
  const [selection, setSelection] = useState<string[]>([]);
  const { opacity, showHint, changeOpacity } = usePinOpacity(pinId, selection);
  const [opacityOpen, setOpacityOpen] = useState(false);
  const selected = !!pinId && selection.includes(pinId);
  const moving = useRef<{ pointerId: number; x: number; y: number; group: boolean } | null>(null);
  const pendingMove = useRef({ dx: 0, dy: 0, sending: false });
  useEffect(() => subscribeEvent<string[]>("pin:selection", e => setSelection(e.payload)), []);
  const movePin = async (e: React.PointerEvent<HTMLDivElement>) => {
    const origin = moving.current;
    if (!origin || origin.pointerId !== e.pointerId || !(e.buttons & 1)) return;
    const deltaX = e.screenX - origin.x;
    const deltaY = e.screenY - origin.y;
    if (!origin.group) {
      // Windows 原生拖动会接管鼠标，等指针移出点击容差后再启动，保留双击事件。
      if (Math.max(Math.abs(deltaX), Math.abs(deltaY)) < PIN_DRAG_THRESHOLD) return;
      moving.current = null;
      e.currentTarget.releasePointerCapture(e.pointerId);
      try { await getCurrentWindow().startDragging(); }
      catch (error) { setProblem(String(error)); }
      return;
    }
    const pending = pendingMove.current;
    pending.dx += deltaX * devicePixelRatio;
    pending.dy += deltaY * devicePixelRatio;
    origin.x = e.screenX;
    origin.y = e.screenY;
    if (pending.sending) return;
    pending.sending = true;
    try {
      while (Math.round(pending.dx) || Math.round(pending.dy)) {
        const dx = Math.round(pending.dx), dy = Math.round(pending.dy);
        pending.dx -= dx;
        pending.dy -= dy;
        await invoke("pin_move_selection", { dx, dy });
      }
    } catch (error) { setProblem(String(error)); }
    finally { pending.sending = false; }
  };
  useEffect(() => {
    if (!problem) return;
    const timer = setTimeout(() => setProblem(""), 4000);
    return () => clearTimeout(timer);
  }, [problem]);
  const restoreMini = async () => {
    if (!mini) return;
    await getCurrentWindow().setSize(new LogicalSize(mini.width, mini.height));
    setMini(null);
  };
  const applyRegion = async (bounds: PinRegionBounds) => {
    if (region === "crop") {
      await invoke("pin_transform", { pinId, action: "crop", region: bounds });
    } else {
      const [left, top, right, bottom] = bounds;
      const width = window.innerWidth, height = window.innerHeight;
      await getCurrentWindow().setSize(new LogicalSize(Math.round(width * (right - left)), Math.round(height * (bottom - top))));
      setMini({ width, height, x: left * width, y: top * height });
    }
    setRegion(null);
  };
  const [tool, setTool] = useState<Tool>("select");
  const [annConfig, setAnnConfig] = useState<AnnotationConfig>({ ...DEFAULT_ANNOTATION_CONFIG });
  const [editor, setEditor] = useState<AnnotationEditor | null>(null);
  const [annotationCanUndo, setAnnotationCanUndo] = useState(false);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const textRef = useRef<HTMLPreElement | null>(null);
  /// 每次保存后递增,触发 <img> 重新加载(绕过浏览器缓存)
  const [rev, setRev] = useState(0);
  const [toolsVisible, setToolsVisible] = useState(false);
  const [shadowEnabled, setShadowEnabled] = useState(true);
  const [pinSize, setPinSize] = useState(() => ({ width: window.innerWidth, height: window.innerHeight }));
  const [originalSize, setOriginalSize] = useState<{ width: number; height: number } | null>(null);

  useEffect(() => {
    const onResize = () => setPinSize({ width: window.innerWidth, height: window.innerHeight });
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  const closePin = () => {
    if (!pinId) return;
    removePinFromGroup(pinId);
    void invoke("pin_close", { pinId }).catch(() => {});
  };

  const setToolsVisibility = async (visible: boolean): Promise<boolean> => {
    if (!pinId) return false;
    try {
      await invoke("pin_tools_show", { pinId, visible });
      setToolsVisible(visible);
      return true;
    } catch (error) {
      console.error("[贴图工具条] 显示状态更新失败", error);
      return false;
    }
  };

  useEffect(() => {
    if (!pinId) return;
    void invoke<string | null>("pin_image_path", { pinId }).then((path) => {
      if (path) {
        setText(null);
        setSrc(pinImageUrl(pinId));
      } else {
        setSrc(null);
        void invoke<string | null>("pin_text_get", { pinId }).then(setText).catch(() => setText(null));
      }
    }).catch(() => setSrc(pinImageUrl(pinId)));
  }, [pinId, rev]);

  // 编辑态开关(由工具条窗口控制)
  useEffect(() => {
    if (!pinId) return;
    const un = listen<{ pinId: string; editing: boolean }>("pin:edit", ({ payload }) => {
      if (payload.pinId !== pinId) return;
      setOpacityOpen(false);
      setEditing(payload.editing);
      if (payload.editing) setToolsVisible(true);
    });
    // 图像调整等外部改动后刷新图片
    const un2 = listen("pin:refresh", () => setRev((n) => n + 1));
    return () => {
      void un.then((f) => f());
      void un2.then((f) => f());
    };
  }, [pinId]);

  // 滚轮缩放(编辑态下不缩放,避免与画布冲突)
  useEffect(() => {
    if (!pinId) return;
    const onWheel = (e: WheelEvent) => {
      if (editing || region || mini) return;
      e.preventDefault();
      if (!e.deltaY) return;
      if (e.ctrlKey) {
        changeOpacity(value => value - Math.sign(e.deltaY) * PIN_OPACITY_STEP);
        return;
      }
      if (e.target instanceof Element && e.target.closest(".pin-opacity-panel")) return;
      void invoke("pin_set_scale", { pinId, scale: e.deltaY < 0 ? 1.08 : 1 / 1.08 }).catch(() => {});
    };
    window.addEventListener("wheel", onWheel, { passive: false });
    return () => window.removeEventListener("wheel", onWheel);
  }, [pinId, editing, region, mini, changeOpacity]);

  // 快捷键
  useEffect(() => {
    if (!pinId) return;
    const onKey = (e: KeyboardEvent) => {
      if (opacityOpen) {
        if (e.key === "Escape" || (e.key === "Enter" && e.target instanceof HTMLInputElement)) {
          e.preventDefault();
          setOpacityOpen(false);
        }
        return;
      }
      if (isEditableTarget(e.target)) return;
      if (region) return;
      if (mini) {
        if (e.key === "Escape") void restoreMini().catch((e) => setProblem(String(e)));
        return;
      }
      const mod = e.ctrlKey || e.metaKey;
      const key = e.key.toLowerCase();
      if (editing) {
        if (e.key === "Escape") {
          e.preventDefault();
          void exitEdit(false);
        } else if (mod && key === "enter") {
          e.preventDefault();
          void exitEdit(true);
        } else if (mod && key === "z") {
          e.preventDefault();
          if (e.shiftKey) editor?.redo();
          else editor?.undo();
        } else if (e.key === "Delete" || e.key === "Backspace") {
          e.preventDefault();
          editor?.deleteSelected();
        }
        return;
      }
      if (selected && e.key === "Delete") {
        e.preventDefault();
        for (const id of selection) removePinFromGroup(id);
        void Promise.all(selection.filter(id => id !== pinId).map(id => invoke("pin_close", { pinId: id })))
          .then(closePin).catch(error => setProblem(String(error)));
      } else if (selection.length && e.key === "Escape") {
        e.preventDefault();
        void invoke("pin_selection", { clear: true });
      } else if (e.key === "Escape") {
        e.preventDefault();
        closePin();
      } else if (!mod && !e.altKey && key === "e") {
        e.preventDefault();
        void invoke("pin_edit_state", { pinId, editing: true }).catch(() => {});
      } else if (mod && key === "c") {
        e.preventDefault();
        void invoke("pin_copy", { pinId }).catch(() => {});
      } else if (mod && key === "s") {
        e.preventDefault();
        void invoke("pin_save", { pinId }).catch(() => {});
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pinId, editing, editor, region, mini, selected, selection, opacityOpen]);

  // 进入编辑:等图片就绪后创建 Konva 画布(尺寸=窗口 CSS 尺寸)
  useEffect(() => {
    if (!editing || !hostRef.current || editor) return;
    const img = imgRef.current;
    const host = hostRef.current;
    const textNode = textRef.current;
    if (!img && !textNode) return;
    const w = host.clientWidth || img?.clientWidth || textNode?.clientWidth || 0;
    const h = host.clientHeight || img?.clientHeight || textNode?.clientHeight || 0;
    if (w === 0 || h === 0) return;
    // AnnotationEditor 需要 canvas 底图(马赛克/模糊/放大镜的像素来源)
    const base = document.createElement("canvas");
    base.width = Math.round(w);
    base.height = Math.round(h);
    const ctx = base.getContext("2d")!;
    if (img) {
      ctx.drawImage(img, 0, 0, base.width, base.height);
    } else if (textNode) {
      ctx.fillStyle = "#fff";
      ctx.fillRect(0, 0, base.width, base.height);
      ctx.fillStyle = "#202124";
      ctx.font = "20px 'Microsoft YaHei UI', sans-serif";
      ctx.textBaseline = "top";
      const lines = textNode.innerText.split("\n");
      const maxWidth = Math.max(1, base.width - 40);
      let y = 18;
      for (const paragraph of lines) {
        let line = "";
        for (const character of paragraph) {
          const candidate = line + character;
          if (line && ctx.measureText(candidate).width > maxWidth) {
            ctx.fillText(line, 20, y);
            y += 28;
            line = character;
          } else {
            line = candidate;
          }
        }
        ctx.fillText(line, 20, y);
        y += 28;
      }
    }
    let ed!: AnnotationEditor;
    const emitHistory = () => {
      setAnnotationCanUndo(ed.canUndo());
      void getCurrentWindow().emitTo("pin-tools-" + pinId, "pin:annotation-history", {
        canUndo: ed.canUndo(),
        canRedo: ed.canRedo(),
      }).catch(() => {});
    };
    ed = new AnnotationEditor(host, base, w, h, 1, emitHistory, selection => {
      if (selection) setTool("select");
      void getCurrentWindow().emitTo("pin-tools-" + pinId, "pin:annotation-selection", selection).catch(() => {});
    });
    ed.setConfig({ ...annConfig });
    ed.setTool("select");
    setEditor(ed);
    setTool("select");
    const emitState = () => {
      setAnnotationCanUndo(ed.canUndo());
      void getCurrentWindow().emitTo("pin-tools-" + pinId, "pin:annotation-state", {
        tool: "select",
        config: annConfig,
        canUndo: ed.canUndo(),
        canRedo: ed.canRedo(),
      }).catch(() => {});
    };
    emitState();
    // 载入历史标注:优先对象 JSON(可继续编辑),退化到 PNG 背景层
    void invoke<[string | null, string | null]>("pin_annotation_get", { pinId })
      .then(([png, json]) => {
        if (json) {
          ed.restore(json);
        } else if (png) {
          return ed.loadAnnotationImage(png);
        }
      })
      .then(emitState)
      .catch((e) => console.warn("[贴图编辑] 加载历史标注失败", e));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editing]);

  // 样式随属性面板变化
  useEffect(() => {
    editor?.setConfig(annConfig);
  }, [annConfig, editor]);

  useEffect(() => {
    editor?.setTool(tool);
  }, [editor, tool]);

  useEffect(() => {
    if (!pinId) return;
    const unlistenTool = listen<Tool>("pin:annotation-tool", ({ payload }) => setTool(payload));
    const unlistenSelection = getCurrentWindow().listen<Partial<AnnotationConfig>>("pin:selection-config", ({ payload }) => {
      editor?.updateSelection(payload);
    });
    const unlistenConfig = listen<Partial<AnnotationConfig>>("pin:annotation-config", ({ payload }) => {
      setAnnConfig((current) => ({ ...current, ...payload }));
    });
    return () => {
      void unlistenTool.then((unlisten) => unlisten());
      void unlistenSelection.then((unlisten) => unlisten());
      void unlistenConfig.then((unlisten) => unlisten());
    };
  }, [pinId, editor]);

  const exitEdit = async (save: boolean) => {
    if (save && editor) {
      const dataUrl = editor.hasShapes() ? editor.toDataURL(1) : null;
      const json = editor.hasShapes() ? editor.serialize() : null;
      try {
        await invoke("pin_annotation_save", { pinId, annotationPng: dataUrl, annotationJson: json });
        setRev((n) => n + 1);
      } catch (e) {
        console.error("[贴图编辑] 保存失败", e);
      }
    }
    editor?.destroy();
    setEditor(null);
    setAnnotationCanUndo(false);
    setEditing(false);
    void invoke("pin_edit_state", { pinId, editing: false }).catch(() => {});
  };

  const openAdjustmentPanel = async () => {
    if (!pinId || !(await setToolsVisibility(true))) return;
    try {
      let resolveAck!: () => void;
      const actionAck = new Promise<void>((resolve) => { resolveAck = resolve; });
      let acknowledged = false;
      const unlisten = await listen<string>("pin:tools-action-ack", ({ payload }) => {
        if (payload !== "adjust") return;
        acknowledged = true;
        resolveAck();
      });
      try {
        for (let attempt = 0; attempt < 10 && !acknowledged; attempt += 1) {
          await getCurrentWindow().emitTo("pin-tools-" + pinId, "pin:tools-action", "adjust");
          if (acknowledged) break;
          await Promise.race([
            actionAck,
            new Promise<void>((resolve) => window.setTimeout(resolve, 100)),
          ]);
        }
      } finally {
        unlisten();
      }
      if (!acknowledged) console.error("[贴图工具条] 调整面板未响应");
    } catch (error) {
      console.error("[贴图工具条] 打开调整面板失败", error);
    }
  };

  const replaceFromFile = async () => {
    if (!pinId) return;
    try {
      const paths = await invoke<string[]>("pick_images");
      if (paths[0]) await invoke("pin_replace_from_file", { pinId, path: paths[0] });
    } catch (error) {
      console.error("[贴图] 替换图片失败", error);
    }
  };

  const runPinMenuAction = (key: string) => {
    if (!pinId) return;
    switch (key) {
      case "opacity:adjust":
        if (!editing && !region && !mini) setOpacityOpen(true);
        break;
      case "opacity:reset":
        changeOpacity(100);
        break;
      case "topmost": {
        const win = getCurrentWindow();
        void win.isAlwaysOnTop().then((on) => win.setAlwaysOnTop(!on)).catch((e) => setProblem(String(e)));
        break;
      }
      case "crop":
      case "mini":
        if (!editing && src) {
          void setToolsVisibility(false);
          setRegion(key);
        }
        break;
      case "rotate-left":
      case "rotate-right":
      case "mirror-x":
      case "mirror-y":
        if (!editing && src) void invoke("pin_transform", { pinId, action: key }).catch((e) => setProblem(String(e)));
        break;
      case "copy":
        void invoke("pin_copy", { pinId }).catch(() => {});
        break;
      case "save":
        void invoke("pin_save", { pinId }).catch(() => {});
        break;
      case "tools":
        void setToolsVisibility(!toolsVisible);
        break;
      case "shadow": {
        const enabled = !shadowEnabled;
        void invoke("pin_set_shadow", { pinId, shadow: enabled })
          .then(() => setShadowEnabled(enabled))
          .catch((error) => console.error("[贴图] 窗口阴影更新失败", error));
        break;
      }
      case "scale:up":
        void invoke("pin_set_scale", { pinId, scale: 1.1 }).catch(() => {});
        break;
      case "scale:down":
        void invoke("pin_set_scale", { pinId, scale: 0.9 }).catch(() => {});
        break;
      case "image:adjust":
        void openAdjustmentPanel();
        break;
      case "image:grayscale":
        void invoke("pin_apply_adjustments", {
          pinId, grayscale: true, brightness: 0, contrast: 0, saturation: 0,
        }).catch((error) => console.error("[贴图] 灰度处理失败", error));
        break;
      case "paste":
        void invoke("pin_replace_from_clipboard", { pinId }).catch((error) => {
          console.error("[贴图] 粘贴剪贴板图片失败", error);
        });
        break;
      case "replace":
        void replaceFromFile();
        break;
      case "folder":
        void invoke("pin_open_folder", { pinId }).catch((error) => {
          console.error("[贴图] 打开所在位置失败", error);
        });
        break;
      case "close":
        closePin();
        break;
      case "undo":
        editor?.undo();
        break;
      default: {
        const percent = /^(?:size|scale):(\d+)$/.exec(key);
        if (percent) {
          void invoke("pin_set_scale_abs", { pinId, percent: Number(percent[1]) }).catch(() => {});
        }
      }
    }
  };

  // 贴图工具条窗口持有焦点时，把需要编辑器数据的完成/取消动作转发到这里执行。
  useEffect(() => {
    if (!pinId) return;
    const un = getCurrentWindow().listen<PinCommand>("pin:command", ({ payload }) => {
      if (payload === "delete") {
        editor?.deleteSelected();
        return;
      }
      if (payload === "undo") {
        editor?.undo();
        return;
      }
      if (payload === "redo") {
        editor?.redo();
        return;
      }
      void exitEdit(payload === "commit");
    });
    return () => { void un.then((f) => f()); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pinId, editor]);

  if (!pinId) return null;

  return (
    <PinContextMenu
      pinId={pinId}
      toolsVisible={toolsVisible}
      shadowEnabled={shadowEnabled}
      opacity={opacity}
      editing={editing}
      canUndo={annotationCanUndo}
      currentSize={pinSize}
      originalSize={originalSize}
      onAction={runPinMenuAction}
    >
      <div
        style={{
          width: "100vw", height: "100vh", overflow: "hidden",
          position: "relative", background: "transparent",
          cursor: editing ? "default" : "move",
        }}
        onPointerDown={e => {
          if (opacityOpen) setOpacityOpen(false);
          if (editing || region || !e.isPrimary || e.button !== 0) return;
          if (e.ctrlKey && !mini) {
            e.preventDefault();
            void invoke("pin_selection", { clear: false });
            return;
          }
          e.currentTarget.setPointerCapture(e.pointerId);
          moving.current = { pointerId: e.pointerId, x: e.screenX, y: e.screenY, group: selected && !mini };
        }}
        onPointerMove={movePin}
        onLostPointerCapture={e => {
          if (moving.current?.pointerId === e.pointerId) moving.current = null;
        }}
        onDragOver={e => {
          e.preventDefault();
          e.dataTransfer.dropEffect = editing || region || mini ? "none" : "copy";
        }}
        onDrop={e => {
          e.preventDefault();
          if (editing || region || mini || dropping) return;
          setDropping(true);
          void pinDropData(e.dataTransfer)
            .then(data => invoke("pin_replace_image_data", { pinId, data }))
            .catch(error => setProblem(String(error)))
            .finally(() => setDropping(false));
        }}
        onContextMenu={(e) => {
          if (region || mini) {
            e.preventDefault();
            if (mini) void restoreMini().catch((error) => setProblem(String(error)));
            else setRegion(null);
          }
        }}
        onDoubleClick={e => {
          if (e.ctrlKey || selected) return;
          if (mini) void restoreMini().catch((e) => setProblem(String(e)));
          else if (!editing && !region) closePin();
        }}
      >
      {src && (
        <img
          ref={imgRef}
          src={`${src}${rev > 0 ? `?r=${rev}` : ""}`}
          draggable={false}
          crossOrigin="anonymous"
          onLoad={(event) => setOriginalSize({
            width: event.currentTarget.naturalWidth,
            height: event.currentTarget.naturalHeight,
          })}
          style={{
            width: "100%", height: "100%", objectFit: "fill",
            display: "block", userSelect: "none", opacity: opacity / 100,
            pointerEvents: "none",
            ...(mini ? { width: mini.width, height: mini.height, transform: `translate(${-mini.x}px,${-mini.y}px)` } : {}),
          }}
        />
      )}
      {text !== null && (
        <pre
          ref={textRef}
          style={{
            position: "absolute", inset: 0, boxSizing: "border-box", margin: 0, padding: 18,
            overflow: "hidden", background: "#fff", color: "#202124", opacity: opacity / 100,
            font: "20px/1.4 'Microsoft YaHei UI', 'Segoe UI', sans-serif",
            whiteSpace: "pre-wrap", overflowWrap: "anywhere", userSelect: "none",
            pointerEvents: "none",
          }}
        >{text}</pre>
      )}

      {selected && !editing && !region && !mini && (
        <div style={{ position: "absolute", inset: 0, pointerEvents: "none", border: "2px solid #4685ff" }}>
          <span style={{ background: "#2866d7", color: "white", padding: "2px 6px", fontSize: 12 }}>
            已选 {selection.length} 张
          </span>
        </div>
      )}
      {opacityOpen ? (
        <div
          className="pin-opacity-panel"
          role="group" aria-label="调节透明度"
          onPointerDown={e => e.stopPropagation()}
          onDoubleClick={e => e.stopPropagation()}
          onContextMenu={e => e.preventDefault()}
          onBlur={e => {
            if (!e.currentTarget.contains(e.relatedTarget)) setOpacityOpen(false);
          }}
        >
          <input
            autoFocus type="range" aria-label="贴图透明度" aria-valuetext={opacity + "%"}
            min={PIN_OPACITY_MIN} max={100} step={PIN_OPACITY_STEP} value={opacity}
            onChange={e => changeOpacity(e.currentTarget.valueAsNumber)}
          />
          <output>{opacity}%</output>
          <button type="button" title="恢复默认 (100%)" aria-label="恢复默认透明度" onClick={() => changeOpacity(100)}>
            <Icon name="refresh" size={15} />
          </button>
          <button type="button" title="关闭 (Esc)" aria-label="关闭透明度调节" onClick={() => setOpacityOpen(false)}>
            <Icon name="x" size={15} />
          </button>
        </div>
      ) : showHint && !editing && !region && !mini && (
        <output className="pin-opacity-hint" aria-label="贴图透明度">{opacity}%</output>
      )}
      {dropping && <div style={{ position: "absolute", inset: 0, background: "#17191e99", color: "white", display: "grid", placeItems: "center" }}>加载图片中…</div>}
      {region && <PinRegion mode={region} cancel={() => setRegion(null)} apply={applyRegion} />}
      {problem && <div role="alert" style={{ position: "absolute", inset: "auto 0 0", background: "#191d23eb", color: "#fff", padding: 6 }}>{problem}</div>}
      {/* 编辑:Konva 标注层覆盖整图 */}
      {editing && (
        <div
          ref={hostRef}
          style={{ position: "absolute", inset: 0, cursor: tool === "select" ? "default" : "crosshair" }}
        />
      )}

      </div>
    </PinContextMenu>
  );
}
