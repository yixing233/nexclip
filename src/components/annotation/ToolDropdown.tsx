import { useEffect, useId, useRef, useState } from "react";
import { EditorPopover as Popover } from "./EditorPopup";
import { Icon } from "../../icons";
import { resolveFontStack } from "./fonts";

type Choice = { v: string; label: string };

/** 用实际线条和填充效果预览选项。 */
function Sample({ value }: { value: string }) {
  switch (value) {
    case "rect":
    case "circle":
    case "solid":
    case "hollow":
      return <Icon name={value === "circle" ? "circle" : "square"} size={15}
        fill={value === "solid" ? "currentColor" : "none"} />;
    case "mosaic":
    case "gaussian":
      return <span className={`annotation-swatch annotation-swatch-${value}`} />;
    case "pixel":
    case "stroke":
      return <Icon name={value === "pixel" ? "eraser" : "draw"} size={15} />;
    default:
      return (
        <svg width="26" height="14" viewBox="0 0 26 14" fill="none" stroke="currentColor"
          strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
          {value === "wavy" || value === "freehand" ? (
            <path d="M1 7 Q4 0 7 7 T13 7 T19 7 T25 7" />
          ) : value === "v-shape" || value === "filled-triangle" ? (
            <>
              <path d="M1 7H24" />
              <path d={value === "v-shape" ? "M18 2L24 7L18 12" : "M16 3L24 7L16 11Z"}
                fill={value === "v-shape" ? "none" : "currentColor"} />
            </>
          ) : (
            <path d="M1 7H25" strokeDasharray={value === "dotted" ? "0 4" : value === "dashed" ? "5 4" : undefined} />
          )}
        </svg>
      );
  }
}

export default function ToolDropdown({ label, options, value, onChange, font = false, line = false, plain = false }: {
  label: string;
  options: Choice[];
  value: string;
  onChange: (value: string) => void;
  font?: boolean;
  line?: boolean;
  plain?: boolean;
}) {
  const id = useId();
  const button = useRef<HTMLButtonElement>(null);
  const [active, setActive] = useState<number | null>(null);
  const selected = options.findIndex((o) => o.v === value);
  const open = active !== null;

  useEffect(() => {
    if (!open) return;
    const close = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      setActive(null);
    };
    window.addEventListener("keydown", close, true);
    return () => window.removeEventListener("keydown", close, true);
  }, [open]);

  const highlight = (index: number) => {
    const next = Math.max(0, Math.min(index, options.length - 1));
    setActive(next);
    requestAnimationFrame(() => document.getElementById(`${id}-${next}`)?.scrollIntoView({ block: "nearest" }));
  };
  const choose = (option: Choice) => {
    if (option.v !== value) onChange(option.v);
    setActive(null);
    if (!document.activeElement?.matches("[data-annotation-input]")) {
      button.current?.focus({ preventScroll: true });
    }
  };
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Tab") {
      setActive(null);
      return;
    }
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      highlight(active === null ? selected : active + (e.key === "ArrowDown" ? 1 : -1));
    } else if (e.key === "Enter" || e.key === " ") {
      if (active !== null && options[active]) choose(options[active]);
      else highlight(selected);
    } else if (open && (e.key === "Home" || e.key === "End")) {
      highlight(e.key === "Home" ? 0 : options.length - 1);
    } else return;
    e.preventDefault();
    e.stopPropagation();
  };

  return (
    <Popover
      trigger="click" open={open} onOpenChange={(next) => next ? highlight(selected) : setActive(null)}
      placement={window.innerHeight <= 200 ? "right" : "bottom"} hint={label}
      color="#292c31" destroyOnHidden
      styles={{ body: { padding: 4, borderRadius: 10, border: "1px solid rgba(255,255,255,.12)" } }}
      content={
        <div role="listbox" id={id} aria-label={label} className="annotation-options"
          data-font={font} onMouseDown={(e) => e.preventDefault()}>
          {open && options.map((option, index) => (
            <div key={option.v} id={`${id}-${index}`} role="option"
              aria-selected={index === selected} data-active={index === active}
              onMouseEnter={() => setActive(index)} onClick={() => choose(option)}>
              {!font && !plain && (
                <span className="annotation-option-sample" aria-hidden="true">
                  <Sample value={line && option.v === "solid" ? "straight" : option.v} />
                </span>
              )}
              <span className="annotation-option-name" style={font ? { fontFamily: resolveFontStack(option.v) } : undefined}>
                {option.label}
              </span>
              {index === selected && <Icon name="check" size={15} color="#91bfff" />}
            </div>
          ))}
        </div>
      }
    >
      <button ref={button} type="button" role="combobox" aria-label={label}
        aria-controls={open ? id : undefined} aria-expanded={open}
        aria-activedescendant={open ? `${id}-${active}` : undefined}
        onMouseDown={(e) => {
          if (font && document.activeElement?.matches("[data-annotation-input]")) e.preventDefault();
        }}
        onKeyDown={onKeyDown} className="annotation-dropdown" data-font={font}>
        <span>{options[selected]?.label ?? value}</span>
        <Icon name="chevronDown" size={13} />
      </button>
    </Popover>
  );
}
