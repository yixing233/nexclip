import type { ReactNode } from "react";
import { EditorTooltip as Tooltip } from "./annotation/EditorPopup";
import { Icon, type IconName } from "../icons";

type FloatingToolRailProps = {
  children: ReactNode;
  maxHeight?: number;
  dataPart?: string;
};

type FloatingToolTone = "default" | "danger" | "primary" | "success";

type FloatingToolButtonProps = {
  icon: IconName;
  label: string;
  onClick: () => void;
  tone?: FloatingToolTone;
  active?: boolean;
  disabled?: boolean;
  dataPart?: string;
  tooltipPlacement?: "top" | "right" | "bottom" | "left";
  onTooltipChange?: (label: string | null, anchorY: number) => void;
};

const toneColors: Record<FloatingToolTone, string> = {
  default: "rgba(255,255,255,0.78)",
  danger: "#f87171",
  primary: "#60a5fa",
  success: "#4ade80",
};

export function FloatingToolRail({
  children, maxHeight, dataPart,
}: FloatingToolRailProps) {
  return (
    <div
      data-toolbar-part="floating-tool-rail"
      data-screenshot-part={dataPart}
      style={{
        display: "flex", flexDirection: "column", alignItems: "center", gap: 4,
        width: "fit-content", maxHeight, overflowY: "auto", flexShrink: 0,
        boxSizing: "border-box", padding: 5, borderRadius: 10,
        background: "rgba(30,30,30,0.85)",
        border: "1px solid rgba(255,255,255,0.1)",
        boxShadow: "0 2px 8px rgba(0,0,0,0.2)", userSelect: "none",
      }}
      onContextMenu={(event) => event.preventDefault()}
    >
      {children}
    </div>
  );
}

export function FloatingToolButton({
  icon, label, onClick, tone = "default", active = false, disabled = false,
  dataPart, tooltipPlacement = "top", onTooltipChange,
}: FloatingToolButtonProps) {
  const showTooltip = (button: HTMLButtonElement) => {
    if (!onTooltipChange) return;
    const bounds = button.getBoundingClientRect();
    onTooltipChange(label, bounds.top + bounds.height / 2);
  };

  const button = (
    <button
      type="button"
      data-action={icon}
      data-screenshot-part={dataPart}
      aria-label={label}
      disabled={disabled}
      onClick={(event) => {
        event.stopPropagation();
        onClick();
      }}
      onMouseDown={(event) => event.stopPropagation()}
      onMouseEnter={(event) => {
        if (!active && !disabled) event.currentTarget.style.background = "rgba(255,255,255,0.1)";
        showTooltip(event.currentTarget);
      }}
      onMouseLeave={(event) => {
        if (!active && !disabled) event.currentTarget.style.background = "transparent";
        onTooltipChange?.(null, 0);
      }}
      onFocus={(event) => showTooltip(event.currentTarget)}
      onBlur={() => onTooltipChange?.(null, 0)}
      style={{
        width: 32, height: 32, flex: "0 0 32px", padding: 0,
        border: "none", borderRadius: 7,
        background: active ? "#2563eb" : "transparent",
        color: active ? "#fff" : toneColors[tone],
        opacity: disabled ? 0.5 : 1,
        cursor: disabled ? "not-allowed" : "pointer",
        display: "flex", alignItems: "center", justifyContent: "center",
      }}
    >
      <Icon name={icon} size={16} />
    </button>
  );

  if (onTooltipChange) return button;
  return (
    <Tooltip
      title={label}
      placement={tooltipPlacement}
      mouseEnterDelay={0.15}
      mouseLeaveDelay={0}
      autoAdjustOverflow
      styles={{ root: { pointerEvents: "none" }, body: { pointerEvents: "none" } }}
    >
      {button}
    </Tooltip>
  );
}

export function FloatingToolDivider() {
  return (
    <div
      aria-hidden="true"
      style={{
        width: 24, height: 1, flexShrink: 0,
        background: "rgba(255,255,255,0.15)", margin: "2px 4px",
      }}
    />
  );
}
