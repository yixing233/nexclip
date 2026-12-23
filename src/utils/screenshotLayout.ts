import type { ScreenshotRect } from "../ipc/screenshot";

export interface LayoutSize {
  width: number;
  height: number;
}

export type LayoutRect = ScreenshotRect;

export interface ScreenshotLayoutInput {
  bounds: LayoutSize;
  selection: ScreenshotRect;
  actionSize: LayoutSize;
  annotationSize: LayoutSize;
  annotationPreferredWidth?: number;
}

export interface ScreenshotLayout {
  action: LayoutRect & { side: "right" | "left" };
  annotation: LayoutRect & {
    maxWidth: number;
    placement: "below" | "above";
    mode: "wrap" | "scroll";
  };
}

export const SCREENSHOT_LAYOUT = {
  gap: 8,
  margin: 8,
  minSelection: 4,
  actionRailWidth: 44,
  actionRailHeight: 341, // 9 个按钮、1 个分隔条，加间距和边框内边距
  actionPanelGap: 6,
  actionPanelMaxWidth: 260,
  annotationMaxWidth: 560,
  annotationNaturalWidth: 524, // 15 个按钮（含关闭）、4 个分隔条及间距
  annotationHeight: 40,
  annotationScrollBreakpoint: 489,
} as const;

const clamp = (value: number, min: number, max: number) => Math.min(Math.max(value, min), max);

const intersectionWidth = (left: number, right: number) => Math.max(0, right - left);

/**
 * 把选区约束在屏幕内。移动已有选区时会保留原尺寸，必要时反向平移。
 */
export function clampSelectionRect(
  rect: ScreenshotRect,
  bounds: LayoutSize,
  minSize: number = SCREENSHOT_LAYOUT.minSelection,
): ScreenshotRect {
  const boundWidth = Math.max(0, bounds.width);
  const boundHeight = Math.max(0, bounds.height);
  const minWidth = Math.min(Math.max(0, minSize), boundWidth);
  const minHeight = Math.min(Math.max(0, minSize), boundHeight);
  const width = clamp(rect.width, minWidth, boundWidth);
  const height = clamp(rect.height, minHeight, boundHeight);
  return {
    x: clamp(rect.x, 0, Math.max(0, boundWidth - width)),
    y: clamp(rect.y, 0, Math.max(0, boundHeight - height)),
    width,
    height,
  };
}

/** 拖角时固定对角，拖边时固定对边中点。两轴共用同一个缩放量，触边时保持比例。 */
export function resizeWithRatio(
  rect: ScreenshotRect, handle: string, dx: number, dy: number,
  ratio: number, bounds: LayoutSize,
): ScreenshotRect {
  const sx = handle.includes("w") ? -1 : handle.includes("e") ? 1 : 0;
  const sy = handle.includes("n") ? -1 : handle.includes("s") ? 1 : 0;
  const ax = rect.x + rect.width * (1 - sx) / 2;
  const ay = rect.y + rect.height * (1 - sy) / 2;
  const available = (anchor: number, direction: number, extent: number) =>
    direction < 0 ? anchor : direction > 0 ? extent - anchor : 2 * Math.min(anchor, extent - anchor);
  const maxWidth = Math.min(available(ax, sx, bounds.width), available(ay, sy, bounds.height) * ratio);
  const desired = !sy || (sx && Math.abs(dx) >= Math.abs(dy * ratio))
    ? rect.width + sx * dx : (rect.height + sy * dy) * ratio;
  const minimum = SCREENSHOT_LAYOUT.minSelection;
  const width = clamp(desired, Math.max(minimum, minimum * ratio), maxWidth);
  const height = width / ratio;
  return { x: ax - width * (1 - sx) / 2, y: ay - height * (1 - sy) / 2, width, height };
}

export function rectsOverlap(a: LayoutRect, b: LayoutRect): boolean {
  return a.x < b.x + b.width
    && a.x + a.width > b.x
    && a.y < b.y + b.height
    && a.y + a.height > b.y;
}

/** 尺寸标签和卡片优先贴近锚点，空间紧张时比较各个空隙实际遮挡的面积。 */
export function placeSizePanel(
  bounds: LayoutSize, size: LayoutSize, selection: LayoutRect,
  avoid: LayoutRect[], anchor = selection, preferred?: { x: number; y: number },
): LayoutRect {
  const { width, height } = size;
  const { margin, gap } = SCREENSHOT_LAYOUT;
  const maxX = Math.max(margin, bounds.width - margin - width);
  const maxY = Math.max(margin, bounds.height - margin - height);
  const x0 = clamp(preferred?.x ?? anchor.x, margin, maxX);
  const y0 = clamp(preferred?.y ?? anchor.y - height - gap, margin, maxY);
  const initial = { x: x0, y: y0, width, height };
  if (!rectsOverlap(initial, selection) && !rectsOverlap(initial, anchor) && !avoid.some((r) => rectsOverlap(initial, r))) {
    return initial;
  }

  const xs = new Set([x0, margin, maxX]);
  const ys = new Set([y0, margin, maxY]);
  for (const r of [selection, ...avoid, anchor]) {
    xs.add(clamp(r.x - width - gap, margin, maxX));
    xs.add(clamp(r.x + r.width + gap, margin, maxX));
    ys.add(clamp(r.y - height - gap, margin, maxY));
    ys.add(clamp(r.y + r.height + gap, margin, maxY));
  }
  let best = initial;
  let bestScore = Infinity;
  for (const x of xs) for (const y of ys) {
    const area = (r: LayoutRect) =>
      Math.max(0, Math.min(x + width, r.x + r.width) - Math.max(x, r.x)) *
      Math.max(0, Math.min(y + height, r.y + r.height) - Math.max(y, r.y));
    const controls = avoid.reduce((total, r) => total + area(r), 0);
    const distance = Math.hypot(x - x0, y - y0) / (bounds.width + bounds.height + height);
    // 可交互弹层优先避开触发按钮和选区；尺寸标签优先保持其他控件可用。
    const covered = area(selection);
    const priority = width * height * (avoid.length + 1);
    const score = (preferred
      ? (area(anchor) ? priority * 2 : 0) + (covered ? priority : 0)
      : (controls ? width * height : 0)) + covered + controls + distance;
    if (score < bestScore) {
      best = { x, y, width, height };
      bestScore = score;
    }
  }
  return best;
}

interface AnnotationInterval {
  left: number;
  right: number;
}

interface AnnotationPlacement {
  x: number;
  maxWidth: number;
  anchored: boolean;
}

const ANNOTATION_ANCHOR_MIN_WIDTH = 96;

function placeInInterval(
  interval: AnnotationInterval,
  anchorX: number,
  preferredWidth: number,
): AnnotationPlacement {
  const intervalWidth = intersectionWidth(interval.left, interval.right);
  if (anchorX >= interval.left && anchorX <= interval.right) {
    return {
      x: anchorX,
      maxWidth: Math.min(preferredWidth, Math.max(0, interval.right - anchorX)),
      anchored: true,
    };
  }
  if (anchorX < interval.left) {
    return {
      x: interval.left,
      maxWidth: Math.min(preferredWidth, intervalWidth),
      anchored: false,
    };
  }
  const width = Math.min(preferredWidth, intervalWidth);
  return {
    x: Math.max(interval.left, interval.right - width),
    maxWidth: width,
    anchored: false,
  };
}

function chooseAnnotationPlacement(
  intervals: AnnotationInterval[],
  anchorX: number,
  preferredWidth: number,
): AnnotationPlacement {
  const placements = intervals.map((interval) => placeInInterval(interval, anchorX, preferredWidth));
  const anchored = placements
    .filter((placement) => placement.anchored && placement.maxWidth >= ANNOTATION_ANCHOR_MIN_WIDTH)
    .sort((a, b) => b.maxWidth - a.maxWidth);
  if (anchored.length > 0) return anchored[0];
  return [...placements].sort((a, b) => b.maxWidth - a.maxWidth)[0]
    ?? { x: anchorX, maxWidth: 0, anchored: true };
}

/**
 * 计算选区外两块工具栏的位置。
 * 竖栏优先贴选区右侧且底边对齐选区底边，横栏优先从选区左边贴下方展开；
 * 冲突时把整块工具栏当障碍绕开。
 */
export function computeScreenshotLayout(input: ScreenshotLayoutInput): ScreenshotLayout {
  const bounds = {
    width: Math.max(0, input.bounds.width),
    height: Math.max(0, input.bounds.height),
  };
  const selection = clampSelectionRect(input.selection, bounds);
  const margin = SCREENSHOT_LAYOUT.margin;
  const gap = SCREENSHOT_LAYOUT.gap;
  const preferredWidth = Math.max(
    SCREENSHOT_LAYOUT.annotationScrollBreakpoint,
    input.annotationPreferredWidth ?? SCREENSHOT_LAYOUT.annotationMaxWidth,
  );

  const actionWidth = Math.max(0, input.actionSize.width);
  const actionHeight = Math.max(0, input.actionSize.height);
  const annotationHeight = Math.max(0, input.annotationSize.height);

  const rightX = selection.x + selection.width + gap;
  const leftX = selection.x - gap - actionWidth;
  const rightFits = rightX >= margin && rightX + actionWidth <= bounds.width - margin;
  const leftFits = leftX >= margin && leftX + actionWidth <= bounds.width - margin;

  let actionSide: "right" | "left";
  let actionX: number;
  if (rightFits) {
    actionSide = "right";
    actionX = rightX;
  } else if (leftFits) {
    actionSide = "left";
    actionX = leftX;
  } else {
    const rightSpace = Math.max(0, bounds.width - margin - rightX);
    const leftSpace = Math.max(0, selection.x - gap - margin);
    actionSide = rightSpace >= leftSpace ? "right" : "left";
    const maxActionX = Math.max(margin, bounds.width - margin - actionWidth);
    actionX = clamp(actionSide === "right" ? rightX : leftX, margin, maxActionX);
  }
  const maxActionY = Math.max(margin, bounds.height - margin - actionHeight);
  let bottomAlignedY = selection.y + selection.height - actionHeight;
  if (!rightFits && !leftFits) {
    const above = selection.y - gap - actionHeight;
    const below = selection.y + selection.height + gap;
    bottomAlignedY = above >= margin || (below > maxActionY && selection.y > bounds.height - below)
      ? above : below;
  }
  const actionY = clamp(bottomAlignedY, margin, maxActionY);
  const action: ScreenshotLayout["action"] = {
    x: actionX,
    y: actionY,
    width: actionWidth,
    height: actionHeight,
    side: actionSide,
  };

  const belowY = selection.y + selection.height + gap;
  const aboveY = selection.y - gap - annotationHeight;
  const belowFits = belowY >= margin && belowY + annotationHeight <= bounds.height - margin;
  const aboveFits = aboveY >= margin && aboveY + annotationHeight <= bounds.height - margin;
  const placement = belowFits || (!aboveFits && bounds.height - belowY >= selection.y - gap) ? "below" : "above";
  let annotationY: number;
  if (placement === "below") {
    annotationY = belowFits
      ? belowY
      : clamp(belowY, margin, Math.max(margin, bounds.height - margin - annotationHeight));
  } else {
    annotationY = aboveFits
      ? aboveY
      : clamp(aboveY, margin, Math.max(margin, bounds.height - margin - annotationHeight));
  }

  const fullWidth = intersectionWidth(margin, bounds.width - margin);
  const intervals: { left: number; right: number }[] = [];
  const actionAvoidTop = action.y - gap;
  const actionAvoidBottom = action.y + action.height + gap;
  const bandOverlapsAction = annotationY < actionAvoidBottom
    && annotationY + annotationHeight > actionAvoidTop;

  if (bandOverlapsAction) {
    const leftRight = Math.min(bounds.width - margin, action.x - gap);
    if (leftRight > margin) intervals.push({ left: margin, right: leftRight });
    const rightLeft = Math.max(margin, action.x + action.width + gap);
    if (rightLeft < bounds.width - margin) {
      intervals.push({ left: rightLeft, right: bounds.width - margin });
    }
  } else if (fullWidth > 0) {
    intervals.push({ left: margin, right: bounds.width - margin });
  }

  const chosenIntervals = intervals.length > 0
    ? intervals
    : [{ left: margin, right: Math.max(margin, bounds.width - margin) }];
  // 上下放不下时，允许横栏在左右空白处收窄并滚动。
  const sides = !belowFits && !aboveFits ? chosenIntervals.flatMap(({ left, right }) => [
    { left, right: Math.min(right, selection.x - gap) },
    { left: Math.max(left, selection.x + selection.width + gap), right },
  ]).filter(slot => slot.right - slot.left >= ANNOTATION_ANCHOR_MIN_WIDTH) : [];
  const placementResult = chooseAnnotationPlacement(sides.length ? sides : chosenIntervals, selection.x, preferredWidth);
  const maxWidth = placementResult.maxWidth;
  const occupiedWidth = maxWidth;
  const annotationX = placementResult.x;
  const mode: "wrap" | "scroll" = maxWidth < input.annotationSize.width ? "scroll" : "wrap";
  const annotation: ScreenshotLayout["annotation"] = {
    x: annotationX,
    y: annotationY,
    width: occupiedWidth,
    height: annotationHeight,
    maxWidth,
    placement,
    mode,
  };

  return { action, annotation };
}
