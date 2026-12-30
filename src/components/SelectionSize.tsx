import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ScreenshotRect } from "../ipc/screenshot";
import { Icon } from "../icons";
import { placeSizePanel, SCREENSHOT_LAYOUT, type LayoutSize } from "../utils/screenshotLayout";
import ToolDropdown from "./annotation/ToolDropdown";

const ratios = [
  { v: "free", label: "自由" },
  { v: "current", label: "锁定当前" },
  ...["1:1", "4:3", "16:9", "3:4", "9:16"].map((v) => ({ v, label: v })),
];
const units = [{ v: "px", label: "px" }, { v: "DIP", label: "DIP" }];

interface Props {
  rect: ScreenshotRect;
  bounds: LayoutSize;
  scale: number;
  outputMaxEdge: number;
  ratio: number | null;
  avoid: ScreenshotRect[];
  onApply: (size: LayoutSize, ratio: number | null) => void;
}

const format = (n: number, unit: string) => String(unit === "px" ? Math.round(n) : +n.toFixed(2));

export default function SelectionSize({ rect, bounds, scale, outputMaxEdge, ratio, avoid, onApply }: Props) {
  const [open, setOpen] = useState(false);
  const badge = useRef<HTMLButtonElement>(null);
  const card = useRef<HTMLFormElement>(null);
  const widthInput = useRef<HTMLInputElement>(null);
  const pxWidth = Math.round(rect.width * scale);
  const pxHeight = Math.round(rect.height * scale);
  const edge = Math.max(pxWidth, pxHeight);
  const scaled = outputMaxEdge > 0 && edge > outputMaxEdge;
  const output = (n: number) => Math.max(1, Math.round(n * outputMaxEdge / edge));
  const badgeRect = placeSizePanel(bounds, { width: scaled ? 268 : 144, height: 22 }, rect, avoid);
  const [cardSize, setCardSize] = useState({ width: 264, height: 112 });
  const cardRect = open ? placeSizePanel(bounds, cardSize, rect, [...avoid, badgeRect], badgeRect) : null;
  useLayoutEffect(() => {
    const el = card.current;
    if (!el) return;
    widthInput.current?.focus({ preventScroll: true });
    const observer = new ResizeObserver(() => {
      setCardSize({ width: el.offsetWidth, height: el.offsetHeight });
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Element) || card.current?.contains(target) || badge.current?.contains(target)) return;
      // ToolDropdown 的选项通过 portal 挂在 body 中。
      const list = target.closest('[role="listbox"]');
      if (list && Array.from(card.current?.querySelectorAll("[aria-controls]") ?? [])
        .some((el) => el.getAttribute("aria-controls") === list.id)) return;
      setOpen(false);
    };
    window.addEventListener("pointerdown", outside, true);
    return () => window.removeEventListener("pointerdown", outside, true);
  }, [open]);
  const [unit, setUnit] = useState("px");
  const factor = unit === "px" ? scale : 1;
  const w = format(rect.width * factor, unit);
  const h = format(rect.height * factor, unit);
  const [width, setWidth] = useState(w);
  const [height, setHeight] = useState(h);
  const [lock, setLock] = useState(ratio);
  const preset = ratios.find(({ v }) => {
    const [a, b] = v.split(":").map(Number);
    return a / b === lock;
  })?.v ?? (lock ? "current" : "free");
  const changeOpen = (next: boolean) => {
    if (next) {
      setWidth(w);
      setHeight(h);
      setLock(ratio);
    }
    setOpen(next);
  };
  const edit = (axis: "width" | "height", raw: string) => {
    if (!(unit === "px" ? /^\d*$/ : /^\d*\.?\d{0,2}$/).test(raw)) return;
    if (axis === "width") {
      setWidth(raw);
      if (lock && +raw > 0) setHeight(format(+raw / lock, unit));
    } else {
      setHeight(raw);
      if (lock && +raw > 0) setWidth(format(+raw * lock, unit));
    }
  };
  const chooseRatio = (value: string) => {
    if (value === "free") return setLock(null);
    if (value === "current") {
      setLock(+width > 0 && +height > 0 ? +width / +height : rect.width / rect.height);
      return;
    }
    const [a, b] = value.split(":").map(Number);
    const next = a / b;
    const max = Math.min(bounds.width, bounds.height * next);
    const desired = (+width || rect.width * factor) / factor;
    const size = Math.min(max, Math.max(desired, SCREENSHOT_LAYOUT.minSelection * Math.max(1, next)));
    setWidth(format(size * factor, unit));
    setHeight(format(size * factor / next, unit));
    setLock(next);
  };
  const changeUnit = (next: string) => {
    const convert = (raw: string) => +raw > 0 ? format(+raw / factor * (next === "px" ? scale : 1), next) : "";
    setWidth(convert(width));
    setHeight(convert(height));
    setUnit(next);
  };
  const size = { width: +width / factor, height: +height / factor };
  const min = SCREENSHOT_LAYOUT.minSelection;
  const valid = size.width >= min && size.height >= min
    && size.width <= bounds.width && size.height <= bounds.height;
  const field = (axis: "width" | "height", label: string, value: string) => (
    <label>{label}
      <input aria-label={label} inputMode={unit === "px" ? "numeric" : "decimal"}
        ref={axis === "width" ? widthInput : undefined} value={value} maxLength={9}
        onFocus={(e) => e.currentTarget.select()} onChange={(e) => edit(axis, e.target.value)} />
    </label>
  );
  return (
    <>
      {cardRect && (
        <form ref={card} className="selection-size-card" aria-label="设置截图尺寸"
          style={{ left: cardRect.x, top: cardRect.y }}
          onMouseDown={(e) => e.stopPropagation()} onContextMenu={(e) => e.stopPropagation()}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === "Escape") {
              e.preventDefault();
              setOpen(false);
            }
          }}
          onSubmit={(e) => {
            e.preventDefault();
            if (!valid) return;
            onApply(size, lock);
            setOpen(false);
          }}>
          <div className="selection-size-row">
            {field("width", "宽度", width)}
            <span>×</span>
            {field("height", "高度", height)}
            <ToolDropdown label="尺寸单位" plain options={units} value={unit} onChange={changeUnit} />
          </div>
          <div className="selection-size-row">
            比例
            <ToolDropdown label="截图比例" plain options={ratios} value={preset} onChange={chooseRatio} />
            <button type="submit" disabled={!valid}>应用</button>
          </div>
          {!valid && <div role="alert">最短边 {Math.ceil(min * factor)} {unit}，最大 {format(bounds.width * factor, unit)} × {format(bounds.height * factor, unit)} {unit}</div>}
        </form>
      )}
      <button ref={badge} type="button" className="selection-size-badge" aria-label="设置截图尺寸"
        onClick={() => changeOpen(!open)}
        aria-expanded={open} onMouseDown={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") e.stopPropagation();
          if (open && e.key === "Escape") {
            e.stopPropagation();
            setOpen(false);
          }
        }}
        style={{ left: badgeRect.x, top: badgeRect.y }}>
        {ratio && <Icon name="link" size={12} />}
        {w} × {h} {unit}
        {scaled && <span data-screenshot-part="output-size">输出 {output(pxWidth)} × {output(pxHeight)} px</span>}
        <Icon name="chevronDown" size={12} />
      </button>
    </>
  );
}
