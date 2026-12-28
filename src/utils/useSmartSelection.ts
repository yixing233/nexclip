import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { cursorPosition } from "@tauri-apps/api/window";
import type { CaptureStartPayload, ScreenshotRect } from "../ipc/screenshot";
import { SCREENSHOT_LAYOUT } from "./screenshotLayout";

type Bounds = [number, number, number, number];
type Point = { x: number; y: number };
export type SmartSelection = { rect: ScreenshotRect; level: number; count: number };

export function inside(rect: ScreenshotRect, p: Point) {
  return p.x >= rect.x && p.x < rect.x + rect.width && p.y >= rect.y && p.y < rect.y + rect.height;
}

function localPath(frame: CaptureStartPayload, bounds: Bounds[], point?: Point) {
  const { monitorX, monitorY, monitorWidth, monitorHeight, scaleFactor: scale } = frame;
  const result: ScreenshotRect[] = [];
  for (const [left, top, right, bottom] of bounds) {
    const x = Math.max(0, left - monitorX);
    const y = Math.max(0, top - monitorY);
    const width = Math.min(monitorWidth, right - monitorX) - x;
    const height = Math.min(monitorHeight, bottom - monitorY) - y;
    if (Math.min(width, height) < SCREENSHOT_LAYOUT.minSelection * scale) continue;
    const rect = { x: x / scale, y: y / scale, width: width / scale, height: height / scale };
    const prev = result.at(-1);
    if ((!point || inside(rect, point)) && (!prev || prev.x !== rect.x || prev.y !== rect.y
        || prev.width !== rect.width || prev.height !== rect.height)) result.push(rect);
  }
  return result;
}

export function useSmartSelection(frame: CaptureStartPayload | null) {
  // 一次换算当前屏幕上按 Z 序排列的窗口。鼠标移动时无需等待 IPC。
  const windows = useMemo(() => frame ? localPath(frame, frame.windows.map(
    ({ x, y, width, height }) => [x, y, x + width, y + height])) : [], [frame]);
  const [hit, setHit] = useState<SmartSelection | null>(null);
  const path = useRef<ScreenshotRect[]>([]);
  const offset = useRef(0);
  const manual = useRef<Point | null>(null);
  const sequence = useRef(0);
  const timer = useRef<number | undefined>(undefined);
  const lastNative = useRef(-Infinity);

  const clear = useCallback(() => {
    sequence.current++;
    window.clearTimeout(timer.current);
    path.current = [];
    offset.current = 0;
    manual.current = null;
    lastNative.current = -Infinity;
    setHit(null);
  }, []);

  const show = useCallback(() => {
    const count = path.current.length;
    const level = Math.max(0, count - 1 - offset.current);
    setHit(count ? { rect: path.current[level], level, count } : null);
  }, []);

  const move = useCallback((point: Point) => {
    if (!frame) return;
    const anchor = manual.current;
    if (anchor && Math.hypot(point.x - anchor.x, point.y - anchor.y) < 4
        && hit && inside(hit.rect, point)) return;
    manual.current = null;
    offset.current = 0;
    const seq = ++sequence.current;
    window.clearTimeout(timer.current);
    const root = windows.find(r => inside(r, point));
    if (windows.length && root !== path.current[0]) {
      path.current = root ? [root] : [];
      show();
    } else if (path.current.length) {
      path.current = path.current.filter(r => inside(r, point));
      if (hit?.rect !== path.current.at(-1)) show();
    }
    if (windows.length && !root) return;
    let resolved = false;
    const probe = async (detailed: boolean) => {
      try {
        const result = await invoke<Bounds[] | null>("window_at_point", {
          x: Math.floor(frame.monitorX + point.x * frame.scaleFactor),
          y: Math.floor(frame.monitorY + point.y * frame.scaleFactor),
          revision: frame.revision, detailed,
        });
        if (sequence.current !== seq || resolved) return;
        if (detailed) resolved = true;
        const next = localPath(frame, result ?? [], point);
        if (root) {
          // 前台窗口在冻结后切换、移动或消失，不能让实时探测覆盖冻结时的窗口。
          const live = next[0];
          if (!live || live.x !== root.x || live.y !== root.y || live.width !== root.width
              || live.height !== root.height) return;
          next[0] = root;
        }
        if (!detailed && next.length && path.current.length && hit && inside(hit.rect, point)) return;
        path.current = next;
        show();
      } catch { /* 保留可用的系统窗口边界，手动拖动始终可用。 */ }
    };
    // 只有枚举失败时才在移动中发起原生查询。光标停稳后再查控件。
    const now = performance.now();
    if (!root && now - lastNative.current >= 40) {
      lastNative.current = now;
      void probe(false);
    }
    timer.current = window.setTimeout(() => void probe(true), 45);
  }, [frame, windows, hit, show]);

  const at = (point: Point): SmartSelection | undefined => {
    const root = windows.find(r => inside(r, point));
    if (hit && inside(hit.rect, point) && (!windows.length || root === path.current[0])) return hit;
    return root && { rect: root, level: 0, count: 1 };
  };

  const wheel = (point: Point, delta: number) => {
    if (!frame || !delta) return;
    if (!path.current.length) move(point);
    manual.current = point;
    offset.current = Math.max(0, Math.min(Math.max(1, path.current.length - 1),
      offset.current - Math.sign(delta)));
    show();
  };

  useEffect(() => {
    clear();
    if (!frame) return;
    // 覆盖窗出现后鼠标未移动也应有初始选区。只允许光标所在屏幕发起查询。
    const seq = sequence.current;
    void cursorPosition().then(({ x, y }) => {
      if (sequence.current !== seq || x < frame.monitorX || x >= frame.monitorX + frame.monitorWidth
          || y < frame.monitorY || y >= frame.monitorY + frame.monitorHeight) return;
      move({ x: (x - frame.monitorX) / frame.scaleFactor, y: (y - frame.monitorY) / frame.scaleFactor });
    }).catch(() => {});
    return clear;
    // 仅会话或框选状态变化时重新取鼠标位置。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [frame, clear]);

  return { hit: frame ? hit : null, at, move, wheel, clear };
}
