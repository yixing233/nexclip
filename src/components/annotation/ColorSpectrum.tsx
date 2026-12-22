import { FastColor } from "@ant-design/fast-color";
import { useRef, useState, type KeyboardEvent, type PointerEvent } from "react";

type HSV = { h: number; s: number; v: number };
type Channel = "hue" | "plane";
const clamp = (n: number) => Math.max(0, Math.min(1, n));

// 拖动只更新面板预览。松手后再改编辑器、保存画笔偏好和发送贴图 IPC。
export default function ColorSpectrum({ color, change }: { color: string; change: (value: string) => void }) {
  const [selection, setSelection] = useState<{ hsv: HSV; hex: string }>(() => ({
    hsv: new FastColor(color).toHsv(), hex: color,
  }));
  const drag = useRef<{ id: number; bounds: DOMRect; initial: typeof selection } | null>(null);
  // 外部切换色块时重定位。保留手动选取的色相，尤其是纯黑、纯白等无法反推色相的颜色。
  if (!drag.current && selection.hex !== color) {
    setSelection({ hsv: new FastColor(color).toHsv(), hex: color });
  }
  const { h, s, v } = selection.hsv;
  const update = (hsv: HSV, commit: boolean) => {
    const hex = new FastColor(hsv).toHexString();
    setSelection({ hsv, hex });
    if (commit && hex !== color) change(hex);
  };

  const controls = (channel: Channel) => {
    const hue = channel === "hue";
    const pick = (e: PointerEvent<HTMLDivElement>, commit: boolean) => {
      if (drag.current?.id !== e.pointerId) return;
      const rect = drag.current.bounds;
      const y = clamp((e.clientY - rect.top) / rect.height);
      if (commit) drag.current = null;
      update(hue ? { h: Math.min(359, Math.round(y * 360)), s, v }
        : { h: h % 360, s: clamp((e.clientX - rect.left) / rect.width), v: 1 - y }, commit);
    };
    return {
      role: "slider", tabIndex: 0,
      "aria-label": hue ? "色相" : "饱和度与明度",
      "aria-valuemax": hue ? 359 : 100,
      "aria-valuenow": hue ? h : Math.round(s * 100),
      "aria-valuetext": hue ? `${h}°` : `饱和度 ${Math.round(s * 100)}%，明度 ${Math.round(v * 100)}%`,
      "aria-orientation": hue ? "vertical" as const : "horizontal" as const,
      onPointerDown(e: PointerEvent<HTMLDivElement>) {
        if (!e.isPrimary || e.button !== 0 || drag.current) return;
        e.preventDefault();
        e.currentTarget.setPointerCapture(e.pointerId);
        drag.current = { id: e.pointerId, bounds: e.currentTarget.getBoundingClientRect(), initial: selection };
        pick(e, false);
      },
      onPointerMove(e: PointerEvent<HTMLDivElement>) { pick(e, false); },
      onPointerUp(e: PointerEvent<HTMLDivElement>) { pick(e, true); },
      onLostPointerCapture(e: PointerEvent<HTMLDivElement>) {
        if (drag.current?.id !== e.pointerId) return;
        setSelection(drag.current.initial);
        drag.current = null;
      },
      onKeyDown(e: KeyboardEvent<HTMLDivElement>) {
        const dx = Number(e.key === "ArrowRight") - Number(e.key === "ArrowLeft");
        const dy = Number(e.key === "ArrowUp") - Number(e.key === "ArrowDown");
        if ((!dx && !dy) || drag.current) return;
        e.preventDefault();
        const step = e.shiftKey ? 10 : 1;
        update(hue ? { h: (h + (dx - dy) * step + 360) % 360, s, v }
          : { h, s: clamp(s + dx * step / 100), v: clamp(v + dy * step / 100) }, true);
      },
    };
  };
  return <div className="annotation-spectrum">
    <div {...controls("plane")} className="spectrum-plane" style={{ backgroundColor: `hsl(${h} 100% 50%)` }}>
      <span style={{ transform: `translate(${s * 100}%, ${(1 - v) * 100}%)`, color: selection.hex }} />
    </div>
    <div {...controls("hue")} className="spectrum-hue">
      <span style={{ transform: `translateY(${h / 3.6}%)` }} />
    </div>
  </div>;
}
