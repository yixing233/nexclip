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
  actionRailHeight: 278,
  actionPanelGap: 6,
  actionPanelMaxWidth: 260,
  annotationMaxWidth: 560,
  annotationNaturalWidth: 507,
  annotationHeight: 40,
  annotationScrollBreakpoint: 520,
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

export function rectsOverlap(a: LayoutRect, b: LayoutRect): boolean {
  return a.x < b.x + b.width
    && a.x + a.width > b.x
    && a.y < b.y + b.height
    && a.y + a.height > b.y;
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
    const leftSpace = Math.max(0, leftX - margin);
    actionSide = rightSpace >= leftSpace ? "right" : "left";
    const maxActionX = Math.max(margin, bounds.width - margin - actionWidth);
    actionX = clamp(actionSide === "right" ? rightX : leftX, margin, maxActionX);
  }
  const maxActionY = Math.max(margin, bounds.height - margin - actionHeight);
  const bottomAlignedY = selection.y + selection.height - actionHeight;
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
  const placement: "below" | "above" = belowFits ? "below" : "above";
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
  const placementResult = chooseAnnotationPlacement(chosenIntervals, selection.x, preferredWidth);
  const maxWidth = placementResult.maxWidth;
  const occupiedWidth = maxWidth;
  const annotationX = placementResult.x;
  const mode: "wrap" | "scroll" = maxWidth < SCREENSHOT_LAYOUT.annotationScrollBreakpoint ? "scroll" : "wrap";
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
