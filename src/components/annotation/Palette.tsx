import { useEffect, useRef, useState, type ReactNode } from "react";
import { Popover } from "antd";
import { Icon } from "../../icons";
import { PRESET_COLORS, type AnnotationConfig } from "./editor";

const key = "annotation.palette.v1";
export const isColor = (v: unknown): v is string => typeof v === "string" && /^#[0-9a-f]{6}$/i.test(v);

function readColors(): string[] {
  try {
    const saved = JSON.parse(localStorage.getItem(key) || "null");
    if (Array.isArray(saved) && saved.length && saved.every(isColor)) return [...new Set<string>(saved)].slice(0, 20);
  } catch { /* 回退到预设颜色 */ }
  return PRESET_COLORS;
}

function Swatch({ color }: { color: string }) {
  return <span style={{ background: color, display: "block", width: 14, height: 14, borderRadius: 4,
    boxShadow: "inset 0 0 0 1px #ffffff40" }} />;
}

export function StyleCard({ title, button, children }: { title: string; button: ReactNode; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [open]);
  return <Popover trigger="click" open={open} onOpenChange={setOpen} destroyOnHidden arrow={false}
    placement={window.innerHeight < 210 ? "left" : "bottom"} color="#292c31"
    styles={{ body: { padding: 8, borderRadius: 10 } }}
    content={<div className="annotation-style-card" onKeyDown={(e) => e.stopPropagation()}>{children}</div>}>
    <button className="annotation-dropdown" style={{ minWidth: 26, padding: "0 6px" }}
      aria-label={title} aria-expanded={open} type="button"
      onMouseDown={(e) => e.preventDefault()}>{button}</button>
  </Popover>;
}

export function Palette({ color, change, compact }: { color: string; change: (value: string) => void; compact: boolean }) {
  const [colors, setColors] = useState(readColors);
  const [draft, setDraft] = useState(color);
  const start = useRef<number | null>(null);
  useEffect(() => {
    const sync = (e: StorageEvent) => { if (e.key === key) setColors(readColors()); };
    window.addEventListener("storage", sync);
    return () => window.removeEventListener("storage", sync);
  }, []);
  const save = (next: string[]) => {
    setColors(next);
    try { localStorage.setItem(key, JSON.stringify(next)); } catch { /* 仍保留本次设置 */ }
  };
  const choose = (value: string) => { setDraft(value); change(value); };
  const add = () => {
    if (!isColor(draft)) return;
    const next = draft.toLowerCase();
    if (!colors.includes(next)) save([next, ...colors]);
    choose(next);
  };
  const count = compact ? 6 : 9;
  const shown = colors.slice(0, count);
  if (!shown.includes(color)) shown.splice(count - 1, 1, color);
  return <div className="annotation-palette">
    {shown.map((c) => <button key={c} className="annotation-toolbar-button" type="button" aria-label={"颜色 " + c}
      aria-pressed={color === c} onMouseDown={(e) => e.preventDefault()} onClick={() => choose(c)}><Swatch color={c} /></button>)}
    <StyleCard title="自定义调色板" button={<Icon name="palette" size={15} />}>
      <div className="palette-grid">
        {colors.map((c,i) => <button type="button" key={c} data-color-index={i} aria-label={"选择 " + c}
          aria-pressed={color === c} style={{ touchAction: "none", cursor: "grab" }}
          onPointerDown={(e) => {
            if (e.button !== 0) return;
            start.current = i;
            e.currentTarget.setPointerCapture(e.pointerId);
          }}
          onPointerCancel={() => { start.current = null; }}
          onPointerUp={(e) => {
            const from = start.current;
            start.current = null;
            if (from === null) return;
            const target = document.elementFromPoint(e.clientX, e.clientY)?.closest<HTMLElement>("[data-color-index]");
            if (!target) return;
            const to = Number(target.dataset.colorIndex);
            if (from === to) return choose(c);
            const next = [...colors];
            next.splice(to, 0, ...next.splice(from, 1));
            save(next);
          }}
          onClick={(e) => { if (!e.detail) choose(c); }}><Swatch color={c} /></button>)}
      </div>
      <div className="palette-edit">
        <Swatch color={isColor(draft) ? draft : "transparent"} />
        <input aria-label="自定义色值" placeholder="#RRGGBB" value={draft} maxLength={7}
          onChange={e => setDraft(e.target.value)} onKeyDown={e => { if (e.key === "Enter" && colors.length < 20) add(); }} />
        <button type="button" disabled={!isColor(draft) || colors.length >= 20} onClick={add}>添加</button>
        <button type="button" disabled={colors.length <= 1 || !colors.includes(draft)} onClick={() => {
          const next = colors.filter(c => c !== draft);
          save(next);
          choose(next[0]);
        }}>移除</button>
      </div>
      <div className="palette-edit">拖动色块排序<button type="button" style={{ marginLeft: "auto" }}
        onClick={() => { save(PRESET_COLORS); choose(PRESET_COLORS[0]); }}>恢复预设</button></div>
    </StyleCard>
  </div>;
}

export function TextStyle({ config, change }: { config: AnnotationConfig; change: (patch: Partial<AnnotationConfig>) => void }) {
  const [colors] = useState(readColors);
  return <StyleCard title="文字背景与描边" button="样式">
    {(["textBackground", "outlineColor"] as const).map((field) => (
      <div className="palette-edit" key={field}>
        {field === "textBackground" ? "背景" : "描边"}
        {(field === "textBackground" ? ["transparent", "#00000099", "#ffffff99"] : []).concat(colors).map(c => (
          <button type="button" key={c} aria-label={(field === "textBackground" ? "背景 " : "描边 ") + c}
            aria-pressed={config[field] === c} onMouseDown={e=>e.preventDefault()}
            onClick={() => change({ [field]: c, ...(field === "outlineColor" && !config.outlineWidth ? { outlineWidth: 2 } : {}) })}>
            {c === "transparent" ? <Icon name="x" size={14} /> : <Swatch color={c} />}
          </button>))}
      </div>))}
    <div className="palette-edit">描边宽度
      <input aria-label="描边宽度" type="range" min={0} max={8} value={config.outlineWidth}
        onChange={e=>change({ outlineWidth: e.target.valueAsNumber })} />{config.outlineWidth} px
    </div>
  </StyleCard>;
}
