export interface KeyEventLike {
  key: string;
  repeat?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  defaultPrevented?: boolean;
}

export type EntryCardKeyAction =
  | "none"
  | "prevent-only"
  | "select"
  | "toggle-check"
  | "select-and-paste";

export type DragHandleKeyAction = "none" | "prevent-only" | "copy-fallback";

export function resolveArrowSelection(
  itemIds: readonly number[],
  currentId: number | null,
  key: "ArrowDown" | "ArrowUp",
): number | null {
  if (itemIds.length === 0) return null;
  const idx = currentId == null ? -1 : itemIds.indexOf(currentId);
  const next =
    key === "ArrowDown"
      ? Math.min(itemIds.length - 1, idx < 0 ? 0 : idx + 1)
      : Math.max(0, idx <= 0 ? 0 : idx - 1);
  return itemIds[next] ?? null;
}

export function resolveEntryCardKeyAction(
  event: KeyEventLike,
  options: { batchMode: boolean; isSelfTarget: boolean },
): EntryCardKeyAction {
  if (!options.isSelfTarget) return "none";
  if (event.ctrlKey || event.metaKey || event.altKey) return "none";

  if (event.key === " ") {
    if (event.repeat) return "prevent-only";
    return options.batchMode ? "toggle-check" : "select";
  }

  if (event.key === "Enter") {
    if (event.repeat) return "prevent-only";
    return options.batchMode ? "toggle-check" : "select-and-paste";
  }

  return "none";
}

export function resolveDragHandleKeyAction(event: KeyEventLike): DragHandleKeyAction {
  if (event.ctrlKey || event.metaKey || event.altKey) return "none";
  if (event.key !== "Enter" && event.key !== " ") return "none";
  if (event.repeat) return "prevent-only";
  return "copy-fallback";
}

export function shouldWindowHandleEnterPaste(
  event: KeyEventLike,
  options: {
    batchMode: boolean;
    selectedId: number | null;
    isInteractiveTarget: boolean;
  },
): boolean {
  if (event.key !== "Enter") return false;
  if (event.defaultPrevented || event.repeat) return false;
  if (event.ctrlKey || event.metaKey || event.altKey) return false;
  if (options.batchMode || options.selectedId == null) return false;
  if (options.isInteractiveTarget) return false;
  return true;
}
