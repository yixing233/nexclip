import { useCallback, useEffect, useRef, useState } from "react";
import { emit } from "@tauri-apps/api/event";
import { subscribeEvent } from "../ipc/events";

export const PIN_OPACITY_MIN = 10;
export const PIN_OPACITY_STEP = 5;

export function usePinOpacity(pinId: string | null, selection: string[]) {
  const [opacity, setOpacity] = useState(100);
  const [showHint, setShowHint] = useState(false);
  const current = useRef(100);
  const timer = useRef<number>();

  const apply = useCallback((value: number) => {
    // 连续滚轮事件可能先于下一次渲染到达。
    current.current = Math.min(100, Math.max(PIN_OPACITY_MIN, value));
    setOpacity(current.current);
    setShowHint(true);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setShowHint(false), 1000);
  }, []);

  useEffect(() => () => window.clearTimeout(timer.current), []);
  useEffect(() => subscribeEvent<{ ids: string[]; value: number }>("pin:opacity", ({ payload }) => {
    if (pinId && payload.ids.includes(pinId)) apply(payload.value);
  }), [pinId, apply]);

  const changeOpacity = useCallback((next: number | ((value: number) => number)) => {
    apply(typeof next === "function" ? next(current.current) : next);
    if (!pinId || selection.length < 2 || !selection.includes(pinId)) return;
    // 当前窗口已同步更新，避免收到自己较早发出的值后回跳。
    const ids = selection.filter(id => id !== pinId);
    void emit("pin:opacity", { ids, value: current.current });
  }, [pinId, selection, apply]);

  return { opacity, showHint, changeOpacity };
}
