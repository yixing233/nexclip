// 标注工具条:严格对齐 flashot src/annotation/Toolbar.tsx。
// 13 工具(无 select 按钮,再点当前工具回选择态)+ 撤销/重做;
// 属性面板(PropertyPanel)随工具/选中图形显示在工具条下方:
// 色板(flashot 10 色) + 笔宽(1-20) + 工具专属模式。
import { useEffect, useRef, useState } from "react";
import { Tooltip } from "antd";
import { Icon, type IconName } from "../../icons";
import { AnnotationEditor, PRESET_COLORS, DEFAULT_CONFIG, type AnnotationConfig, type Tool } from "./editor";
import { enumLocalFonts, staticFontList, SYSTEM_FONT_VALUE, type FontEntry } from "./fonts";
import { SCREENSHOT_LAYOUT } from "../../utils/screenshotLayout";

/// flashot TOOLS 顺序与图标(图标为语义名,四库 MAP 提供)
const TOOLS: { id: Tool; icon: IconName | null; label: string }[] = [
  { id: "draw", icon: "draw", label: "画笔" },
  { id: "line", icon: "line", label: "直线" },
  { id: "arrow", icon: "arrowUpRight", label: "箭头" },
  { id: "rect", icon: "square", label: "矩形" },
  { id: "ellipse", icon: "circle", label: "椭圆" },
  { id: "text", icon: "type", label: "文字" },
  { id: "blur", icon: "blur", label: "模糊" },
  { id: "highlight", icon: "highlight", label: "高亮" },
  { id: "spotlight", icon: "spotlight", label: "聚光灯" },
  { id: "marker", icon: null, label: "标号" }, // 数字徽章图标
  { id: "magnifier", icon: "search" as IconName, label: "放大镜" },
  { id: "eraser", icon: "eraser", label: "橡皮" },
  { id: "measure", icon: "measure", label: "测量" },
];

const TOOL_GROUPS = [TOOLS.slice(0, 5), TOOLS.slice(5, 11), TOOLS.slice(11)];

interface Props {
  editor: AnnotationEditor | null;
  tool: Tool;
  maxWidth?: number;
  overflowMode?: "wrap" | "scroll";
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
  editor, tool, maxWidth = SCREENSHOT_LAYOUT.annotationMaxWidth, overflowMode,
  tooltipPlacement = "top", canUndo, canRedo, onUndo, onRedo, onCommit, onCancel,
  onToolChange, config, onConfigChange,
}: Props) {
  const [, force] = useState(0);
  const repaint = () => force((n) => n + 1);
  const safeMaxWidth = Math.max(0, maxWidth);
  const layoutMode = overflowMode
    ?? (safeMaxWidth < SCREENSHOT_LAYOUT.annotationScrollBreakpoint ? "scroll" : "wrap");

  useEffect(() => {
    editor?.setTool(tool);
  }, [editor, tool]);

  // flashot handleToolClick:再点当前工具回 select
  const handleToolClick = (t: Tool) => {
    if (t === tool) {
      onToolChange("select");
      return;
    }
    onToolChange(t);
  };

  // flashot:橡皮也有属性(擦除模式);仅 select 无面板
  const showPanel = tool !== "select";
  const undoEnabled = canUndo ?? !!editor?.canUndo();
  const redoEnabled = canRedo ?? !!editor?.canRedo();

  return (
    <div
      data-screenshot-part="annotation-toolbar"
      data-layout-mode={layoutMode}
      style={{
        display: "flex", flexDirection: "column", alignItems: "stretch",
        width: layoutMode === "scroll" ? safeMaxWidth : undefined,
        maxWidth: safeMaxWidth, minWidth: 0, boxSizing: "border-box",
        overflow: "hidden", borderRadius: 12,
        background: "rgba(35,37,41,0.98)",
        border: "1px solid rgba(255,255,255,0.12)",
        boxShadow: "0 2px 5px rgba(0,0,0,0.18)",
      }}
      onMouseDown={(e) => e.stopPropagation()} // 工具条点击不冒泡到选区逻辑
    >
      {/* 主工具与次级设置共用一张表面，属性区由细分隔线收纳 */}
      <div
        data-screenshot-part="annotation-toolbar-row"
        style={{
          ...barStyle,
          maxWidth: "100%",
          boxSizing: "border-box",
          ...(layoutMode === "scroll"
            ? { width: "100%", flexWrap: "nowrap", overflowX: "auto", overflowY: "hidden" }
            : {}),
        }}
        onContextMenu={(e) => e.preventDefault()}
      >
        {TOOL_GROUPS.map((group, index) => (
          <div key={group[0].id} style={toolGroupWrapperStyle}>
            {index > 0 && <Divider />}
            <div style={toolGroupStyle}>
              {group.map((t) => (
                <ToolButton
                  key={t.id}
                  icon={t.icon}
                  markerNumber={t.id === "marker" ? 1 : undefined}
                  label={t.label}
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
          </div>
        </div>
        {(onCommit || onCancel) && (
          <div style={{ ...toolGroupWrapperStyle, marginLeft: "auto" }}>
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
                  name="x" title="取消 (Esc)" variant="cancel"
                  tooltipPlacement={tooltipPlacement} onClick={onCancel}
                />
              )}
            </div>
          </div>
        )}
      </div>
      {showPanel && (
        <PropertyPanel
          maxWidth={safeMaxWidth}
          overflowMode={layoutMode}
          tool={tool}
          config={config}
          onChange={(p) => { onConfigChange(p); repaint(); }}
        />
      )}
    </div>
  );
}

// ---- 属性面板(flashot PropertyPanel 对齐) ----

function PropertyPanel({
  maxWidth, overflowMode, tool, config, onChange,
}: {
  maxWidth: number;
  overflowMode: "wrap" | "scroll";
  tool: Tool;
  config: AnnotationConfig;
  onChange: (patch: Partial<AnnotationConfig>) => void;
}) {
  return (
    <div
      data-screenshot-part="annotation-property-panel"
      style={{
        ...panelStyle,
        maxWidth,
        minWidth: 0,
        boxSizing: "border-box",
        ...(overflowMode === "scroll"
          ? { width: "100%", flexWrap: "nowrap", overflowX: "auto", overflowY: "hidden" }
          : {}),
      }}
      onContextMenu={(e) => e.preventDefault()}
    >
      {/* 色板:flashot 10 色(橡皮/模糊无颜色语义) */}
      {tool !== "eraser" && tool !== "blur" && (
        <>
          <div style={groupStyle}>
            {PRESET_COLORS.map((c) => (
              <button
                key={c}
                title={c}
                onClick={() => onChange({ color: c })}
                type="button"
                aria-label={"颜色 " + c}
                aria-pressed={config.color === c}
                style={{
                  width: 24, height: 24, borderRadius: 8, flexShrink: 0,
                  border: config.color === c ? "1px solid rgba(255,255,255,0.8)" : "1px solid transparent",
                  background: config.color === c ? "rgba(255,255,255,0.11)" : "transparent",
                  display: "grid", placeItems: "center", cursor: "pointer", padding: 0,
                }}
                className="annotation-toolbar-button"
              >
                <span style={{
                  width: 14, height: 14, borderRadius: 4, background: c,
                  border: "1px solid rgba(255,255,255,0.18)", boxSizing: "border-box",
                }} />
              </button>
            ))}
          </div>
          <DividerV />
        </>
      )}
      {/* 笔宽 1-20(橡皮=擦除范围;模糊无粗细) */}
      {tool !== "blur" && (
        <div style={groupStyle}>
          <span style={labelStyle}>{tool === "eraser" ? "擦除范围" : "粗细"}</span>
          <input
            type="range" min={1} max={20} value={config.strokeWidth}
            onChange={(e) => onChange({ strokeWidth: Number(e.target.value) })}
            style={{ width: 90, accentColor: "#7db5ff", cursor: "pointer" }}
          />
          <span style={valueStyle}>{config.strokeWidth}</span>
        </div>
      )}

      {tool === "line" && (
        <>
          <DividerV />
          <Segment
            label="线形"
            options={[{ v: "straight", label: "直线" }, { v: "wavy", label: "波形" }]}
            value={config.lineShape}
            onChange={(v) => onChange({ lineShape: v as AnnotationConfig["lineShape"] })}
          />
          <Segment
            label="线型"
            options={[{ v: "solid", label: "实线" }, { v: "dotted", label: "点线" }, { v: "dashed", label: "虚线" }]}
            value={config.lineStyle}
            onChange={(v) => onChange({ lineStyle: v as AnnotationConfig["lineStyle"] })}
          />
        </>
      )}
      {tool === "arrow" && (
        <>
          <DividerV />
          <Segment
            label="箭头"
            options={[{ v: "v-shape", label: "细箭头" }, { v: "filled-triangle", label: "实心箭头" }]}
            value={config.arrowStyle}
            onChange={(v) => onChange({ arrowStyle: v as AnnotationConfig["arrowStyle"] })}
          />
        </>
      )}
      {(tool === "rect" || tool === "ellipse") && (
        <>
          <DividerV />
          <Segment
            label="填充"
            options={[{ v: "hollow", label: "空心" }, { v: "solid", label: "实心" }]}
            value={config.fill}
            onChange={(v) => onChange({ fill: v as AnnotationConfig["fill"] })}
          />
        </>
      )}
      {tool === "text" && (
        <>
          <DividerV />
          <div style={groupStyle}>
            <span style={labelStyle}>字体</span>
            <FontSelect value={config.fontFamily} onChange={(v) => onChange({ fontFamily: v })} />
          </div>
          <div style={groupStyle}>
            <span style={labelStyle}>字号</span>
            <input
              type="range" min={1} max={72} value={config.fontSize}
              onChange={(e) => onChange({ fontSize: Number(e.target.value) })}
              style={{ width: 90, accentColor: "#7db5ff", cursor: "pointer" }}
            />
            <span style={valueStyle}>{config.fontSize}</span>
          </div>
        </>
      )}
      {tool === "blur" && (
        <>
          <DividerV />
          <Segment
            label="模式"
            options={[{ v: "mosaic", label: "马赛克" }, { v: "gaussian", label: "高斯" }]}
            value={config.blurMode}
            onChange={(v) => onChange({ blurMode: v as AnnotationConfig["blurMode"] })}
          />
          <div style={groupStyle}>
            <span style={labelStyle}>强度</span>
            <input
              type="range" min={4} max={30} value={config.blurIntensity}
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
          <Segment
            label="方式"
            options={[{ v: "freehand", label: "手绘" }, { v: "straight", label: "直线" }]}
            value={config.highlightMode}
            onChange={(v) => onChange({ highlightMode: v as AnnotationConfig["highlightMode"] })}
          />
        </>
      )}
      {tool === "spotlight" && (
        <>
          <DividerV />
          <Segment
            label="形状"
            options={[{ v: "rect", label: "矩形" }, { v: "circle", label: "圆形" }]}
            value={config.spotlightShape}
            onChange={(v) => onChange({ spotlightShape: v as AnnotationConfig["spotlightShape"] })}
          />
        </>
      )}
      {tool === "eraser" && (
        <>
          <DividerV />
          <Segment
            label="模式"
            options={[{ v: "pixel", label: "像素擦除" }, { v: "stroke", label: "整笔擦除" }]}
            value={config.eraserMode}
            onChange={(v) => onChange({ eraserMode: v as AnnotationConfig["eraserMode"] })}
          />
        </>
      )}
      {tool === "measure" && (
        <>
          <DividerV />
          <Segment
            label="方式"
            options={[{ v: "free", label: "自由" }, { v: "axis", label: "水平/垂直" }]}
            value={config.measureMode}
            onChange={(v) => onChange({ measureMode: v as AnnotationConfig["measureMode"] })}
          />
        </>
      )}
    </div>
  );
}

function Segment({
  label, options, value, onChange,
}: {
  label: string;
  options: { v: string; label: string }[];
  value: string;
  onChange: (v: string) => void;
}) {
  return (
    <div style={groupStyle} role="group" aria-label={label}>
      <span style={labelStyle}>{label}</span>
      <div style={segmentStyle}>
        {options.map((o) => (
          <button
            key={o.v}
            type="button"
            className="annotation-toolbar-button"
            aria-pressed={value === o.v}
            onClick={() => onChange(o.v)}
            style={{
              ...segmentButtonStyle,
              background: value === o.v ? "rgba(76,137,245,0.95)" : "transparent",
              color: value === o.v ? "#fff" : "#cbd5e1",
            }}
          >
            {o.label}
          </button>
        ))}
      </div>
    </div>
  );
}

// ---- 按钮 ----

/// 字体下拉:优先本机枚举(queryLocalFonts),不可用时回退静态常用字体
function FontSelect({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const [fonts, setFonts] = useState<FontEntry[]>(() => staticFontList());
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    if (loaded) return;
    setLoaded(true);
    void enumLocalFonts().then((local) => {
      if (local && local.length > 0) {
        // 系统默认置顶
        setFonts([{ id: SYSTEM_FONT_VALUE, display: "系统默认" }, ...local]);
      }
    });
  }, [loaded]);

  return (
    <select
      value={value}
      onChange={(e) => onChange(e.target.value)}
      style={{
        background: "rgba(255,255,255,0.08)", color: "#e5e7eb", border: "none",
        borderRadius: 7, fontSize: 12, padding: "4px 7px", cursor: "pointer",
        colorScheme: "dark", maxWidth: 150,
      }}
    >
      {fonts.map((f) => (
        <option key={f.id} value={f.id} style={{ background: "#1f2937", color: "#e5e7eb" }}>
          {f.display}
        </option>
      ))}
    </select>
  );
}

function ToolButton({
  icon, markerNumber, label, active, onClick, tooltipPlacement,
}: {
  icon: IconName | null;
  markerNumber?: number;
  label: string;
  active: boolean;
  onClick: () => void;
  tooltipPlacement: "top" | "right" | "bottom" | "left";
}) {
  return (
    <Tooltip
      title={label}
      placement={tooltipPlacement}
      mouseEnterDelay={0.15}
      styles={{ root: { boxShadow: "0 2px 5px rgba(0,0,0,0.16)" } }}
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
      styles={{ root: { boxShadow: "0 2px 5px rgba(0,0,0,0.16)" } }}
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

const barStyle: React.CSSProperties = {
  display: "flex", alignItems: "center", gap: 2, padding: "4px 5px",
  userSelect: "none",
  flexWrap: "wrap", maxWidth: SCREENSHOT_LAYOUT.annotationMaxWidth,
};
const panelStyle: React.CSSProperties = {
  display: "flex", alignItems: "center", gap: 8, padding: "6px 8px",
  borderTop: "1px solid rgba(255,255,255,0.08)",
  background: "rgba(255,255,255,0.035)",
  color: "#e5e7eb", fontSize: 12,
  flexWrap: "wrap", maxWidth: SCREENSHOT_LAYOUT.annotationMaxWidth,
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
const segmentStyle: React.CSSProperties = {
  display: "inline-flex", alignItems: "center", gap: 2, padding: 2,
  borderRadius: 8, background: "rgba(255,255,255,0.055)",
};
const segmentButtonStyle: React.CSSProperties = {
  border: "none", borderRadius: 6, fontSize: 11, fontWeight: 500,
  minHeight: 25, padding: "3px 8px", cursor: "pointer",
  transition: "background-color 120ms ease, color 120ms ease",
};
const labelStyle: React.CSSProperties = { color: "#a8adb6", fontSize: 11 };
const valueStyle: React.CSSProperties = { width: 24, color: "#dce1e8", textAlign: "right", fontSize: 11, fontVariantNumeric: "tabular-nums" };
const DividerV = () => <div aria-hidden="true" style={{ width: 1, height: 18, background: "rgba(255,255,255,0.1)", flexShrink: 0 }} />;
const Divider = () => <div aria-hidden="true" style={{ width: 1, height: 16, background: "rgba(255,255,255,0.12)", margin: "0 4px", flexShrink: 0 }} />;

// 默认配置供外部初始化
export { DEFAULT_CONFIG as DEFAULT_ANNOTATION_CONFIG };
