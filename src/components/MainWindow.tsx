import { useEffect, useState } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { subscribeAsync } from "../ipc/events";
import { defaultView, type MainSnapshot } from "../ipc/lifecycle";
import ClipboardPopup from "../pages/ClipboardPopup";

export default function MainWindow() {
  const [snapshot, setSnapshot] = useState<MainSnapshot | null>(
    isTauri() ? null : { visible: true, pinned: false, view: defaultView },
  );
  useEffect(() => {
    if (!isTauri()) return;
    return subscribeAsync(async (active) => {
      const { listen } = await import("@tauri-apps/api/event");
      let version = 0;
      const reload = async () => {
        const request = ++version;
        const state = await invoke<MainSnapshot>("main_ui_state");
        if (active() && request === version) setSnapshot(state);
      };
      const stop = await listen<boolean>("main-visibility", ({ payload }) => {
        if (!active()) return;
        if (payload) void reload().catch(console.error);
        else {
          ++version;
          setSnapshot((state) => state ? { ...state, visible: false } : null);
        }
      });
      try { await reload(); } catch (error) { console.error(error); }
      return stop;
    });
  }, []);

  // Unmounting releases rows, decoded images, preview portals, subscriptions and timers.
  return snapshot?.visible
    ? <ClipboardPopup initialView={snapshot.view} initialPinned={snapshot.pinned} /> : null;
}
