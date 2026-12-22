import { useEffect, useRef, useState } from "react";
import { Icon } from "../icons";
import { placeSizePanel } from "../utils/screenshotLayout";

export type PinRegionBounds = [number, number, number, number];

export default function PinRegion({ mode, cancel, apply }: {
  mode: "crop" | "mini";
  cancel: () => void;
  apply: (bounds: PinRegionBounds) => Promise<void>;
}) {
  const start = useRef<[number, number] | null>(null);
  const [area, setArea] = useState<PinRegionBounds | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const controls = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 220, height: 32 });
  useEffect(() => {
    const element = controls.current!;
    const observer = new ResizeObserver(() => {
      setSize({ width: element.offsetWidth, height: element.offsetHeight });
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const region = area && {
    x: area[0] * innerWidth, y: area[1] * innerHeight,
    width: (area[2] - area[0]) * innerWidth, height: (area[3] - area[1]) * innerHeight,
  };
  const panel = region && placeSizePanel({ width: innerWidth, height: innerHeight }, size, region, []);
  const confirm = async () => {
    if (!area || busy) return;
    setBusy(true);
    try { await apply(area); }
    catch (e) { setError(String(e)); setBusy(false); }
  };
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      event.stopPropagation();
      if (event.key === "Escape" && !busy) cancel();
      if (event.key === "Enter") { event.preventDefault(); void confirm(); }
    };
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  });
  const update = (e: React.PointerEvent) => {
    if (!start.current) return;
    const [x, y] = start.current;
    const u = Math.min(innerWidth, Math.max(0, e.clientX));
    const v = Math.min(innerHeight, Math.max(0, e.clientY));
    setArea(Math.abs(u - x) < 3 || Math.abs(v - y) < 3 ? null : [
      Math.min(x, u) / innerWidth, Math.min(y, v) / innerHeight,
      Math.max(x, u) / innerWidth, Math.max(y, v) / innerHeight,
    ]);
  };
  return <div data-pin-region={mode} style={{ position: "absolute", inset: 0, cursor: "crosshair", userSelect: "none", touchAction: "none" }}
    onPointerDown={(e) => {
      if (busy || e.button !== 0) return;
      e.currentTarget.setPointerCapture(e.pointerId);
      start.current = [e.clientX, e.clientY];
      setArea(null);
      setError("");
    }}
    onPointerMove={update}
    onPointerUp={(e) => { update(e); start.current = null; }}
    onPointerCancel={() => { start.current = null; setArea(null); }}>
    {region && <div style={{
      position: "absolute", pointerEvents: "none", left: region.x, top: region.y,
      width: region.width, height: region.height,
      outline: "2px solid #4386ff", boxShadow: "0 0 0 100vmax #0007",
    }} />}
    <div ref={controls} className="pin-region-controls" onPointerDown={(e) => e.stopPropagation()}
      style={panel ? { left: 0, top: 0, right: "auto", bottom: "auto", transform: `translate(${panel.x}px, ${panel.y}px)` } : undefined}>
      <span>{error || (mode === "mini" ? "框选缩略图 · 双击还原" : "框选裁剪 · 合并现有标注")}</span>
      <button type="button" onClick={cancel} disabled={busy} aria-label="取消"><Icon name="x" size={16} /></button>
      <button type="button" onClick={() => void confirm()} disabled={!area || busy} aria-label="确认范围"><Icon name="check" size={16} /></button>
    </div>
  </div>;
}
