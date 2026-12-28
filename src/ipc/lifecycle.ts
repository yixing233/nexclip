import { invoke, isTauri } from "@tauri-apps/api/core";
import type { ScrollBookmark } from "../utils/historyView";

export interface MainViewState {
  search: string;
  category: string;
  selectedId: number | null;
  scroll: ScrollBookmark;
}

export interface MainSnapshot {
  visible: boolean;
  pinned: boolean;
  view: MainViewState;
}

export const defaultView: MainViewState = {
  search: "", category: "all", selectedId: null, scroll: { top: 0, count: 50 },
};

export function saveMainView(view: MainViewState) {
  if (isTauri()) void invoke("main_ui_save", { view }).catch(console.error);
}

export function mainUiReady(firstEntryY: number | null) {
  if (isTauri()) void invoke("main_ui_ready", { firstEntryY }).catch(console.error);
}
