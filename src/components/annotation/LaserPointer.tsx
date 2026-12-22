import { useRef, type PointerEvent } from "react";
import type { AnnotationConfig } from "./editor";

/** 光点跟随指针，按住时留下短暂轨迹。分段淡出，不重绘 Konva 画布。 */
export default function LaserPointer({ color, strokeWidth }: Pick<AnnotationConfig, "color" | "strokeWidth">) {
  const dot = useRef<HTMLDivElement>(null);
  const trail = useRef<SVGSVGElement>(null);
  const beams = useRef<SVGGElement>(null);
  const stroke = useRef<{
    id: number; last: string; segment?: { beam: SVGPolylineElement; core: SVGPolylineElement }; started: number;
  } | null>(null);
  const radius = 3 + strokeWidth / 2;

  function move(e: PointerEvent<HTMLDivElement>) {
    if (!e.isPrimary) return;
    const { clientX: x, clientY: y, timeStamp } = e;
    dot.current!.style.transform = `translate3d(${x - radius}px, ${y - radius}px, 0)`;
    const current = stroke.current;
    if (!current || current.id !== e.pointerId) return;
    if (!current.segment || timeStamp - current.started > 50) {
      // 光晕只作用于短线段，所有亮芯绘制在光晕上方，避免接缝和交叉处变暗。
      const ns = "http://www.w3.org/2000/svg";
      const beam = document.createElementNS(ns, "polyline");
      beam.style.filter = `drop-shadow(0 0 1.5px ${color}) drop-shadow(0 0 ${4 + strokeWidth / 3}px ${color}cc)`;
      beam.setAttribute("stroke", color);
      beam.setAttribute("stroke-width", String(strokeWidth + 1));
      const core = document.createElementNS(ns, "polyline");
      core.setAttribute("stroke", "#fff");
      core.setAttribute("stroke-width", String(Math.max(0.8, strokeWidth * 0.4)));
      beams.current!.appendChild(beam);
      trail.current!.appendChild(core);
      for (const line of [beam, core]) {
        line.setAttribute("points", current.last);
        line.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 800, easing: "ease-in" })
          .onfinish = () => line.remove();
      }
      current.segment = { beam, core };
      current.started = timeStamp;
    }
    current.last = `${x},${y}`;
    const point = trail.current!.createSVGPoint();
    point.x = x;
    point.y = y;
    current.segment.beam.points.appendItem(point);
    current.segment.core.points.appendItem(point);
  }

  return (
    <div aria-hidden style={{ position: "absolute", inset: 0, cursor: "none", touchAction: "none" }}
      onPointerEnter={move} onPointerMove={move}
      onPointerDown={e => {
        if (!e.isPrimary || e.button !== 0) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        stroke.current = { id: e.pointerId, last: `${e.clientX},${e.clientY}`, started: e.timeStamp };
        move(e);
      }}
      onLostPointerCapture={e => { if (stroke.current?.id === e.pointerId) stroke.current = null; }}
      onPointerLeave={() => { dot.current!.style.transform = "translate(-100px,-100px)"; }}>
      <svg ref={trail} data-laser-trail width="100%" height="100%" fill="none"
        strokeLinecap="round" strokeLinejoin="round" style={{ pointerEvents: "none" }}>
        <g ref={beams} />
      </svg>
      <div ref={dot} style={{
        position: "absolute", top: 0, left: 0, transform: "translate(-100px,-100px)",
        width: radius * 2, height: radius * 2, borderRadius: "50%", pointerEvents: "none",
        background: `radial-gradient(white 12%, ${color} 55%)`,
        boxShadow: `0 0 2px #0008, 0 0 5px 2px ${color}, 0 0 14px 4px ${color}88`,
      }} />
    </div>
  );
}
