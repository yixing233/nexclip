export interface RgbColor {
  r: number;
  g: number;
  b: number;
}

export type ColorFormat = "hex" | "rgb" | "hsl" | "hsv";

export const COLOR_FORMATS: { id: ColorFormat; label: string }[] = [
  { id: "hex", label: "HEX" },
  { id: "rgb", label: "RGB" },
  { id: "hsl", label: "HSL" },
  { id: "hsv", label: "HSV" },
];

export function nextColorFormat(current: ColorFormat): ColorFormat {
  const idx = COLOR_FORMATS.findIndex((item) => item.id === current);
  return COLOR_FORMATS[(idx + 1) % COLOR_FORMATS.length].id;
}

export function colorFormatLabel(format: ColorFormat): string {
  return COLOR_FORMATS.find((item) => item.id === format)?.label ?? "HEX";
}

export function rgbToHex({ r, g, b }: RgbColor): string {
  const hex = (v: number) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0").toUpperCase();
  return `#${hex(r)}${hex(g)}${hex(b)}`;
}

export function formatColor(rgb: RgbColor, format: ColorFormat): string {
  const r = Math.max(0, Math.min(255, Math.round(rgb.r)));
  const g = Math.max(0, Math.min(255, Math.round(rgb.g)));
  const b = Math.max(0, Math.min(255, Math.round(rgb.b)));

  if (format === "hex") {
    return rgbToHex({ r, g, b });
  }
  if (format === "rgb") {
    return `rgb(${r}, ${g}, ${b})`;
  }

  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const delta = max - min;

  let h = 0;
  if (delta > 0) {
    if (max === rn) {
      h = 60 * (((gn - bn) / delta) % 6);
    } else if (max === gn) {
      h = 60 * ((bn - rn) / delta + 2);
    } else {
      h = 60 * ((rn - gn) / delta + 4);
    }
    if (h < 0) h += 360;
  }
  const hue = Math.round(h);

  if (format === "hsl") {
    const l = (max + min) / 2;
    const s = delta === 0 ? 0 : delta / (1 - Math.abs(2 * l - 1));
    return `hsl(${hue}, ${Math.round(s * 100)}%, ${Math.round(l * 100)}%)`;
  }

  const s = max === 0 ? 0 : delta / max;
  return `hsv(${hue}, ${Math.round(s * 100)}%, ${Math.round(max * 100)}%)`;
}
