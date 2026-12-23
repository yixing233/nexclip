import { cloneElement, useEffect, useRef, useState, type MouseEvent, type MouseEventHandler, type ReactElement } from "react";
import { Input, Modal } from "antd";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  assignPinToGroup,
  PIN_GROUP_STORAGE_KEY,
  readPinGroupState,
  type PinGroupState,
} from "../utils/pinGroups";

type PinContextMenuProps = {
  pinId: string;
  toolsVisible: boolean;
  shadowEnabled: boolean;
  opacity: number;
  editing: boolean;
  canUndo: boolean;
  currentSize: { width: number; height: number };
  originalSize: { width: number; height: number } | null;
  onAction: (key: string) => void;
  children: ReactElement<{ onContextMenu?: MouseEventHandler<HTMLDivElement> }>;
};

type PinContextMenuAction = {
  action: string;
  groupName?: string;
};

export default function PinContextMenu({
  pinId,
  toolsVisible,
  shadowEnabled,
  opacity,
  editing,
  canUndo,
  currentSize,
  originalSize,
  onAction,
  children,
}: PinContextMenuProps) {
  const onActionRef = useRef(onAction);
  const [groupState, setGroupState] = useState<PinGroupState>(() => readPinGroupState());
  const [createGroupOpen, setCreateGroupOpen] = useState(false);
  const [newGroupName, setNewGroupName] = useState("");

  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key === PIN_GROUP_STORAGE_KEY) setGroupState(readPinGroupState());
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  useEffect(() => {
    onActionRef.current = onAction;
  }, [onAction]);

  useEffect(() => {
    const un = listen<PinContextMenuAction>("pin:context-menu-action", ({ payload }) => {
      if (payload.action === "group:create") {
        setNewGroupName("");
        setCreateGroupOpen(true);
      } else if (payload.action === "group:none") {
        setGroupState(assignPinToGroup(pinId, ""));
      } else if (payload.action === "group:assign" && payload.groupName) {
        setGroupState(assignPinToGroup(pinId, payload.groupName));
      } else {
        onActionRef.current(payload.action);
      }
    });
    return () => { void un.then((unlisten) => unlisten()); };
  }, [pinId]);

  useEffect(() => {
    if (!createGroupOpen) return;
    const onDialogKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      setCreateGroupOpen(false);
    };
    window.addEventListener("keydown", onDialogKeyDown, true);
    return () => window.removeEventListener("keydown", onDialogKeyDown, true);
  }, [createGroupOpen]);

  const showContextMenu = (event: MouseEvent<HTMLDivElement>) => {
    children.props.onContextMenu?.(event);
    if (event.defaultPrevented) return;
    event.preventDefault();
    const currentGroup = groupState.assignments[pinId] ?? "";
    void invoke("pin_show_context_menu", {
      pinId,
      x: event.clientX,
      y: event.clientY,
      toolsVisible,
      shadowEnabled,
      opacity,
      editing,
      canUndo,
      currentWidth: currentSize.width,
      currentHeight: currentSize.height,
      originalWidth: originalSize?.width ?? null,
      originalHeight: originalSize?.height ?? null,
      groups: groupState.groups,
      currentGroup,
    }).catch((error) => {
      console.error("[贴图] 打开右键菜单失败", error);
    });
  };

  const saveNewGroup = () => {
    const name = newGroupName.trim();
    if (!name) return;
    setGroupState(assignPinToGroup(pinId, name));
    setCreateGroupOpen(false);
  };

  return (
    <>
      {cloneElement(children, { onContextMenu: showContextMenu })}
      <Modal
        title="新建分组"
        open={createGroupOpen}
        okText="移入分组"
        cancelText="取消"
        onOk={saveNewGroup}
        onCancel={() => setCreateGroupOpen(false)}
      >
        <Input
          autoFocus
          maxLength={40}
          value={newGroupName}
          placeholder="输入分组名称"
          onChange={(event) => setNewGroupName(event.target.value)}
          onPressEnter={saveNewGroup}
        />
      </Modal>
    </>
  );
}
