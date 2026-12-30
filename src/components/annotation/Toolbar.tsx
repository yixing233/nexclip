// 截图、贴图和全局批注共用的标注工具条与独立设置条。
// 再次点击当前工具回到选择态，支持撤销和重做。
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { EditorPopover as Popover, EditorTooltip as Tooltip } from "./EditorPopup";
import { Icon, type IconName } from "../../icons";
import { Palette, isColor, TextStyle } from "./Palette";
import { AnnotationEditor, DEFAULT_CONFIG, ERASER_SCALE, type AnnotationConfig, type AnnotationSelection, type Tool } from "./editor";
import { FONT_OPTIONS } from "./fonts";
import { SCREENSHOT_LAYOUT } from "../../utils/screenshotLayout";
import ToolDropdown from "./ToolDropdown";

/// flashot TOOLS 顺序与图标(图标为语义名,四库 MAP 提供)
const TOOLS: { id: Tool; icon: IconName | null; label: string; captureOnly?: boolean }[] = [
  { id: "draw", icon: "draw", label: "画笔" },
  { id: "line", icon: "line", label: "直线" },
  { id: "arrow", icon: "arrowUpRight", label: "箭头" },
  { id: "rect", icon: "square", label: "矩形" },
  { id: "ellipse", icon: "circle", label: "椭圆" },
  { id: "text", icon: "type", label: "文字" },
  { id: "blur", icon: "blur", label: "模糊", captureOnly: true },
  { id: "highlight", icon: "highlight", label: "高亮" },
  { id: "spotlight", icon: "spotlight", label: "聚光灯", captureOnly: true },
  { id: "marker", icon: null, label: "标号" }, // 数字徽章图标
  { id: "magnifier", icon: "search" as IconName, label: "放大镜", captureOnly: true },
];

const SELECT_TOOL = { id: "select", icon: "select", label: "选择" } as const;
const ERASER_TOOL = { id: "eraser", icon: "eraser", label: "橡皮" } as const;
const TOOL_GROUPS = [[SELECT_TOOL, ...TOOLS.slice(0, 5)], TOOLS.slice(5), [ERASER_TOOL]];
const DRAWING_GROUPS = [[
  SELECT_TOOL, ...TOOLS.filter(tool => !tool.captureOnly), ERASER_TOOL,
  { id: "laser", icon: "laser", label: "激光笔" } as const,
]];

const penKey = (tool: Tool) => `annotation.pen.${tool}`;

export function rememberedPen(tool: Tool) {
  const pen = { color: DEFAULT_CONFIG.color, strokeWidth: DEFAULT_CONFIG.strokeWidth };
  try {
    const saved = JSON.parse(localStorage.getItem(penKey(tool)) ?? "null");
    if (isColor(saved?.color)) pen.color = saved.color;
    if (Number.isInteger(saved?.strokeWidth) && saved.strokeWidth >= 1 && saved.strokeWidth <= 20) {
      pen.strokeWidth = saved.strokeWidth;
    }
  } catch { /* 存储不可用或记录损坏时仍可使用默认画笔。 */ }
  return pen;
}

interface Props {
  drawingOnly?: boolean;
  dragHandle?: React.ReactNode;
  editor: AnnotationEditor | null;
  selection?: AnnotationSelection | null;
  onSelectionConfigChange?: (patch: Partial<AnnotationConfig>) => void;
  tool: Tool;
  maxWidth?: number;
  overflowMode?: "wrap" | "scroll";
  settingsAbove?: boolean;
  tooltipPlacement?: "top" | "right" | "bottom" | "left";
  canUndo?: boolean;
  canRedo?: boolean;
  onUndo?: () => void;
  onRedo?: () => void;
  onCommit?: () => void;
  onCancel?: () => void;
  onToolChange: (t: Tool) => void;
  config: AnnotationConfig;
  onConfigChange: (patch: Partial<AnnotationConfig>) => void;
}

export default function AnnotationToolbar({
  editor, tool, maxWidth = SCREENSHOT_LAYOUT.annotationMaxWidth, overflowMode, settingsAbove = false,
  tooltipPlacement = "top", canUndo, canRedo, onUndo, onRedo, onCommit, onCancel,
  onToolChange, config, onConfigChange, drawingOnly, dragHandle, selection, onSelectionConfigChange,
}: Props) {
  const safeMaxWidth = Math.max(0, maxWidth);
  const layoutMode = overflowMode
    ?? (safeMaxWidth < SCREENSHOT_LAYOUT.annotationScrollBreakpoint ? "scroll" : "wrap");
  const pinClose = layoutMode === "scroll" && !drawingOnly && !onCommit && !!onCancel;

  useEffect(() => {
    editor?.setTool(tool);
  }, [editor, tool]);

  // flashot handleToolClick:再点当前工具回 select
  const handleToolClick = (t: Tool) => {
    if (t === "select" || t === tool) {
      onToolChange("select");
      return;
    }
    onToolChange(t);
    const pen = rememberedPen(t);
    if (pen.color !== config.color || pen.strokeWidth !== config.strokeWidth) onConfigChange(pen);
  };

  const updateConfig = (patch: Partial<AnnotationConfig>) => {
    onConfigChange(patch);
    if (patch.color === undefined && patch.strokeWidth === undefined) return;
    try {
      localStorage.setItem(penKey(tool), JSON.stringify({
        color: patch.color ?? config.color,
        strokeWidth: patch.strokeWidth ?? config.strokeWidth,
      }));
    } catch { /* 忽略存储失败，保留本次修改。 */ }
  };

  const selected = tool === "select" ? selection : null;
  const panelTool = selected?.tool ?? tool;
  const editSelection = onSelectionConfigChange ?? ((patch: Partial<AnnotationConfig>) => editor?.updateSelection(patch));
  const undoEnabled = canUndo ?? !!editor?.canUndo();
  const redoEnabled = canRedo ?? !!editor?.canRedo();

  return (
    <div
      data-screenshot-part="annotation-toolbar"
      data-layout-mode={layoutMode}
      style={{
        position: "relative", width: layoutMode === "scroll" ? safeMaxWidth : "max-content",
        maxWidth: safeMaxWidth, minWidth: 0, boxSizing: "border-box",
      }}
      onMouseDown={(e) => e.stopPropagation()} // 工具条点击不冒泡到选区逻辑
    >
      <div
        data-screenshot-part="annotation-toolbar-row"
        style={{
          ...surfaceStyle,
          ...barStyle,
          maxWidth: "100%",
          scrollPaddingRight: pinClose ? 46 : undefined,
          boxSizing: "border-box",
          ...(layoutMode === "scroll"
            ? { width: "100%", flexWrap: "nowrap", overflowX: "auto", overflowY: "hidden" }
            : {}),
        }}
        onContextMenu={(e) => e.preventDefault()}
      >
        {dragHandle}
        {(drawingOnly ? DRAWING_GROUPS : TOOL_GROUPS).map((group, index) => (
          <div key={group[0].id} style={toolGroupWrapperStyle}>
            {index > 0 && <Divider />}
            <div style={toolGroupStyle}>
              {group.map((t) => (
                <ToolButton
                  key={t.id}
                  icon={t.icon}
                  markerNumber={t.id === "marker" ? 1 : undefined}
                  label={t.label}
                  hint={drawingOnly && t.id === "ellipse" ? "椭圆（按住 Shift 画正圆）"
                    : drawingOnly && t.id === "text" ? "文字（拖出文本框，双击重新编辑）" : undefined}
                  active={tool === t.id}
                  onClick={() => handleToolClick(t.id)}
                  tooltipPlacement={tooltipPlacement}
                />
              ))}
            </div>
          </div>
        ))}
        <div style={toolGroupWrapperStyle}>
          <Divider />
          <div style={toolGroupStyle}>
            <IconBtn name="undo" title="撤销 (Ctrl+Z)" disabled={!undoEnabled} tooltipPlacement={tooltipPlacement} onClick={() => onUndo ? onUndo() : editor?.undo()} />
            <IconBtn name="redo" title="重做 (Ctrl+Shift+Z)" disabled={!redoEnabled} tooltipPlacement={tooltipPlacement} onClick={() => onRedo ? onRedo() : editor?.redo()} />
            {drawingOnly && (
              <IconBtn name="trash" title="清空批注" disabled={!editor?.hasShapes()} tooltipPlacement={tooltipPlacement} onClick={() => editor?.clearShapes()} />
            )}
          </div>
        </div>
        {(onCommit || onCancel) && (
          <div style={{
            ...toolGroupWrapperStyle, marginLeft: "auto",
            ...(pinClose ? { position: "sticky", right: 0, background: "#232529", zIndex: 1 } as const : {}),
          }}>
            <Divider />
            <div style={actionGroupStyle}>
              {onCommit && (
                <IconBtn
                  name="check" title="完成 (Ctrl+Enter)" variant="confirm"
                  tooltipPlacement={tooltipPlacement} onClick={onCommit}
                />
              )}
              {onCancel && (
                <IconBtn
                  name="x" title={drawingOnly ? "退出批注 (Esc)" : "取消 (Esc)"} variant="cancel"
                  tooltipPlacement={tooltipPlacement} onClick={onCancel}
                />
              )}
            </div>
          </div>
        )}
      </div>
      {panelTool !== "select" && (
        <PropertyPanel
          key={panelTool}
          maxWidth={safeMaxWidth}
          above={settingsAbove}
          centered={drawingOnly}
          tool={panelTool}
          config={selected?.config ?? config}
          onChange={selected ? editSelection : updateConfig}
        />
      )}
    </div>
  );
}

// ---- 属性面板(flashot PropertyPanel 对齐) ----

function PropertyPanel({
  maxWidth, above, centered, tool, config, onChange,
}: {
  maxWidth: number;
  above: boolean;
  centered?: boolean;
  tool: Tool;
  config: AnnotationConfig;
  onChange: (patch: Partial<AnnotationConfig>) => void;
}) {
  return (
    <div
      data-screenshot-part="annotation-property-panel"
      style={{
        ...surfaceStyle, ...panelStyle,
        ...(centered ? { left: "50%", transform: "translateX(-50%)" } : {}),
        gap: tool === "line" || tool === "text" ? 5 : 8,
        maxWidth,
        [above ? "bottom" : "top"]: "calc(100% + 6px)",
      }}
      onContextMenu={(e) => e.preventDefault()}
    >
      {/* 色板:flashot 10 色(橡皮/模糊无颜色语义) */}
      {tool !== "eraser" && tool !== "blur" && (
        <>
          <Palette color={config.color} change={(color) => onChange({ color })}
            compact={tool === "rect" || tool === "arrow" || tool === "text" || maxWidth < 435} />
          <DividerV />
        </>
      )}
      {/* 整笔擦除只看笔迹命中，不使用像素擦除的范围。 */}
      {tool !== "blur" && (tool !== "eraser" || config.eraserMode === "pixel") && (
        <StrokeWidth
          label={tool === "eraser" ? "擦除范围" : "粗细"}
          scale={tool === "eraser" ? ERASER_SCALE : 1}
          value={config.strokeWidth}
          onChange={(strokeWidth) => onChange({ strokeWidth })}
        />
      )}

      {["draw", "arrow", "rect", "ellipse"].includes(tool) && (
        <ToolDropdown label="线型" line value={config.shapeLines?.[tool] ?? "solid"}
          options={[{ v: "solid", label: "实线" }, { v: "dotted", label: "点线" }, { v: "dashed", label: "虚线" }]}
          onChange={(v) => onChange({ shapeLines: { ...config.shapeLines, [tool]: v } })} />
      )}
      {tool === "line" && (
        <>
          <DividerV />
          <ToolDropdown
            label="线形"
            value={config.lineShape}
            options={[{ v: "straight", label: "直线" }, { v: "wavy", label: "波形" }]}
            onChange={(v) => onChange({ lineShape: v as AnnotationConfig["lineShape"] })}
          />
          <ToolDropdown
            label="线型" line
            value={config.lineStyle}
            options={[{ v: "solid", label: "实线" }, { v: "dotted", label: "点线" }, { v: "dashed", label: "虚线" }]}
            onChange={(v) => onChange({ lineStyle: v as AnnotationConfig["lineStyle"] })}
          />
        </>
      )}
      {tool === "arrow" && (
        <>
          <DividerV />
          <ToolDropdown
            label="箭头"
            options={[{ v: "v-shape", label: "细箭头" }, { v: "filled-triangle", label: "实心箭头" }]}
            value={config.arrowStyle}
            onChange={(v) => onChange({ arrowStyle: v as AnnotationConfig["arrowStyle"] })}
          />
          <ToolDropdown label="方向" plain value={config.arrowDirection}
            options={[{ v: "forward", label: "正向" }, { v: "reverse", label: "反向" }, { v: "both", label: "双向" }]}
            onChange={(v) => onChange({ arrowDirection: v as AnnotationConfig["arrowDirection"] })} />
        </>
      )}
      {(tool === "rect" || tool === "ellipse") && (
        <>
          <DividerV />
          <ToolDropdown
            label="填充"
            options={[{ v: "hollow", label: "空心" }, { v: "solid", label: "实心" }]}
            value={config.fill}
            onChange={(v) => onChange({ fill: v as AnnotationConfig["fill"] })}
          />
        </>
      )}
      {tool === "rect" && (
        <div style={groupStyle}>
          <span style={labelStyle}>圆角</span>
          <input
            type="range" aria-label="圆角" min={0} max={36} step={1} value={config.rectRadius}
            onChange={(e) => onChange({ rectRadius: e.currentTarget.valueAsNumber })}
            style={{ width: 80, margin: 0, accentColor: "#7db5ff", cursor: "pointer" }}
          />
          <output style={{ ...valueStyle, width: 16 }}>{config.rectRadius}</output>
        </div>
      )}
      {tool === "text" && (
        <>
          <DividerV />
          <TextStyle config={config} change={onChange} />
          <ToolDropdown font label="字体" options={FONT_OPTIONS} value={config.fontFamily}
            onChange={(fontFamily) => onChange({ fontFamily })} />
          <div style={groupStyle}>
            <span style={labelStyle}>字号</span>
            <input
              type="range" aria-label="字号" min={1} max={72} value={config.fontSize}
              onChange={(e) => onChange({ fontSize: Number(e.target.value) })}
              style={{ width: 66, accentColor: "#7db5ff", cursor: "pointer" }}
            />
            <span style={valueStyle}>{config.fontSize}</span>
          </div>
        </>
      )}
      {tool === "blur" && (
        <>
          <DividerV />
          <ToolDropdown
            label="模糊形状" value={config.blurShape}
            options={[{ v: "rect", label: "矩形" }, { v: "circle", label: "椭圆" }]}
            onChange={(v) => onChange({ blurShape: v as AnnotationConfig["blurShape"] })} />
          <ToolDropdown
            label="模糊模式"
            options={[{ v: "mosaic", label: "马赛克" }, { v: "gaussian", label: "高斯" }]}
            value={config.blurMode}
            onChange={(v) => onChange({ blurMode: v as AnnotationConfig["blurMode"] })}
          />
          <div style={groupStyle}>
            <span style={labelStyle}>强度</span>
            <input
              type="range" aria-label="强度" min={4} max={30} value={config.blurIntensity}
              onChange={(e) => onChange({ blurIntensity: Number(e.target.value) })}
              style={{ width: 80, accentColor: "#7db5ff", cursor: "pointer" }}
            />
            <span style={valueStyle}>{config.blurIntensity}</span>
          </div>
        </>
      )}
      {tool === "highlight" && (
        <>
          <DividerV />
          <ToolDropdown
            label="高亮方式"
            options={[{ v: "freehand", label: "手绘" }, { v: "straight", label: "直线" }]}
            value={config.highlightMode}
            onChange={(v) => onChange({ highlightMode: v as AnnotationConfig["highlightMode"] })}
          />
        </>
      )}
      {tool === "spotlight" && (
        <>
          <DividerV />
          <ToolDropdown
            label="形状"
            options={[{ v: "rect", label: "矩形" }, { v: "circle", label: "圆形" }]}
            value={config.spotlightShape}
            onChange={(v) => onChange({ spotlightShape: v as AnnotationConfig["spotlightShape"] })}
          />
        </>
      )}
      {tool === "eraser" && (
        <>
          {config.eraserMode === "pixel" && <DividerV />}
          <ToolDropdown
            label="擦除模式"
            options={[{ v: "pixel", label: "像素擦除" }, { v: "stroke", label: "整笔擦除" }]}
            value={config.eraserMode}
            onChange={(v) => onChange({ eraserMode: v as AnnotationConfig["eraserMode"] })}
          />
        </>
      )}
    </div>
  );
}

function stopControlKey(e: React.KeyboardEvent) {
  if (e.key === "Enter" || e.key === " ") e.stopPropagation();
}

function StrokeWidth({ label, value, scale, onChange }: {
  label: string;
  value: number;
  scale: number;
  onChange: (width: number) => void;
}) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const current = useRef({ value, onChange });
  useLayoutEffect(() => { current.current = { value, onChange }; }, [value, onChange]);

  // React 的 wheel 监听默认是被动的。只在圆点上拦截滚轮，避免窄屏工具栏跟着滚动。
  useEffect(() => {
    const node = button.current!;
    const wheel = (event: WheelEvent) => {
      if (!event.deltaY) return;
      event.preventDefault();
      event.stopPropagation();
      const state = current.current;
      const next = Math.max(1, Math.min(20, state.value - Math.sign(event.deltaY)));
      if (next === state.value) return;
      state.value = next;
      state.onChange(next);
    };
    node.addEventListener("wheel", wheel, { passive: false });
    return () => node.removeEventListener("wheel", wheel);
  }, []);

  useEffect(() => {
    if (!open) return;
    const close = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      button.current?.focus({ preventScroll: true });
    };
    window.addEventListener("keydown", close, true);
    return () => window.removeEventListener("keydown", close, true);
  }, [open]);

  return (
    <Popover
      trigger="click" placement="bottom" color="#292c31"
      hint={`${label} ${value * scale} px，滚轮调节，点击展开`}
      open={open} onOpenChange={setOpen} destroyOnHidden
      styles={{ body: { padding: "9px 12px", borderRadius: 10 } }}
      content={
        <div className="annotation-width-card" onKeyDown={stopControlKey}>
          <span>{label}</span>
          <input
            type="range" aria-label={label} min={scale} max={20 * scale} step={scale} value={value * scale}
            onChange={(e) => onChange(e.target.valueAsNumber / scale)}
          />
          <output>{value * scale} px</output>
        </div>
      }
    >
      <button
        ref={button} type="button" className="annotation-toolbar-button annotation-width-dot"
        aria-label={label} aria-expanded={open} onKeyDown={stopControlKey}
        aria-description={`${value * scale} px，滚轮调节，点击展开`}
      >
        <span aria-hidden="true" style={{ transform: `scale(${value / 20})` }} />
      </button>
    </Popover>
  );
}

// ---- 按钮 ----

function ToolButton({
  icon, markerNumber, label, hint, active, onClick, tooltipPlacement,
}: {
  icon: IconName | null;
  markerNumber?: number;
  label: string;
  hint?: string;
  active: boolean;
  onClick: () => void;
  tooltipPlacement: "top" | "right" | "bottom" | "left";
}) {
  return (
    <Tooltip
      title={hint ?? label}
      placement={tooltipPlacement}
      mouseEnterDelay={0.15}
      mouseLeaveDelay={0}
      styles={{ root: { pointerEvents: "none" }, body: { pointerEvents: "none" } }}
    >
      <button
        type="button"
        aria-label={label}
        aria-pressed={active}
        className="annotation-toolbar-button"
        onClick={onClick}
        style={{
          width: 30, height: 30, borderRadius: 8, border: "none", cursor: "pointer",
          background: active ? "#3978e8" : "transparent",
          color: active ? "#fff" : "#cbd5e1",
          display: "flex", alignItems: "center", justifyContent: "center",
          padding: 0, flexShrink: 0, transition: "background-color 120ms ease, color 120ms ease",
        }}
        onMouseEnter={(e) => { if (!active) e.currentTarget.style.background = "rgba(255,255,255,0.08)"; }}
        onMouseLeave={(e) => { if (!active) e.currentTarget.style.background = "transparent"; }}
      >
        {markerNumber !== undefined ? (
          // flashot MarkerIcon:编号圆徽章
          <span style={{
            width: 16, height: 16, borderRadius: "50%", background: "#ef4444",
            color: "#fff", fontSize: 10, fontWeight: 700, lineHeight: "16px",
            display: "inline-block", textAlign: "center",
          }}>
            {markerNumber}
          </span>
        ) : icon ? (
          <Icon name={icon} size={16} />
        ) : null}
      </button>
    </Tooltip>
  );
}

function IconBtn({ name, title, onClick, disabled, variant = "default", tooltipPlacement }: {
  name: IconName;
  title: string;
  onClick: () => void;
  disabled?: boolean;
  variant?: "default" | "confirm" | "cancel";
  tooltipPlacement: "top" | "right" | "bottom" | "left";
}) {
  const variantStyle = iconButtonVariants[variant];

  return (
    <Tooltip
      title={title}
      placement={tooltipPlacement}
      mouseEnterDelay={0.15}
      mouseLeaveDelay={0}
      styles={{ root: { pointerEvents: "none" }, body: { pointerEvents: "none" } }}
    >
      <button
        type="button"
        aria-label={title}
        className="annotation-toolbar-button"
        onClick={onClick}
        disabled={disabled}
        style={{
        width: 30, height: 30, borderRadius: 8, border: "none",
          cursor: disabled ? "default" : "pointer",
          background: variantStyle.background,
          color: disabled ? "rgba(255,255,255,0.35)" : variantStyle.color,
          display: "flex", alignItems: "center", justifyContent: "center",
          padding: 0, flexShrink: 0, transition: "background-color 120ms ease, color 120ms ease",
        }}
        onMouseEnter={(e) => {
          if (!disabled) e.currentTarget.style.background = variantStyle.hoverBackground;
        }}
        onMouseLeave={(e) => {
          if (!disabled) e.currentTarget.style.background = variantStyle.background;
        }}
      >
        <Icon name={name} size={16} />
      </button>
    </Tooltip>
  );
}

const surfaceStyle: React.CSSProperties = {
  background: "rgba(35,37,41,0.98)", borderRadius: 11, boxSizing: "border-box",
  border: "1px solid rgba(255,255,255,0.12)", boxShadow: "0 2px 6px rgba(0,0,0,0.2)",
};
const barStyle: React.CSSProperties = {
  display: "flex", alignItems: "center", gap: 2, padding: "4px 5px",
  userSelect: "none",
  flexWrap: "wrap", maxWidth: SCREENSHOT_LAYOUT.annotationMaxWidth,
};
const panelStyle: React.CSSProperties = {
  position: "absolute", left: 0, width: "max-content",
  display: "flex", alignItems: "center", padding: "6px 8px",
  color: "#e5e7eb", fontSize: 12,
  overflowX: "auto", overflowY: "hidden",
};
const groupStyle: React.CSSProperties = { display: "flex", alignItems: "center", gap: 5, whiteSpace: "nowrap" };
const toolGroupWrapperStyle: React.CSSProperties = { display: "flex", alignItems: "center", gap: 2, flexShrink: 0 };
const toolGroupStyle: React.CSSProperties = { display: "flex", alignItems: "center", gap: 1 };
const actionGroupStyle: React.CSSProperties = { display: "flex", alignItems: "center", gap: 2 };
const iconButtonVariants = {
  default: { color: "#cbd5e1", background: "transparent", hoverBackground: "rgba(255,255,255,0.08)" },
  confirm: { color: "#fff", background: "#3978e8", hoverBackground: "#4a88f2" },
  cancel: { color: "#f28b8b", background: "transparent", hoverBackground: "rgba(242,139,139,0.12)" },
} as const;
const labelStyle: React.CSSProperties = { color: "#a8adb6", fontSize: 11 };
const valueStyle: React.CSSProperties = { width: 24, color: "#dce1e8", textAlign: "right", fontSize: 11, fontVariantNumeric: "tabular-nums" };
const DividerV = () => <div aria-hidden="true" style={{ width: 1, height: 18, background: "rgba(255,255,255,0.1)", flexShrink: 0 }} />;
const Divider = () => <div aria-hidden="true" style={{ width: 1, height: 16, background: "rgba(255,255,255,0.12)", margin: "0 2px", flexShrink: 0 }} />;

// 默认配置供外部初始化
export { DEFAULT_CONFIG as DEFAULT_ANNOTATION_CONFIG };
