import { memo, useMemo, useState, type CSSProperties } from "react";
import type { OcrLine } from "../ipc/ocr";
import "./OcrLayer.css";

// Measure once per result, without reading layout for every line or resize.
const family = '"Segoe UI Variable Text", "Segoe UI", "Microsoft YaHei UI", "Microsoft YaHei", sans-serif';

export const OcrLayer = memo(function OcrLayer({ lines, aspect, contrast = false }: {
  lines: OcrLine[]; aspect: number; contrast?: boolean;
}) {
  const scales = useMemo(() => {
    const ctx = document.createElement("canvas").getContext("2d")!;
    ctx.font = "400 76px " + family;
    return lines.map((line) => {
      const raw = (100 * aspect * line.width / line.height) / Math.max(1, ctx.measureText(line.text).width);
      const contrastFit = Math.max(0.62, Math.min(1, raw * 0.96));
      return { raw, contrastFit };
    });
  }, [lines, aspect]);
  return (
    <div
      className={contrast ? "ocr-layer ocr-contrast" : "ocr-layer ocr-layer-ready"}
      aria-label="原图识别文字"
      onDragStart={e => e.preventDefault()}
    >
      {lines.map((line, i) => (
        <div key={i} className="ocr-line" style={{
          left: line.x * 100 + "%", top: line.y * 100 + "%",
          width: line.width * 100 + "%", height: line.height * 100 + "%",
        }}>
          <span
            style={{
              fontFamily: family,
              "--ocr-scale": scales[i].raw,
              "--ocr-contrast-fit": scales[i].contrastFit,
            } as CSSProperties}
          >
            {line.text}
          </span>
        </div>
      ))}
    </div>
  );
});

export function OcrImage({ src, lines, contrast = false, onError }: {
  src: string; lines: OcrLine[]; contrast?: boolean; onError: () => void;
}) {
  const [aspect, setAspect] = useState(0);
  return (
    <div className="ocr-image-stage">
      <div className="ocr-image-canvas">
        <img
          src={src}
          alt="识别原图"
          draggable={false}
          onLoad={({ currentTarget }) => setAspect(currentTarget.naturalWidth / currentTarget.naturalHeight)}
          onError={onError}
        />
        {aspect > 0 && <OcrLayer lines={lines} aspect={aspect} contrast={contrast} />}
      </div>
    </div>
  );
}
