import {
  forwardRef, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState,
} from "react";
import type { ReactNode, RefObject } from "react";
import type { HistoryItem } from "../ipc/history";
import {
  buildHistoryLayout, findVirtualRange, restoreVirtualBookmark,
  type ScrollBookmark,
} from "../utils/historyView";

interface HistoryVirtualListProps {
  items: HistoryItem[];
  selectedId: number | null;
  listRef: RefObject<HTMLDivElement>;
  renderItem: (item: HistoryItem, index: number) => ReactNode;
  footer?: ReactNode;
  onContentChange?: () => void;
}

export interface HistoryVirtualListHandle {
  restoreBookmark: (bookmark: ScrollBookmark) => void;
}

interface MeasuredRowProps {
  itemId: number;
  index: number;
  top: number;
  onMeasure: (itemId: number, height: number) => void;
  children: ReactNode;
}

function MeasuredRow({ itemId, index, top, onMeasure, children }: MeasuredRowProps) {
  const contentRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const node = contentRef.current;
    if (!node) return;
    let lastHeight = 0;
    const measure = () => {
      const nextHeight = Math.ceil(node.getBoundingClientRect().height);
      if (nextHeight > 0 && nextHeight !== lastHeight) {
        lastHeight = nextHeight;
        onMeasure(itemId, nextHeight);
      }
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [itemId, onMeasure]);

  return (
    <div
      className="entry-virtual-row"
      data-virtual-index={index}
      style={{ position: "absolute", top, left: 0, right: 0 }}
    >
      <div ref={contentRef} className="entry-virtual-row-content">
        {children}
      </div>
    </div>
  );
}

export const HistoryVirtualList = forwardRef<HistoryVirtualListHandle, HistoryVirtualListProps>(
  function HistoryVirtualList({
    items, selectedId, listRef, renderItem, footer, onContentChange,
  }, ref) {
    const [layoutRevision, setLayoutRevision] = useState(0);
    const [viewport, setViewport] = useState({ width: 0, height: 0, scrollTop: 0 });
    const measurements = useRef(new Map<number, number>());
    const pendingMeasurements = useRef(new Map<number, number>());
    const measurementFrame = useRef<number | null>(null);
    const viewportFrame = useRef<number | null>(null);
    const layout = useMemo(
      () => buildHistoryLayout(items, measurements.current),
      [items, layoutRevision],
    );
    const layoutRef = useRef(layout);
    layoutRef.current = layout;

    const pendingRestore = useRef<ScrollBookmark | null>(null);
    const restoreVersion = useRef(0);
    const restoreFrames = useRef<number[]>([]);
    const renderedRange = useRef({ start: 0, end: 0 });

    const cancelRestoreFrames = useCallback(() => {
      restoreFrames.current.forEach((frame) => cancelAnimationFrame(frame));
      restoreFrames.current = [];
    }, []);

    const cancelPendingRestore = useCallback(() => {
      if (!pendingRestore.current) return;
      pendingRestore.current = null;
      restoreVersion.current++;
      cancelRestoreFrames();
    }, [cancelRestoreFrames]);

    useEffect(() => () => {
      cancelRestoreFrames();
      if (measurementFrame.current != null) {
        cancelAnimationFrame(measurementFrame.current);
        measurementFrame.current = null;
      }
      if (viewportFrame.current != null) {
        cancelAnimationFrame(viewportFrame.current);
        viewportFrame.current = null;
      }
      pendingMeasurements.current.clear();
      restoreVersion.current++;
    }, [cancelRestoreFrames]);

    const syncViewport = useCallback(() => {
      if (viewportFrame.current != null) return;
      viewportFrame.current = requestAnimationFrame(() => {
        viewportFrame.current = null;
        const element = listRef.current;
        if (!element) return;
        const width = element.clientWidth;
        const height = element.clientHeight;
        const scrollTop = element.scrollTop;
        const nextRange = findVirtualRange(layoutRef.current, scrollTop, height);
        const rangeChanged = nextRange.start !== renderedRange.current.start
          || nextRange.end !== renderedRange.current.end;
        setViewport((current) => {
          const dimensionsChanged = current.width !== width || current.height !== height;
          if (!dimensionsChanged && !rangeChanged) return current;
          return { width, height, scrollTop };
        });
      });
    }, [listRef]);

    useLayoutEffect(() => {
      const element = listRef.current;
      if (!element) return;
      syncViewport();
      element.addEventListener("scroll", syncViewport, { passive: true });
      // 首屏滚动锚点恢复期间若用户已经开始滚动，后续图片/文字高度测量
      // 不应再应用旧书签把列表拉回原位置。
      element.addEventListener("wheel", cancelPendingRestore, { passive: true });
      element.addEventListener("touchstart", cancelPendingRestore, { passive: true });
      element.addEventListener("pointerdown", cancelPendingRestore, { passive: true });
      const observer = new ResizeObserver(syncViewport);
      observer.observe(element);
      window.addEventListener("resize", syncViewport);
      return () => {
        element.removeEventListener("scroll", syncViewport);
        element.removeEventListener("wheel", cancelPendingRestore);
        element.removeEventListener("touchstart", cancelPendingRestore);
        element.removeEventListener("pointerdown", cancelPendingRestore);
        observer.disconnect();
        window.removeEventListener("resize", syncViewport);
      };
    }, [listRef, syncViewport, cancelPendingRestore]);

    const handleMeasure = useCallback((itemId: number, height: number) => {
      pendingMeasurements.current.set(itemId, height);
      if (measurementFrame.current != null) return;
      measurementFrame.current = requestAnimationFrame(() => {
        measurementFrame.current = null;
        const element = listRef.current;
        const currentLayout = layoutRef.current;
        let scrollCorrection = 0;
        let changed = false;
        for (const [id, measuredHeight] of pendingMeasurements.current) {
          const index = currentLayout.indexById.get(id);
          if (index == null) continue;
          const previousHeight = currentLayout.sizes[index];
          if (previousHeight === measuredHeight) continue;
          if (
            element &&
            currentLayout.starts[index] + previousHeight <= element.scrollTop
          ) {
            scrollCorrection += measuredHeight - previousHeight;
          }
          measurements.current.set(id, measuredHeight);
          changed = true;
        }
        pendingMeasurements.current.clear();
        if (!changed) return;
        if (element && scrollCorrection !== 0) {
          element.scrollTop = Math.max(0, element.scrollTop + scrollCorrection);
        }
        setLayoutRevision((value) => value + 1);
      });
    }, [listRef]);

    const applyBookmark = useCallback((bookmark: ScrollBookmark) => {
      const element = listRef.current;
      if (!element) return;
      restoreVirtualBookmark(element, layout, bookmark);
      const top = element.scrollTop;
      setViewport((current) => current.scrollTop === top ? current : { ...current, scrollTop: top });
    }, [layout, listRef]);

    useImperativeHandle(ref, () => ({
      restoreBookmark(bookmark: ScrollBookmark) {
        pendingRestore.current = bookmark;
        applyBookmark(bookmark);
        cancelRestoreFrames();
        const version = ++restoreVersion.current;
        const first = requestAnimationFrame(() => {
          const second = requestAnimationFrame(() => {
            if (restoreVersion.current !== version) return;
            applyBookmark(bookmark);
            pendingRestore.current = null;
          });
          restoreFrames.current.push(second);
        });
        restoreFrames.current = [first];
      },
    }), [applyBookmark, cancelRestoreFrames]);

    useLayoutEffect(() => {
      if (pendingRestore.current) applyBookmark(pendingRestore.current);
    }, [applyBookmark]);

    useLayoutEffect(() => {
      if (selectedId == null) return;
      const element = listRef.current;
      if (!element) return;
      const currentLayout = layoutRef.current;
      const index = currentLayout.indexById.get(selectedId);
      if (index == null) return;
      const start = currentLayout.starts[index];
      const end = start + currentLayout.sizes[index];
      const viewTop = element.scrollTop;
      const viewBottom = viewTop + element.clientHeight;
      if (start < viewTop) element.scrollTop = start;
      else if (end > viewBottom) element.scrollTop = Math.max(0, end - element.clientHeight);
      else return;
      setViewport((current) => ({ ...current, scrollTop: element.scrollTop }));
    }, [selectedId, listRef]);

    const range = useMemo(
      () => findVirtualRange(layout, viewport.scrollTop, viewport.height),
      [layout, viewport.height, viewport.scrollTop],
    );
    renderedRange.current = range;

    useLayoutEffect(() => {
      onContentChange?.();
    }, [layout.total, onContentChange]);

    const rows: ReactNode[] = [];
    for (let index = range.start; index < range.end; index += 1) {
      const item = items[index];
      if (!item) continue;
      rows.push(
        <MeasuredRow
          key={item.id}
          itemId={item.id}
          index={index}
          top={layout.starts[index]}
          onMeasure={handleMeasure}
        >
          {renderItem(item, index)}
        </MeasuredRow>,
      );
    }

    return (
      <>
        <div className="entry-virtual-spacer" style={{ height: layout.total }}>
          {rows}
        </div>
        {footer}
      </>
    );
  },
);
