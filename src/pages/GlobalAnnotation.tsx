import { useEffect, useLayoutEffect, useReducer, useRef, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { AnnotationEditor, DEFAULT_CONFIG, type AnnotationSelection, type Tool } from "../components/annotation/editor";
import AnnotationToolbar, { rememberedPen } from "../components/annotation/Toolbar";
import LaserPointer from "../components/annotation/LaserPointer";
import { Icon } from "../icons";

const exit = () => void getCurrentWindow().close();
const viewport = () => ({ width: window.innerWidth, height: window.innerHeight });
const margin = 12;

export default function GlobalAnnotation() {
  const surface = useRef<HTMLDivElement>(null);
  const [editor, setEditor] = useState<AnnotationEditor | null>(null);
  const [selection, setSelection] = useState<AnnotationSelection | null>(null);
  const [tool, setTool] = useState<Tool>("draw");
  const [config, setConfig] = useState(() => ({ ...DEFAULT_CONFIG, ...rememberedPen("draw") }));
  const [, historyChanged] = useReducer(n => n + 1, 0);
  const [screen, setScreen] = useState(viewport);

  useLayoutEffect(() => {
    // 此模式没有冻结底图，也不提供依赖截图像素的特效。
    const base = document.createElement("canvas");
    const ed = new AnnotationEditor(surface.current!, base, innerWidth, innerHeight, devicePixelRatio, historyChanged, next => {
      setSelection(next);
      if (next) setTool("select");
    });
    setEditor(ed);
    const resize = () => {
      ed.updateViewport(base, innerWidth, innerHeight, 0, 0);
      setScreen(viewport());
    };
    window.addEventListener("resize", resize);
    return () => {
      window.removeEventListener("resize", resize);
      ed.destroy();
    };
  }, []);

  useEffect(() => editor?.setConfig(config), [editor, config]);

  useEffect(() => {
    if (!editor) return;
    const keyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
      if (e.key === "Escape") exit();
      else if (e.ctrlKey && !e.altKey && e.code === "KeyZ") e.shiftKey ? editor.redo() : editor.undo();
      else if (e.ctrlKey && !e.altKey && e.code === "KeyY") editor.redo();
      else if (e.key === "Delete" || e.key === "Backspace") editor.deleteSelected();
      else return;
      e.preventDefault();
    };
    window.addEventListener("keydown", keyDown);
    const win = getCurrentWindow();
    void win.show().then(() => win.setFocus()).catch(console.error);
    return () => window.removeEventListener("keydown", keyDown);
  }, [editor]);

  const bar = useRef<HTMLDivElement>(null);
  const position = useRef({ x: innerWidth / 2, y: 24 });
  const drag = useRef<{ dx: number; dy: number } | null>(null);
  const [above, setAbove] = useState(false);
  const maxWidth = Math.min(520, screen.width - margin * 2);
  // 为不同工具的属性栏预留宽度，拖动中只更新合成位置。
  function place(x: number, y: number) {
    const edge = maxWidth / 2 + margin;
    x = Math.max(edge, Math.min(screen.width - edge, x));
    y = Math.max(margin, Math.min(screen.height - 40 - margin, y));
    position.current = { x, y };
    bar.current!.style.transform = `translate3d(${x}px, ${y}px, 0) translateX(-50%)`;
    setAbove(y > screen.height / 2);
  }
  useLayoutEffect(() => { place(position.current.x, position.current.y); }, [screen]);

  const dragHandle = (
    <div title="拖动工具栏" style={{ display: "grid", placeItems: "center", cursor: "grab",
      width: 20, height: 30, flexShrink: 0, touchAction: "none", color: "#a8adb6" }}
      onPointerDown={e => {
        if (e.button !== 0) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        drag.current = { dx: e.clientX - position.current.x, dy: e.clientY - position.current.y };
      }}
      onPointerMove={e => {
        if (drag.current) place(e.clientX - drag.current.dx, e.clientY - drag.current.dy);
      }}
      onLostPointerCapture={() => { drag.current = null; }}>
      <Icon name="gripVertical" size={16} />
    </div>
  );

  return (
    <div style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.004)" }}
      onContextMenu={e => e.preventDefault()}>
      <div ref={surface} style={{ position: "absolute", inset: 0, zIndex: 0, touchAction: "none" }}
        onPointerDown={e => {
          // 笔迹跨过工具栏时，Konva 仍能收到抬笔事件。
          // 文字框和橡皮由编辑器捕获指针，输入区保留原生选字操作。
          if (e.button === 0 && tool !== "select" && tool !== "text" && tool !== "eraser") (e.target as Element).setPointerCapture(e.pointerId);
        }} />
      {tool === "laser" && <LaserPointer color={config.color} strokeWidth={config.strokeWidth} />}
      <div ref={bar} role="toolbar" aria-label="全局批注" style={{ position: "absolute", left: 0, top: 0 }}>
        <AnnotationToolbar
          drawingOnly dragHandle={dragHandle} editor={editor} tool={tool} config={config} selection={selection}
          maxWidth={maxWidth} overflowMode={maxWidth < 514 ? "scroll" : "wrap"}
          settingsAbove={above} tooltipPlacement={above ? "bottom" : "top"}
          onToolChange={setTool} onConfigChange={patch => setConfig(prev => ({ ...prev, ...patch }))}
          onCancel={exit}
        />
      </div>
    </div>
  );
}
