export const DEFAULT_TOAST_SECONDS = 6;
export const MIN_TOAST_SECONDS = 1;
export const MAX_TOAST_SECONDS = 60;

export const TOAST_DURATIONS_STORAGE_KEY = "nexclip.toastDurations.v1";
const TOAST_DURATIONS_LOCAL_EVENT = "nexclip-toast-durations-changed";

export const TOAST_DURATION_ITEMS = [
  { kind: "url", label: "网页链接", description: "普通 URL" },
  { kind: "netdisk", label: "网盘链接", description: "分享链接与提取码" },
  { kind: "color", label: "颜色代码", description: "HEX / RGB / HSL" },
  { kind: "local_folder", label: "本地文件夹", description: "目录路径" },
  { kind: "local_file", label: "本地文件", description: "文件路径" },
] as const;

export type ToastDurationKind = (typeof TOAST_DURATION_ITEMS)[number]["kind"];
export type ToastDurationsMap = Record<ToastDurationKind, number>;

export const DEFAULT_TOAST_DURATIONS: Readonly<ToastDurationsMap> = {
  url: DEFAULT_TOAST_SECONDS,
  netdisk: DEFAULT_TOAST_SECONDS,
  color: DEFAULT_TOAST_SECONDS,
  local_folder: DEFAULT_TOAST_SECONDS,
  local_file: DEFAULT_TOAST_SECONDS,
};

export function isToastDurationKind(kind: string): kind is ToastDurationKind {
  return TOAST_DURATION_ITEMS.some((item) => item.kind === kind);
}

export function clampToastSeconds(value: unknown): number {
  const numeric =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim()
        ? Number(value)
        : Number.NaN;
  if (!Number.isFinite(numeric)) return DEFAULT_TOAST_SECONDS;
  return Math.min(MAX_TOAST_SECONDS, Math.max(MIN_TOAST_SECONDS, Math.round(numeric)));
}

function normalizeDurations(value: unknown): ToastDurationsMap {
  const source =
    value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  if (!source) return { ...DEFAULT_TOAST_DURATIONS };

  // Older versions stored a duration per kind. Keep the URL value as the
  // shared setting and mirror it across kinds when reading or writing.
  const firstStoredItem = TOAST_DURATION_ITEMS.find((item) =>
    Object.prototype.hasOwnProperty.call(source, item.kind),
  );
  const sharedValue = clampToastSeconds(source.url ?? (firstStoredItem ? source[firstStoredItem.kind] : undefined));
  return Object.fromEntries(
    TOAST_DURATION_ITEMS.map((item) => [item.kind, sharedValue]),
  ) as ToastDurationsMap;
}

export function parseToastDurations(raw: string | null | undefined): ToastDurationsMap {
  if (!raw || !raw.trim()) return { ...DEFAULT_TOAST_DURATIONS };
  try {
    return normalizeDurations(JSON.parse(raw) as unknown);
  } catch {
    return { ...DEFAULT_TOAST_DURATIONS };
  }
}

export function readToastDurations(): ToastDurationsMap {
  try {
    return parseToastDurations(window.localStorage.getItem(TOAST_DURATIONS_STORAGE_KEY));
  } catch {
    return { ...DEFAULT_TOAST_DURATIONS };
  }
}

export function writeToastDurations(value: unknown): ToastDurationsMap {
  const next = normalizeDurations(value);
  try {
    window.localStorage.setItem(TOAST_DURATIONS_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Storage can be unavailable in restricted browser contexts; the in-memory event still syncs.
  }
  window.dispatchEvent(new CustomEvent(TOAST_DURATIONS_LOCAL_EVENT, { detail: next }));
  return next;
}

export function updateToastDuration(
  kind: ToastDurationKind,
  seconds: unknown,
): ToastDurationsMap {
  return writeToastDurations({
    ...readToastDurations(),
    [kind]: clampToastSeconds(seconds),
  });
}

export function toastDurationSeconds(
  kind: string,
  durations: ToastDurationsMap = readToastDurations(),
): number {
  return isToastDurationKind(kind) ? durations[kind] : DEFAULT_TOAST_SECONDS;
}

export function toastDurationMs(
  kind: string,
  durations: ToastDurationsMap = readToastDurations(),
): number {
  return toastDurationSeconds(kind, durations) * 1000;
}

export function subscribeToastDurations(
  listener: (durations: ToastDurationsMap) => void,
): () => void {
  const onStorage = (event: StorageEvent) => {
    if (event.key !== TOAST_DURATIONS_STORAGE_KEY && event.key !== null) return;
    listener(event.key === null || event.newValue == null
      ? { ...DEFAULT_TOAST_DURATIONS }
      : parseToastDurations(event.newValue));
  };
  const onLocal = (event: Event) => {
    const detail = (event as CustomEvent<unknown>).detail;
    listener(normalizeDurations(detail));
  };
  window.addEventListener("storage", onStorage);
  window.addEventListener(TOAST_DURATIONS_LOCAL_EVENT, onLocal);
  return () => {
    window.removeEventListener("storage", onStorage);
    window.removeEventListener(TOAST_DURATIONS_LOCAL_EVENT, onLocal);
  };
}
