import type { IconName } from "../icons";

export const QUICK_ACTIONS = {
  copy: { label: "复制", icon: "copy" },
  edit: { label: "编辑文本", icon: "penLine" },
  remark: { label: "备注", icon: "stickyNote" },
  star: { label: "收藏", icon: "star" },
  paste: { label: "粘贴到目标", icon: "clipboardPaste" },
} satisfies Record<string, { label: string; icon: IconName }>;

export type QuickActionId = keyof typeof QUICK_ACTIONS;
export const DEFAULT_QUICK_ACTIONS = Object.keys(QUICK_ACTIONS) as QuickActionId[];
