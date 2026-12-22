import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Input, Button, Empty, Tooltip, message, Popconfirm, Modal, Dropdown, Select } from "antd";
import type { MenuProps } from "antd";
import { Icon } from "../icons";
import { FileTypeIcon } from "../components/FileTypeIcon";
import {
  chatQuery, chatClear, syncSendText, syncSendFile, pickImages, pickFiles, saveChatImage,
  openInExplorer, transferFilesQuery, downloadTransferFile,
  syncPendingFileOffers, syncRespondFileOffer, syncCancelFileTransfer,
  type TransferFile, type ChatMessage, type TransferProgress, type FileOffer,
} from "../ipc/chat";
import { copyItem, pasteItem, historyDelete, historyImagePath } from "../ipc/history";
import { HistoryImage } from "../components/HistoryImage";
import {
  devicesCached, formatBytes, lastSeenText, syncDevicesRefresh, type DeviceInfo,
} from "../ipc/settings";
import { subscribeAsync, subscribeEvent } from "../ipc/events";
import "./TransferChat.css";

// File transfers are cached separately from clipboard history.
type FileMsg = TransferFile;

// ClipboardPopup 在切换分类或弹窗隐藏时会卸载互传页；模块内存保留草稿和选择，
// 不把可能敏感的草稿写入磁盘。
const persistedComposer = {
  draft: "",
  selectedIds: new Set<string>(),
  allDevices: false,
};

type TransferStatus = "queued" | "waiting" | "uploading" | "receiving" | "success" | "error" | "cancelled";
type TransferDirection = "send" | "receive";

interface TransferTask {
  id: string;
  direction: TransferDirection;
  offerId?: string;
  fileId?: string;
  filePath: string;
  fileName: string;
  size: number | null;
  inlineBase64?: string;
  targetDeviceIds: string[];
  status: TransferStatus;
  sentBytes: number;
  totalBytes: number | null;
  percent: number;
  progressKnown?: boolean;
  bytesPerSecond?: number;
  error?: string;
  completedAt?: number;
}

interface PastedImage {
  name: string;
  size: number;
  previewUrl: string;
  base64: string | null;
}

type TransferPatch = Partial<TransferTask> | ((task: TransferTask) => Partial<TransferTask>);

const MAX_PASTED_IMAGE_BYTES = 10 * 1024 * 1024;
const SUCCESS_VISIBLE_MS = 2400;

const pad2 = (n: number) => String(n).padStart(2, "0");
/// 时:分:秒
function formatHms(ts: number): string {
  const d = new Date(ts);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}
/// 同一天判定用的日期键
function dayKey(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}
/// 日期分隔文案:今天 / 昨天 / 月日 / 年月日
function formatDayLabel(ts: number): string {
  const d = new Date(ts);
  const now = new Date();
  const dayStart = (x: Date) =>
    new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diffDays = Math.round((dayStart(now) - dayStart(d)) / 86_400_000);
  if (diffDays === 0) return "今天";
  if (diffDays === 1) return "昨天";
  if (d.getFullYear() === now.getFullYear()) {
    return `${d.getMonth() + 1}月${d.getDate()}日`;
  }
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`;
}

function transferFileTimestamp(file: FileMsg): number {
  const createdAt = file.createdAt ? Date.parse(file.createdAt) : NaN;
  if (Number.isFinite(createdAt)) return createdAt;
  return Number.isFinite(file.receivedAt) ? file.receivedAt : 0;
}

function formatTransferFileTime(file: FileMsg): string {
  const timestamp = transferFileTimestamp(file);
  if (!timestamp) return "时间未知";
  return `${formatDayLabel(timestamp)} ${formatHms(timestamp)}`;
}

function isLocalTransferPath(path: string): boolean {
  const value = path.trim();
  return !!value && !/^https?:\/\//i.test(value);
}

function localTransferPath(file: FileMsg, savedPaths: Record<string, string>): string {
  const saved = savedPaths[file.fileId]?.trim() ?? "";
  if (isLocalTransferPath(saved)) return saved;
  const fallback = file.downloadUrl?.trim() ?? "";
  return isLocalTransferPath(fallback) ? fallback : "";
}

function fileNameFromPath(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path;
}

function makeTransferId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `transfer-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function receiveTaskId(offerId: string): string {
  return `receive:${offerId}`;
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, value));
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function rememberSelection(ids: Set<string>, allDevices: boolean) {
  persistedComposer.selectedIds = new Set(ids);
  persistedComposer.allDevices = allDevices;
}

function mimeExtension(mime: string): string {
  switch (mime.toLowerCase()) {
    case "image/jpeg": return "jpg";
    case "image/webp": return "webp";
    case "image/gif": return "gif";
    case "image/bmp": return "bmp";
    case "image/svg+xml": return "svg";
    default: return "png";
  }
}

function pastedImageName(file: File): string {
  const raw = (file.name || "").trim();
  if (raw && /\.[a-z0-9]{2,5}$/i.test(raw)) return raw;
  const d = new Date();
  const stamp = `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;
  return `clipboard-${stamp}.${mimeExtension(file.type)}`;
}

function clipboardImage(data: DataTransfer | null): File | null {
  if (!data) return null;
  for (const item of Array.from(data.items ?? [])) {
    if (item.kind === "file" && item.type.startsWith("image/")) {
      const file = item.getAsFile();
      if (file && file.size > 0) return file;
    }
  }
  for (const file of Array.from(data.files ?? [])) {
    if (file.type.startsWith("image/") && file.size > 0) return file;
  }
  return null;
}

function readAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error ?? new Error("读取图片失败"));
    reader.onload = () => {
      const value = typeof reader.result === "string" ? reader.result : "";
      const comma = value.indexOf(",");
      if (comma < 0 || !value.slice(comma + 1)) {
        reject(new Error("图片数据无效"));
        return;
      }
      resolve(value.slice(comma + 1));
    };
    reader.readAsDataURL(file);
  });
}

export default function TransferChat() {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [fileMsgs, setFileMsgs] = useState<FileMsg[]>([]);
  const [devices, setDevices] = useState<DeviceInfo[]>([]);
  const [selected, setSelected] = useState<Set<string>>(
    () => new Set(persistedComposer.selectedIds),
  );
  const [allDevices, setAllDevices] = useState(persistedComposer.allDevices);
  const [draft, setDraftState] = useState(persistedComposer.draft);
  const [textSending, setTextSending] = useState(false);
  const [refreshingDevices, setRefreshingDevices] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [downloading, setDownloading] = useState<Set<string>>(new Set());
  const [savedPath, setSavedPath] = useState<Record<string, string>>({});
  const [tasks, setTasks] = useState<TransferTask[]>([]);
  const [pastedImage, setPastedImage] = useState<PastedImage | null>(null);
  const [dockHeight, setDockHeight] = useState(68);
  const [fileModalOpen, setFileModalOpen] = useState(false);
  const [fileModalPaths, setFileModalPaths] = useState<string[]>([]);
  const [fileModalTargetId, setFileModalTargetId] = useState<string | null>(null);
  const [pendingOffers, setPendingOffers] = useState<FileOffer[]>([]);
  const [offerBusyId, setOfferBusyId] = useState<string | null>(null);
  const autoSaveStartedRef = useRef<Set<string>>(new Set());

  const deviceBarRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const dockRef = useRef<HTMLDivElement>(null);
  // 是否跟随到底部:用户上滑查看历史后不再强制拉回
  const stickToBottom = useRef(true);
  const textSendingRef = useRef(false);
  const refreshVersion = useRef(0);
  const mountedRef = useRef(true);
  const refreshingDevicesRef = useRef(false);
  const tasksRef = useRef<TransferTask[]>([]);
  const pumpRef = useRef(false);
  const processQueueRef = useRef<() => void>(() => {});
  const openFileTransferModalWithPathsRef = useRef<(paths: string[]) => void>(() => {});
  const previewUrlRef = useRef<string | null>(null);
  const pasteVersionRef = useRef(0);

  const targetIds = useMemo(() => {
    if (allDevices) return [] as string[];
    const known = new Set(devices.map((device) => device.id).filter((id): id is string => !!id));
    return Array.from(selected).filter((id) => known.has(id));
  }, [allDevices, devices, selected]);
  const hasTarget = allDevices || targetIds.length > 0;
  const allDevicesRef = useRef(allDevices);
  const targetIdsRef = useRef(targetIds);
  const hasTargetRef = useRef(hasTarget);
  allDevicesRef.current = allDevices;
  targetIdsRef.current = targetIds;
  hasTargetRef.current = hasTarget;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      pasteVersionRef.current += 1;
      if (previewUrlRef.current) {
        URL.revokeObjectURL(previewUrlRef.current);
        previewUrlRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    let disposed = false;
    const applyOffers = (offers: FileOffer[]) => {
      const now = Date.now();
      const active = offers.filter((offer) => {
        if (!offer.expiresAt) return true;
        const expires = Date.parse(offer.expiresAt);
        return !Number.isFinite(expires) || expires > now;
      });
      if (!disposed) setPendingOffers(active);
    };
    void syncPendingFileOffers().then(applyOffers).catch((error) => {
      console.warn("读取待确认文件请求失败", error);
    });
    const stop = subscribeEvent<FileOffer>("file-transfer-offer", (event) => {
      if (!event.payload?.offerId) return;
      setPendingOffers((previous) => [
        event.payload,
        ...previous.filter((offer) => offer.offerId !== event.payload.offerId),
      ]);
    });
    const timer = window.setInterval(() => {
      void syncPendingFileOffers().then(applyOffers).catch(() => undefined);
    }, 5000);
    return () => {
      disposed = true;
      stop();
      window.clearInterval(timer);
    };
  }, []);

  const setDraft = useCallback((value: string) => {
    persistedComposer.draft = value;
    setDraftState(value);
  }, []);

  const currentTargets = useCallback((): string[] | null => {
    if (allDevicesRef.current) return [];
    const ids = targetIdsRef.current;
    return ids.length > 0 ? [...ids] : null;
  }, []);

  const commitTasks = useCallback((next: TransferTask[]) => {
    tasksRef.current = next;
    if (mountedRef.current) setTasks(next);
  }, []);

  const updateTask = useCallback((id: string, patch: TransferPatch) => {
    const next = tasksRef.current.map((task) => {
      if (task.id !== id) return task;
      const change = typeof patch === "function" ? patch(task) : patch;
      return { ...task, ...change };
    });
    tasksRef.current = next;
    if (mountedRef.current) setTasks(next);
  }, []);

  const saveTransferFile = useCallback(async (
    fileId: string,
    fileName: string,
    quietCancel = false,
  ) => {
    setDownloading((previous) => new Set(previous).add(fileId));
    try {
      const path = await downloadTransferFile(fileId, fileName);
      setSavedPath((previous) => ({ ...previous, [fileId]: path }));
      setFileMsgs((previous) => previous.map((item) =>
        item.fileId === fileId ? { ...item, downloadUrl: path } : item,
      ));
      void message.success(`已保存到 ${path}`);
    } catch (error) {
      const detail = errorText(error);
      if (!(quietCancel && detail.includes("取消保存"))) {
        void message.error(`保存失败: ${detail}`);
      }
    } finally {
      setDownloading((previous) => {
        const next = new Set(previous);
        next.delete(fileId);
        return next;
      });
    }
  }, []);

  const markReceivedFile = useCallback((file: TransferFile) => {
    const offerId = typeof file.offerId === "string" ? file.offerId.trim() : "";
    const fileId = typeof file.fileId === "string" ? file.fileId.trim() : "";
    const matches = (task: TransferTask) =>
      task.direction === "receive" &&
      task.status !== "success" &&
      ((!!offerId && task.offerId === offerId) || (!!fileId && task.fileId === fileId));
    if (!tasksRef.current.some(matches)) return;
    const finalSize = Number.isFinite(file.size) ? Math.max(0, file.size) : 0;
    const completedAt = Date.now();
    commitTasks(tasksRef.current.map((task): TransferTask => {
      if (!matches(task)) return task;
      const totalBytes =
        task.totalBytes != null && task.totalBytes > 0
          ? task.totalBytes
          : finalSize > 0
            ? finalSize
            : task.totalBytes;
      const sentBytes = finalSize > 0 ? finalSize : totalBytes ?? 0;
      return {
        ...task,
        status: "success",
        sentBytes,
        totalBytes,
        percent: 100,
        progressKnown: true,
        error: undefined,
        completedAt,
      };
    }));
    if (offerId && !file.isFromSelf && !autoSaveStartedRef.current.has(file.fileId)) {
      autoSaveStartedRef.current.add(file.fileId);
      if (autoSaveStartedRef.current.size > 128) {
        const oldest = autoSaveStartedRef.current.values().next().value;
        if (oldest) autoSaveStartedRef.current.delete(oldest);
      }
      void saveTransferFile(file.fileId, file.fileName, true);
    }
  }, [commitTasks, saveTransferFile]);

  const applyTransferProgress = useCallback((progress: TransferProgress) => {
    if (!progress) return;
    const transferId = typeof progress.transferId === "string" ? progress.transferId.trim() : "";
    const progressOfferId = typeof progress.offerId === "string" ? progress.offerId.trim() : "";
    const progressFileId = typeof progress.fileId === "string" ? progress.fileId.trim() : "";
    const progressFileName = typeof progress.fileName === "string" ? progress.fileName.trim() : "";
    const receiveCandidates = tasksRef.current.filter((task) => {
      if (task.direction !== "receive") return false;
      if (task.status !== "receiving" && task.status !== "error") return false;
      if (progressOfferId && task.offerId === progressOfferId) return true;
      if (progressFileId && task.fileId === progressFileId) return true;
      return !!transferId
        && (task.id === transferId || task.offerId === transferId || task.fileId === transferId);
    });
    let receiveTask =
      receiveCandidates.find((task) => task.status === "receiving") ?? receiveCandidates[0];
    if (!receiveTask && progress.direction === "receive" && progressFileName) {
      const byName = tasksRef.current.filter((task) =>
        task.direction === "receive"
        && (task.status === "receiving" || task.status === "error")
        && task.fileName === progressFileName);
      if (byName.length === 1) receiveTask = byName[0];
    }

    if (progress.direction === "receive" || receiveTask) {
      if (!receiveTask) return;
      const received =
        typeof progress.receivedBytes === "number" && Number.isFinite(progress.receivedBytes)
          ? progress.receivedBytes
          : typeof progress.sentBytes === "number" && Number.isFinite(progress.sentBytes)
            ? progress.sentBytes
            : receiveTask.sentBytes;
      const totalBytes =
        typeof progress.totalBytes === "number"
        && Number.isFinite(progress.totalBytes)
        && progress.totalBytes > 0
          ? progress.totalBytes
          : receiveTask.totalBytes ?? receiveTask.size ?? null;
      const fallbackPercent =
        totalBytes != null && totalBytes > 0
          ? (received / totalBytes) * 100
          : receiveTask.percent;
      const percent =
        typeof progress.percent === "number" && Number.isFinite(progress.percent)
          ? clampPercent(progress.percent)
          : clampPercent(fallbackPercent);
      const errorMessage = typeof progress.error === "string" ? progress.error.trim() : "";
      if (progress.status === "error" || errorMessage) {
        updateTask(receiveTask.id, {
          status: "error",
          sentBytes: received,
          totalBytes,
          percent,
          progressKnown: true,
          error: errorMessage || "接收失败",
          completedAt: undefined,
        });
        return;
      }
      if (progress.status === "cancelled") {
        updateTask(receiveTask.id, {
          status: "cancelled",
          sentBytes: received,
          totalBytes,
          percent,
          progressKnown: true,
          error: undefined,
          completedAt: Date.now(),
        });
        return;
      }
      if (progress.status === "success" || progress.status === "completed") {
        const completedBytes = totalBytes != null && totalBytes > 0 ? totalBytes : received;
        updateTask(receiveTask.id, {
          status: "success",
          sentBytes: completedBytes,
          totalBytes,
          percent: 100,
          progressKnown: true,
          bytesPerSecond: progress.bytesPerSecond,
          error: undefined,
          completedAt: Date.now(),
        });
        return;
      }
      updateTask(receiveTask.id, {
        status: "receiving",
        sentBytes: received,
        totalBytes,
        percent,
        progressKnown: true,
        bytesPerSecond: progress.bytesPerSecond,
        error: undefined,
      });
      return;
    }

    if (!transferId) return;
    const sendTask = tasksRef.current.find((task) =>
      task.id === transferId && task.direction === "send");
    if (
      !sendTask
      || (sendTask.status !== "uploading"
        && sendTask.status !== "waiting"
        && sendTask.status !== "queued")
    ) return;
    updateTask(transferId, (task) => {
      if (
        task.direction !== "send"
        || (task.status !== "uploading" && task.status !== "waiting" && task.status !== "queued")
      ) return {};
      return {
        status: "uploading",
        sentBytes: progress.sentBytes,
        totalBytes: progress.totalBytes,
        percent: clampPercent(progress.percent),
        bytesPerSecond: progress.bytesPerSecond,
      };
    });
  }, [updateTask]);

  const upsertReceiveTask = useCallback((offer: FileOffer) => {
    const id = receiveTaskId(offer.offerId);
    const totalBytes = Number.isFinite(offer.size) ? Math.max(0, offer.size) : 0;
    const nextTask: TransferTask = {
      id,
      direction: "receive",
      offerId: offer.offerId,
      fileId: offer.fileId?.trim() || offer.offerId,
      filePath: "",
      fileName: offer.fileName,
      size: totalBytes,
      targetDeviceIds: [],
      status: "receiving",
      sentBytes: 0,
      totalBytes,
      percent: 0,
      progressKnown: false,
    };
    const index = tasksRef.current.findIndex((task) => task.id === id);
    if (index < 0) {
      commitTasks([...tasksRef.current, nextTask]);
      return;
    }
    const next = tasksRef.current.slice();
    next[index] = nextTask;
    commitTasks(next);
  }, [commitTasks]);

  const applyDevices = useCallback((list: DeviceInfo[], pruneSelection: boolean) => {
    const remote = list.filter((device) => !!device.id && !device.isCurrent);
    setDevices(remote);
    if (!pruneSelection) return;
    setSelected((previous) => {
      if (previous.size === 0) return previous;
      const valid = new Set(remote.map((device) => device.id!));
      const next = new Set(Array.from(previous).filter((id) => valid.has(id)));
      if (next.size === previous.size) return previous;
      persistedComposer.selectedIds = new Set(next);
      return next;
    });
  }, []);

  const refreshDevices = useCallback(async (manual = false) => {
    if (refreshingDevicesRef.current) return;
    refreshingDevicesRef.current = true;
    if (mountedRef.current) setRefreshingDevices(true);
    try {
      await syncDevicesRefresh();
      const list = await devicesCached();
      if (mountedRef.current) applyDevices(list, true);
    } catch (error) {
      if (manual) void message.error(`刷新设备失败: ${errorText(error)}`);
    } finally {
      refreshingDevicesRef.current = false;
      if (mountedRef.current) setRefreshingDevices(false);
    }
  }, [applyDevices]);

  const refresh = useCallback(async () => {
    const version = ++refreshVersion.current;
    const list = await chatQuery(200);
    if (version !== refreshVersion.current) return;
    // 防御性排序:按时间正序渲染,最新消息永远在底部
    list.sort((a, b) => a.createdAt - b.createdAt);
    setMessages(list);
  }, []);

  // 进入互传页 / 新消息到达:滚动到最底部
  const scrollToBottom = useCallback(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, []);
  const maybeScrollToBottom = useCallback(() => {
    if (stickToBottom.current) scrollToBottom();
  }, [scrollToBottom]);

  const processQueue = useCallback(async () => {
    if (pumpRef.current) return;
    pumpRef.current = true;
    try {
      for (;;) {
        const task = tasksRef.current.find((item) =>
          item.direction === "send" && item.status === "queued");
        if (!task) break;
        updateTask(task.id, {
          status: "waiting",
          sentBytes: 0,
          percent: 0,
          error: undefined,
        });
        try {
          const result = await syncSendFile(task.filePath, task.targetDeviceIds, {
            transferId: task.id,
            inlineBase64: task.inlineBase64,
            inlineFileName: task.inlineBase64 ? task.fileName : undefined,
          });
          updateTask(task.id, (current) => {
            const finalSize = result.size > 0 ? result.size : current.totalBytes ?? current.size ?? 0;
            return {
              status: "success",
              sentBytes: finalSize,
              totalBytes: finalSize || null,
              percent: 100,
              inlineBase64: undefined,
              error: undefined,
              completedAt: Date.now(),
            };
          });
        } catch (error) {
          const detail = errorText(error);
          const alreadyCancelled = tasksRef.current.find((item) => item.id === task.id)?.status === "cancelled";
          updateTask(task.id, alreadyCancelled || detail.includes("取消")
            ? { status: "cancelled", error: undefined, completedAt: Date.now() }
            : { status: "error", error: detail });
        }
      }
    } finally {
      pumpRef.current = false;
      if (tasksRef.current.some((item) => item.status === "queued")) {
        window.setTimeout(() => processQueueRef.current(), 0);
      }
    }
  }, [updateTask]);
  processQueueRef.current = () => { void processQueue(); };

  // 成功项短暂停留后收起；文件历史继续在模态框的传输记录中保留。
  useEffect(() => {
    const completed = tasks.filter((task) => task.status === "success" && task.completedAt != null);
    if (completed.length === 0) return;
    const nextExpiry = Math.min(...completed.map((task) => task.completedAt! + SUCCESS_VISIBLE_MS));
    const timer = window.setTimeout(() => {
      commitTasks(tasksRef.current.filter((task) =>
        !(task.status === "success" && task.completedAt != null && task.completedAt <= nextExpiry)));
    }, Math.max(0, nextExpiry - Date.now()));
    return () => window.clearTimeout(timer);
  }, [commitTasks, tasks]);

  const enqueueFilePaths = useCallback((paths: string[], targetOverride?: string[] | null): string[] => {
    const cleanPaths = paths.filter((path) => !!path && path.trim().length > 0);
    if (cleanPaths.length === 0) return [];
    const targets = targetOverride === undefined ? currentTargets() : targetOverride;
    if (!targets) {
      void message.warning("请先选择接收设备，或明确选择“所有设备”");
      return [];
    }
    const additions: TransferTask[] = cleanPaths.map((path) => ({
      id: makeTransferId(),
      direction: "send",
      filePath: path,
      fileName: fileNameFromPath(path),
      size: null,
      targetDeviceIds: [...targets],
      status: "queued",
      sentBytes: 0,
      totalBytes: null,
      percent: 0,
    }));
    commitTasks([...tasksRef.current, ...additions]);
    setFileModalOpen(true);
    processQueueRef.current();
    return additions.map((task) => task.id);
  }, [commitTasks, currentTargets]);
  const enqueueFilePathsRef = useRef(enqueueFilePaths);
  enqueueFilePathsRef.current = enqueueFilePaths;

  const retryTask = (id: string) => {
    const task = tasksRef.current.find((item) => item.id === id);
    if (!task || task.direction !== "send" || task.status !== "error") return;
    updateTask(id, {
      status: "queued",
      sentBytes: 0,
      totalBytes: task.inlineBase64 ? task.size : null,
      percent: 0,
      error: undefined,
    });
    processQueueRef.current();
  };

  const dismissTask = (id: string) => {
    if (tasksRef.current.some((item) =>
      item.id === id
      && (item.status === "waiting" || item.status === "uploading" || item.status === "receiving"),
    )) return;
    commitTasks(tasksRef.current.filter((item) => item.id !== id));
  };

  const cancelTask = async (task: TransferTask) => {
    const active = task.status === "queued"
      || task.status === "waiting"
      || task.status === "uploading"
      || task.status === "receiving";
    if (!active) return;
    updateTask(task.id, { status: "cancelled", error: undefined, completedAt: Date.now() });
    try {
      await syncCancelFileTransfer(task.id);
    } catch (error) {
      updateTask(task.id, {
        status: "cancelled",
        error: "取消请求失败: " + errorText(error),
        completedAt: Date.now(),
      });
    }
  };

  // 仅在设备栏溢出时转换纵向滚轮，触控板横滑和缩放交给 WebView。
  useEffect(() => {
    const bar = deviceBarRef.current;
    if (!bar) return;
    const onWheel = (event: WheelEvent) => {
      if (event.ctrlKey || event.shiftKey || Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
      if (bar.scrollWidth <= bar.clientWidth) return;
      event.preventDefault();
      const step = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16
        : event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? bar.clientWidth : 1;
      bar.scrollLeft += event.deltaY * step;
    };
    bar.addEventListener("wheel", onWheel, { passive: false });
    return () => bar.removeEventListener("wheel", onWheel);
  }, []);

  // 首次进入与在线状态刷新；设备事件和定时刷新同步更新状态。
  useEffect(() => {
    let disposed = false;
    let fileVersion = 0;
    void refresh().catch(console.error);
    const refreshFiles = () => {
      const version = ++fileVersion;
      void transferFilesQuery().then((files) => {
        if (!disposed && version === fileVersion) setFileMsgs(files);
      }).catch(console.error);
    };
    refreshFiles();
    void devicesCached().then((list) => {
      if (!disposed) applyDevices(list, false);
    }).catch(console.error);
    void refreshDevices(false);

    // 实时事件:新文本消息 + 文件互传推送/删除 + 设备在线状态 + 收发进度
    const stops = [
      subscribeEvent("clipboard-changed", () => { void refresh().catch(console.error); }),
      subscribeEvent<TransferFile>("file-transferred", (event) => {
        refreshFiles();
        if (event.payload) markReceivedFile(event.payload);
      }),
      subscribeEvent("file-deleted", refreshFiles),
      subscribeEvent<DeviceInfo[]>("devices-changed", (event) => {
        if (Array.isArray(event.payload)) applyDevices(event.payload, true);
        else void refreshDevices(false);
      }),
      subscribeEvent<string>("sync-state", (event) => {
        if (event.payload === "connected") void refreshDevices(false);
      }),
      subscribeEvent<TransferProgress>("transfer-progress", (event) => {
        applyTransferProgress(event.payload);
      }),
      subscribeEvent<{ offerId?: string; action?: string }>("file-transfer-responded", (event) => {
        const offerId = event.payload?.offerId;
        if (!offerId) return;
        if (event.payload?.action?.toLowerCase() === "cancelled") {
          updateTask(receiveTaskId(offerId), {
            status: "cancelled",
            error: undefined,
            completedAt: Date.now(),
          });
          setPendingOffers((previous) => previous.filter((offer) => offer.offerId !== offerId));
        }
      }),
    ];
    const timer = window.setInterval(() => { void refreshDevices(false); }, 30_000);
    return () => {
      disposed = true;
      refreshVersion.current++;
      fileVersion++;
      stops.forEach((stop) => stop());
      window.clearInterval(timer);
    };
  }, [applyDevices, applyTransferProgress, markReceivedFile, refresh, refreshDevices, updateTask]);

  useEffect(() => {
    const el = dockRef.current;
    if (!el) return;
    const observer = new ResizeObserver((entries) => {
      const height = Math.ceil(entries[0]?.contentRect.height ?? 0);
      if (height > 0) setDockHeight(height);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    maybeScrollToBottom();
    // 图片解码/布局完成后高度会变,多补几次直到稳定
    const timers = [50, 150, 300, 600].map((ms) =>
      window.setTimeout(maybeScrollToBottom, ms),
    );
    return () => timers.forEach((t) => window.clearTimeout(t));
  }, [messages, maybeScrollToBottom]);

  useEffect(() => {
    if (stickToBottom.current) scrollToBottom();
  }, [dockHeight, scrollToBottom]);

  const toggleAllDevices = () => {
    const next = !allDevices;
    const nextSelected = next ? new Set<string>() : selected;
    rememberSelection(nextSelected, next);
    setAllDevices(next);
    setSelected(nextSelected);
  };

  const toggleDevice = (id: string) => {
    if (!id) return;
    if (allDevices) {
      const next = new Set<string>([id]);
      rememberSelection(next, false);
      setAllDevices(false);
      setSelected(next);
      return;
    }
    setSelected((previous) => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      rememberSelection(next, false);
      return next;
    });
  };

  // 仅清空本机聊天记录；文件互传历史由文件互传模态框独立展示。
  const clearAll = async () => {
    try {
      const removed = await chatClear(false);
      setMessages([]);
      void message.success(removed > 0 ? `已清空 ${removed} 条聊天记录` : "没有可清空的聊天记录");
    } catch (error) {
      void message.error(`清空失败: ${errorText(error)}`);
    }
  };

  const copyMessage = async (id: number) => {
    try {
      await copyItem(id);
      void message.success("已复制");
    } catch (error) {
      void message.error(`复制失败: ${errorText(error)}`);
    }
  };

  const pasteMessage = async (id: number) => {
    try {
      await pasteItem(id);
    } catch (error) {
      void message.error(`粘贴失败: ${errorText(error)}`);
    }
  };

  const saveImage = async (id: number) => {
    try {
      const path = await saveChatImage(id);
      if (path) void message.success(`已保存到 ${path}`);
    } catch (error) {
      void message.error(`保存失败: ${errorText(error)}`);
    }
  };

  const revealImage = async (id: number) => {
    try {
      await openInExplorer(await historyImagePath(id));
    } catch (error) {
      void message.error(`打开失败: ${errorText(error)}`);
    }
  };

  const deleteMessage = (m: ChatMessage) => {
    Modal.confirm({
      title: "删除这条聊天记录?",
      content: "仅从本机聊天记录中删除,不影响文件互传历史和对方设备。",
      okText: "删除",
      cancelText: "取消",
      okButtonProps: { danger: true },
      onOk: async () => {
        try {
          await historyDelete(m.id);
          setMessages((previous) => previous.filter((item) => item.id !== m.id));
          void message.success("已删除");
        } catch (error) {
          void message.error(`删除失败: ${errorText(error)}`);
        }
      },
    });
  };

  // 消息右键菜单:与剪贴板条目统一使用 antd Dropdown + MenuProps,样式完全一致
  const msgMenu = (m: ChatMessage): MenuProps => {
    const isImage = m.entryType === "Image";
    const items = [
      { key: "copy", icon: <Icon name="copy" size={13} />, label: isImage ? "复制图片" : "复制文本" },
      ...(isImage
        ? ([
            { key: "save", icon: <Icon name="save" size={13} />, label: "另存为…" },
            { key: "reveal", icon: <Icon name="folderOpen" size={13} />, label: "打开所在位置" },
          ] as NonNullable<MenuProps["items"]>)
        : []),
      { key: "paste", icon: <Icon name="clipboardPaste" size={13} />, label: "粘贴到当前窗口" },
      { type: "divider" },
      { key: "delete", icon: <Icon name="trash" size={13} />, label: "删除这条聊天记录", danger: true },
    ] as NonNullable<MenuProps["items"]>;
    return {
      items,
      onClick: ({ key, domEvent }) => {
        domEvent.stopPropagation();
        switch (key) {
          case "copy": void copyMessage(m.id); break;
          case "save": void saveImage(m.id); break;
          case "reveal": void revealImage(m.id); break;
          case "paste": void pasteMessage(m.id); break;
          case "delete": deleteMessage(m); break;
        }
      },
    };
  };

  const sendText = async () => {
    const rawDraft = draft;
    const text = rawDraft.trim();
    if (!text || textSendingRef.current) return;
    const targets = currentTargets();
    if (!targets) {
      void message.warning("请先选择接收设备，或明确选择“所有设备”");
      return;
    }
    textSendingRef.current = true;
    setTextSending(true);
    try {
      await syncSendText(text, targets);
      stickToBottom.current = true;
      if (persistedComposer.draft === rawDraft) setDraft("");
      await refresh();
    } catch (error) {
      void message.error(`发送失败: ${errorText(error)}`);
    } finally {
      textSendingRef.current = false;
      setTextSending(false);
    }
  };

  const clearPastedImage = useCallback(() => {
    pasteVersionRef.current += 1;
    if (previewUrlRef.current) {
      URL.revokeObjectURL(previewUrlRef.current);
      previewUrlRef.current = null;
    }
    setPastedImage(null);
  }, []);

  const previewPastedImage = useCallback((file: File) => {
    if (file.size > MAX_PASTED_IMAGE_BYTES) {
      void message.error("粘贴图片超过 10MB 上限");
      return;
    }
    const version = ++pasteVersionRef.current;
    if (previewUrlRef.current) URL.revokeObjectURL(previewUrlRef.current);
    const previewUrl = URL.createObjectURL(file);
    previewUrlRef.current = previewUrl;
    const name = pastedImageName(file);
    setPastedImage({ name, size: file.size, previewUrl, base64: null });
    void readAsBase64(file).then((base64) => {
      if (pasteVersionRef.current !== version) return;
      setPastedImage((current) => current?.previewUrl === previewUrl ? { ...current, base64 } : current);
    }).catch((error) => {
      if (pasteVersionRef.current !== version) return;
      void message.error(`读取粘贴图片失败: ${errorText(error)}`);
      clearPastedImage();
    });
  }, [clearPastedImage]);

  // 仅响应用户主动 Ctrl+V；读取事件自带图片并显示预览，不主动访问系统剪贴板。
  useEffect(() => {
    const onPaste = (event: ClipboardEvent) => {
      const target = event.target instanceof HTMLElement ? event.target : null;
      if (target?.closest(".ant-modal-root,.ant-dropdown,.ant-image-preview")) return;
      const file = clipboardImage(event.clipboardData);
      if (!file) return;
      event.preventDefault();
      previewPastedImage(file);
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  }, [previewPastedImage]);

  const sendPastedImage = () => {
    const image = pastedImage;
    if (!image) return;
    if (!image.base64) {
      void message.warning("图片仍在读取，请稍候");
      return;
    }
    const targets = currentTargets();
    if (!targets) {
      void message.warning("请先选择接收设备，或明确选择“所有设备”");
      return;
    }
    const task: TransferTask = {
      id: makeTransferId(),
      direction: "send",
      filePath: "",
      fileName: image.name,
      size: image.size,
      inlineBase64: image.base64,
      targetDeviceIds: [...targets],
      status: "queued",
      sentBytes: 0,
      totalBytes: image.size,
      percent: 0,
    };
    commitTasks([...tasksRef.current, task]);
    setFileModalOpen(true);
    clearPastedImage();
    processQueueRef.current();
  };

  // 选择图片(系统对话框,支持多选)并发送
  const pickAndSendImages = async () => {
    if (!hasTargetRef.current) {
      void message.warning("请先选择接收设备，或明确选择“所有设备”");
      return;
    }
    try {
      const paths = await pickImages();
      if (paths.length > 0) enqueueFilePathsRef.current(paths);
    } catch (error) {
      void message.error(`选择图片失败: ${errorText(error)}`);
    }
  };

  const openFileTransferModal = () => {
    setFileModalPaths([]);
    const initialTarget = Array.from(selected).find((id) =>
      devices.some((device) => device.id === id && device.online),
    ) ?? null;
    setFileModalTargetId(initialTarget);
    setFileModalOpen(true);
  };

  const openFileTransferModalWithPaths = (paths: string[]) => {
    openFileTransferModal();
    setFileModalPaths(paths.filter((path) => !!path && path.trim().length > 0));
  };
  openFileTransferModalWithPathsRef.current = openFileTransferModalWithPaths;

  const pickFilesForModal = async () => {
    try {
      const paths = await pickFiles();
      if (paths.length > 0) setFileModalPaths((previous) => [...previous, ...paths]);
    } catch (error) {
      void message.error(`选择文件失败: ${errorText(error)}`);
    }
  };

  const sendModalFiles = () => {
    const targetId = fileModalTargetId && devices.some((device) =>
      device.id === fileModalTargetId && device.online,
    ) ? fileModalTargetId : null;
    if (!targetId) {
      void message.warning("请选择一台在线接收设备");
      return;
    }
    if (fileModalPaths.length === 0) {
      void message.warning("请先选择文件");
      return;
    }
    const ids = enqueueFilePaths(fileModalPaths, [targetId]);
    if (ids.length > 0) {
      setFileModalPaths([]);
    }
  };

  const respondToFileOffer = async (offer: FileOffer, accept: boolean) => {
    if (offerBusyId) return;
    setOfferBusyId(offer.offerId);
    const taskId = receiveTaskId(offer.offerId);
    if (accept) upsertReceiveTask(offer);
    try {
      await syncRespondFileOffer(offer, accept);
      setPendingOffers((previous) => previous.filter((item) => item.offerId !== offer.offerId));
      if (accept) setFileModalOpen(true);
      void message.success(accept ? `已接受 ${offer.fileName}` : `已拒绝 ${offer.fileName}`);
    } catch (error) {
      if (accept) {
        updateTask(taskId, (task) => task.status === "success" ? {} : {
          status: "error",
          error: errorText(error),
          completedAt: undefined,
        });
      }
      void message.error(`处理文件请求失败: ${errorText(error)}`);
    } finally {
      setOfferBusyId(null);
    }
  };

  // Tauri 拖拽事件:drop 携带真实文件路径
  useEffect(() => {
    return subscribeAsync(async (active) => {
      const { getCurrentWebview } = await import("@tauri-apps/api/webview");
      return getCurrentWebview().onDragDropEvent((event) => {
        if (!active()) return;
        if (event.payload.type === "enter" || event.payload.type === "over") {
          setDragOver(true);
        } else if (event.payload.type === "leave") {
          setDragOver(false);
        } else if (event.payload.type === "drop") {
          setDragOver(false);
          openFileTransferModalWithPathsRef.current(event.payload.paths);
        }
      });
    });
  }, []);

  const downloadFile = async (f: FileMsg) => {
    await saveTransferFile(f.fileId, f.fileName);
  };

  const openTransferFile = async (file: FileMsg) => {
    const path = localTransferPath(file, savedPath);
    if (!path) {
      await saveTransferFile(file.fileId, file.fileName);
      return;
    }
    try {
      await openInExplorer(path);
    } catch (error) {
      void message.error("打开文件失败: " + errorText(error));
    }
  };

  const fileHistory = useMemo(
    () => [...fileMsgs].sort((a, b) =>
      transferFileTimestamp(b) - transferFileTimestamp(a)
      || b.fileId.localeCompare(a.fileId)),
    [fileMsgs],
  );
  const sendingCount = tasks.filter((task) =>
    task.direction === "send"
    && (task.status === "uploading" || task.status === "waiting" || task.status === "queued"),
  ).length;
  const receivingCount = tasks.filter((task) =>
    task.direction === "receive" && task.status === "receiving",
  ).length;
  const activeCount = sendingCount + receivingCount;
  const failedCount = tasks.filter((task) => task.status === "error").length;
  const retryableFailedCount = tasks.filter((task) =>
    task.direction === "send" && task.status === "error",
  ).length;
  const taskSummary = sendingCount > 0 && receivingCount > 0
    ? `正在传输 ${activeCount} 项`
    : receivingCount > 0
      ? `正在接收 ${receivingCount} 项`
      : sendingCount > 0
        ? `正在发送 ${sendingCount} 项`
        : failedCount > 0
          ? retryableFailedCount === failedCount
            ? `${failedCount} 项失败待重试`
            : `${failedCount} 项失败`
          : `传输结果 ${tasks.length} 项`;
  const taskSummaryText = activeCount > 0 && failedCount > 0
    ? `${taskSummary} · ${failedCount} 项失败`
    : taskSummary;
  const targetText = allDevices
    ? "所有设备"
    : targetIds.length > 0
      ? `选中的 ${targetIds.length} 台设备`
      : "接收设备";
  const composerPlaceholder = allDevices
    ? "发给所有设备…"
    : targetIds.length > 0
      ? `发给 ${targetIds.length} 台设备…`
      : "选择接收设备…";
  const fileModalTargetOnline = !!fileModalTargetId && devices.some((device) =>
    device.id === fileModalTargetId && device.online,
  );
  const fileModalTasks = [...tasks].reverse();

  return (
    <div
      style={{ display: "flex", flexDirection: "column", height: "100%", minHeight: 0, position: "relative" }}
      onDragOver={(event) => event.preventDefault()}
    >
      {/* 拖拽遮罩 */}
      {dragOver && (
        <div
          className={`transfer-drop-overlay${hasTarget ? "" : " no-target"}`}
        >
          <Icon name="fileUpload" size={18} style={{ marginRight: 8 }} />
          {hasTarget
            ? `松开发送文件给${targetText}`
            : "松手不会发送：请先选择接收设备或“所有设备”"}
        </div>
      )}

      {/* 顶部工具栏:清空记录 + 明确目标选择 + 在线状态刷新 */}
      <div className="transfer-toolbar">
        <Popconfirm
          title="清空聊天记录?"
          description="仅清除本机聊天记录，不影响文件互传历史和对方设备。"
          okText="清空"
          cancelText="取消"
          okButtonProps={{ danger: true }}
          onConfirm={() => void clearAll()}
        >
          <Tooltip title="清空聊天记录" placement="right" mouseEnterDelay={0.3}>
            <Button
              size="small"
              type="text"
              danger
              aria-label="清空聊天记录"
              icon={<Icon name="trash" size={15} />}
              style={{ paddingInline: 2, height: 24, flexShrink: 0 }}
            />
          </Tooltip>
        </Popconfirm>
        <span className="transfer-toolbar-divider" />
        <div className="device-chip-bar" ref={deviceBarRef}>
          <button
            type="button"
            className={`device-chip device-chip-all${allDevices ? " active" : ""}`}
            aria-pressed={allDevices}
            title="明确广播给所有其他设备"
            onClick={toggleAllDevices}
          >
            <Icon name="globe" size={11} />
            所有设备
          </button>
          {devices.map((device) => {
            const id = device.id!;
            const active = selected.has(id);
            const label = device.name || id.slice(0, 8);
            const status = device.online ? "在线" : "离线";
            return (
              <button
                type="button"
                key={id}
                className={`device-chip${active ? " active" : ""}${device.online ? "" : " offline"}`}
                aria-pressed={active}
                aria-label={`${label} · ${status}`}
                title={device.online ? `${label} · 在线` : `${label} · ${lastSeenText(false, device.lastSeenAt)}`}
                onClick={() => toggleDevice(id)}
              >
                <span
                  className="device-dot"
                  aria-hidden="true"
                  style={{ background: device.online ? "#4ade80" : "rgba(128,128,128,0.55)" }}
                />
                <span className="device-chip-name">{label}</span>
                {!device.online && <span className="device-chip-status">离线</span>}
              </button>
            );
          })}
          {devices.length === 0 && (
            <span className="transfer-device-empty">暂无其他设备</span>
          )}
        </div>
        <Tooltip title="刷新在线状态" mouseEnterDelay={0.3}>
          <Button
            size="small"
            type="text"
            aria-label="刷新在线状态"
            onClick={() => void refreshDevices(true)}
            disabled={refreshingDevices}
            icon={
              <Icon
                name={refreshingDevices ? "spinner" : "refresh"}
                size={14}
                className={refreshingDevices ? "spin" : undefined}
              />
            }
            style={{ paddingInline: 4, height: 24, flexShrink: 0 }}
          />
        </Tooltip>
      </div>

      <Modal
        title="文件互传"
        open={fileModalOpen}
        onCancel={() => setFileModalOpen(false)}
        centered
        styles={{ body: { maxHeight: "calc(100dvh - 160px)", overflowY: "auto" } }}
        footer={
          <div className="file-transfer-modal-actions">
            <Button onClick={() => setFileModalOpen(false)}>关闭</Button>
            <Button
              type="primary"
              icon={<Icon name="send" size={14} />}
              onClick={sendModalFiles}
              disabled={fileModalPaths.length === 0 || !fileModalTargetOnline}
            >
              发送文件
            </Button>
          </div>
        }
        width={520}
        destroyOnHidden={false}
      >
        <div className="file-transfer-modal">
          <div className="file-transfer-modal-section">
            <div className="file-transfer-modal-label">接收设备</div>
            <Select<string>
              className="transfer-device-select"
              size="small"
              style={{ width: "100%" }}
              value={fileModalTargetId ?? undefined}
              placeholder="选择在线接收设备"
              allowClear
              showSearch
              optionFilterProp="label"
              notFoundContent="暂无其他设备"
              options={devices
                .filter((device): device is DeviceInfo & { id: string } => !!device.id)
                .map((device) => ({
                  value: device.id,
                  label: device.name || device.id.slice(0, 8),
                  disabled: !device.online,
                  device,
                }))}
              onChange={(value) => setFileModalTargetId(value ?? null)}
              optionRender={(option) => {
                const device = option.data.device as DeviceInfo;
                const label = device.name || device.id?.slice(0, 8) || "未知设备";
                return (
                  <div className="transfer-device-option">
                    <span
                      className="transfer-device-status-dot"
                      style={{ background: device.online ? "var(--ant-color-success, #22c55e)" : "var(--ant-color-text-quaternary, rgba(128,128,128,0.45))" }}
                    />
                    <span className="transfer-device-option-name">{label}</span>
                    <span className="transfer-device-option-status">{device.online ? "在线" : "离线"}</span>
                  </div>
                );
              }}
              labelRender={({ value }) => {
                const device = devices.find((item) => item.id === value);
                if (!device) return String(value ?? "");
                return (
                  <span className="transfer-device-selected">
                    <span
                      className="transfer-device-status-dot"
                      style={{ background: device.online ? "var(--ant-color-success, #22c55e)" : "var(--ant-color-text-quaternary, rgba(128,128,128,0.45))" }}
                    />
                    {device.name || device.id?.slice(0, 8) || "未知设备"}
                  </span>
                );
              }}
            />
            <div className="file-transfer-modal-hint">
              {fileModalTargetOnline ? "已选择 1 台接收设备" : "请选择一台在线接收设备"}
            </div>
          </div>

          <div className="file-transfer-modal-section">
            <div className="file-transfer-modal-label">文件</div>
            <div className="file-transfer-modal-file-list">
              {fileModalPaths.length === 0 ? (
                <div className="file-transfer-modal-empty">尚未选择文件</div>
              ) : fileModalPaths.map((path) => (
                <div key={path} className="file-transfer-modal-file">
                  <FileTypeIcon fileName={fileNameFromPath(path)} size={17} />
                  <span title={path}>{fileNameFromPath(path)}</span>
                  <Button
                    type="text"
                    aria-label={`移除 ${fileNameFromPath(path)}`}
                    icon={<Icon name="x" size={12} />}
                    onClick={() => setFileModalPaths((previous) => previous.filter((item) => item !== path))}
                  />
                </div>
              ))}
            </div>
            <Button icon={<Icon name="fileUpload" size={14} />} onClick={() => void pickFilesForModal()}>选择文件</Button>
          </div>

          {fileModalTasks.length > 0 && (
            <div className="file-transfer-modal-section">
              <div className="file-transfer-modal-label-row">
                <span className="file-transfer-modal-label">传输任务</span>
                <span className="file-transfer-modal-summary">
                  {taskSummaryText}
                  {activeCount > 0 && <Icon name="spinner" size={12} className="spin" />}
                </span>
              </div>
              <div className="file-transfer-modal-task-list" aria-live="polite">
                {fileModalTasks.map((task) => {
                  const isReceive = task.direction === "receive";
                  const active =
                    task.status === "queued"
                    || task.status === "waiting"
                    || task.status === "uploading"
                    || task.status === "receiving";
                  const statusLabel =
                    task.status === "queued" ? "等待发送"
                      : task.status === "waiting" ? "等待对方确认"
                        : task.status === "uploading" ? `${Math.round(task.percent)}%`
                          : task.status === "receiving"
                            ? task.progressKnown ? `${Math.round(task.percent)}%` : "接收中"
                            : task.status === "success" ? (isReceive ? "已接收" : "已发送")
                              : task.status === "cancelled" ? "已取消"
                                : (isReceive ? "接收失败" : "发送失败");
                  return (
                    <div key={task.id} className={`transfer-task ${task.status}`}>
                      <div className="transfer-task-icon">
                        <FileTypeIcon fileName={task.fileName} size={17} />
                      </div>
                      <div className="transfer-task-main">
                        <div className="transfer-task-row">
                          <span className="transfer-task-name" title={task.fileName}>{task.fileName}</span>
                          <span className="transfer-task-status">{statusLabel}</span>
                        </div>
                        {(task.status === "uploading" || task.status === "receiving") && (
                          <>
                            <div className="transfer-progress-track" aria-hidden="true">
                              <div
                                className={`transfer-progress-fill${task.status === "receiving" && !task.progressKnown ? " indeterminate" : ""}`}
                                style={task.progressKnown
                                  ? { width: `${clampPercent(task.percent)}%` }
                                  : task.status === "uploading"
                                    ? { width: `${clampPercent(task.percent)}%` }
                                    : undefined}
                              />
                            </div>
                            <div className="transfer-task-meta">
                              {formatBytes(task.sentBytes)}
                              {task.totalBytes != null ? ` / ${formatBytes(task.totalBytes)}` : ""}
                              {task.bytesPerSecond ? ` · ${formatBytes(task.bytesPerSecond)}/s` : ""}
                            </div>
                          </>
                        )}
                        {task.status === "success" && (
                          <div className="transfer-task-meta">
                            {formatBytes(task.sentBytes)}
                            {task.totalBytes != null ? ` / ${formatBytes(task.totalBytes)}` : ""}
                          </div>
                        )}
                        {task.status === "error" && (
                          <div className="transfer-task-error" title={task.error}>{task.error}</div>
                        )}
                      </div>
                      {task.status === "error" && task.direction === "send" && (
                        <Button
                          size="small"
                          type="link"
                          className="transfer-task-retry"
                          onClick={() => retryTask(task.id)}
                        >
                          重试
                        </Button>
                      )}
                      {active && (
                        <Tooltip title="取消传输" mouseEnterDelay={0.3}>
                          <Button
                            size="small"
                            type="text"
                            aria-label={`取消${isReceive ? "接收" : "发送"} ${task.fileName}`}
                            icon={<Icon name="x" size={12} />}
                            onClick={() => void cancelTask(task)}
                            style={{ width: 24, height: 24, padding: 0, flexShrink: 0 }}
                          />
                        </Tooltip>
                      )}
                      {!active && (
                        <Tooltip title="移除记录" mouseEnterDelay={0.3}>
                          <Button
                            size="small"
                            type="text"
                            aria-label={`移除${isReceive ? "接收" : "发送"}任务 ${task.fileName}`}
                            icon={<Icon name="x" size={12} />}
                            onClick={() => dismissTask(task.id)}
                            style={{ width: 24, height: 24, padding: 0, flexShrink: 0 }}
                          />
                        </Tooltip>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          <div className="file-transfer-modal-section">
            <div className="file-transfer-modal-label-row">
              <span className="file-transfer-modal-label">传输记录</span>
              {fileHistory.length > 0 && (
                <span className="file-transfer-modal-summary">{fileHistory.length} 项</span>
              )}
            </div>
            {fileHistory.length === 0 ? (
              <div className="file-transfer-modal-empty">暂无传输记录</div>
            ) : (
              <div className="file-transfer-history">
                {fileHistory.map((file) => {
                  const filePath = localTransferPath(file, savedPath);
                  const sent = file.isFromSelf;
                  return (
                    <div key={file.fileId} className="file-transfer-history-item">
                      <div className="file-transfer-history-icon">
                        <FileTypeIcon fileName={file.fileName} size={19} />
                      </div>
                      <div className="file-transfer-history-main">
                        <div className="file-transfer-history-head">
                          <span className="file-transfer-history-name" title={file.fileName}>
                            {file.fileName}
                          </span>
                          <span className={`file-transfer-history-direction ${sent ? "send" : "receive"}`}>
                            {sent ? "发出" : "收到"}
                          </span>
                        </div>
                        <div className="file-transfer-history-meta">
                          <span>{formatBytes(file.size)}</span>
                          <span aria-hidden="true">·</span>
                          <span className="file-transfer-history-device">{file.deviceName || "未知设备"}</span>
                          <span aria-hidden="true">·</span>
                          <span className="file-transfer-history-time">{formatTransferFileTime(file)}</span>
                        </div>
                        {filePath ? (
                          <div className="file-transfer-history-path" title={filePath}>
                            <Icon name="check" size={11} />
                            <span>已保存路径: {filePath}</span>
                          </div>
                        ) : (
                          <div className="file-transfer-history-path pending">
                            <Icon name="download" size={11} />
                            <span>待保存</span>
                          </div>
                        )}
                      </div>
                      <div className="file-transfer-history-actions">
                        <Tooltip title={filePath ? "打开已保存文件" : "先保存文件"} mouseEnterDelay={0.3}>
                          <Button
                            size="small"
                            type="text"
                            aria-label={`打开文件 ${file.fileName}`}
                            icon={<Icon name="folderOpen" size={13} />}
                            disabled={downloading.has(file.fileId) || !filePath}
                            onClick={() => void openTransferFile(file)}
                          />
                        </Tooltip>
                        <Tooltip title="保存文件" mouseEnterDelay={0.3}>
                          <Button
                            size="small"
                            type="text"
                            aria-label={`保存文件 ${file.fileName}`}
                            icon={
                              downloading.has(file.fileId) ? (
                                <Icon name="spinner" size={13} className="spin" />
                              ) : (
                                <Icon name="download" size={13} />
                              )
                            }
                            disabled={downloading.has(file.fileId)}
                            onClick={() => void downloadFile(file)}
                          />
                        </Tooltip>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

        </div>
      </Modal>

      <Modal
        title="收到文件传输请求"
        open={pendingOffers.length > 0}
        closable={false}
        maskClosable={false}
        centered
        styles={{ body: { maxHeight: "calc(100dvh - 160px)", overflowY: "auto" } }}
        footer={null}
        width={440}
      >
        <div className="file-transfer-modal file-transfer-modal-incoming">
          {pendingOffers.map((offer) => (
            <div key={offer.offerId} className="file-transfer-modal-offer">
              <div className="file-transfer-modal-offer-main">
                <FileTypeIcon fileName={offer.fileName} size={18} />
                <div>
                  <div className="file-transfer-modal-offer-name" title={offer.fileName}>{offer.fileName}</div>
                  <div className="file-transfer-modal-hint">{offer.deviceName || "其他设备"} · {formatBytes(offer.size)}</div>
                </div>
              </div>
              <div className="file-transfer-modal-offer-actions">
                <Button
                  type="primary"
                  size="small"
                  loading={offerBusyId === offer.offerId}
                  onClick={() => void respondToFileOffer(offer, true)}
                >
                  接受
                </Button>
                <Button
                  size="small"
                  disabled={offerBusyId === offer.offerId}
                  onClick={() => void respondToFileOffer(offer, false)}
                >
                  拒绝
                </Button>
              </div>
            </div>
          ))}
        </div>
      </Modal>

      {/* 聊天列表(文本/图片消息,按到达顺序) */}
      <div
        ref={listRef}
        className="scroll-area chat-scroll"
        onScroll={() => {
          const el = listRef.current;
          if (el) {
            stickToBottom.current =
              el.scrollHeight - el.scrollTop - el.clientHeight < 48;
          }
        }}
        style={{
          flex: 1,
          overflow: "auto",
          padding: `2px 4px ${Math.max(78, dockHeight + 18)}px`,
          minHeight: 0,
        }}
      >
        {messages.length === 0 ? (
          <Empty
            style={{ paddingTop: 60 }}
            description="还没有互传消息"
            image={Empty.PRESENTED_IMAGE_SIMPLE}
          />
        ) : (
          messages.map((m, idx) => {
            const mine = m.isFromSelf;
            const showDate =
              idx === 0 || dayKey(messages[idx - 1].createdAt) !== dayKey(m.createdAt);
            return (
              <div key={m.id} data-chat-id={`t-${m.id}`}>
                {showDate && (
                  <div style={{ display: "flex", justifyContent: "center", margin: "6px 0 10px" }}>
                    <span
                      style={{
                        fontSize: 10.5,
                        color: "var(--ant-color-text-tertiary, #999)",
                        background: "var(--entry-bg)",
                        padding: "2px 10px",
                        borderRadius: 10,
                      }}
                    >
                      {formatDayLabel(m.createdAt)}
                    </span>
                  </div>
                )}
                <div
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    alignItems: mine ? "flex-end" : "flex-start",
                    marginBottom: 10,
                  }}
                >
                  {/* 发送方 + 时间:对方消息在气泡左上,自己的在右上 */}
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 6,
                      fontSize: 10.5,
                      color: "var(--ant-color-text-tertiary, #999)",
                      marginBottom: 3,
                      marginLeft: mine ? 0 : 2,
                      marginRight: mine ? 2 : 0,
                    }}
                  >
                    {!mine && <span>{m.deviceName ?? "远端设备"}</span>}
                    <span style={{ fontVariantNumeric: "tabular-nums" }}>
                      {formatHms(m.createdAt)}
                    </span>
                  </div>
                  <Dropdown menu={msgMenu(m)} trigger={["contextMenu"]}>
                    <div
                      style={{
                        maxWidth: "78%",
                        padding: "7px 12px",
                        fontSize: 13,
                        lineHeight: 1.55,
                        whiteSpace: "pre-wrap",
                        wordBreak: "break-word",
                        // 自己的消息:品牌色实底 + 白字(最高对比)
                        // 对方消息:分层灰底 + 常规文字色
                        background: mine
                          ? "var(--ant-color-primary, #2563EB)"
                          : "var(--entry-bg)",
                        color: mine ? "#fff" : "var(--ant-color-text, #333)",
                        // 圆角小尾巴:靠近自己那侧的角收窄
                        borderRadius: mine
                          ? "12px 12px 3px 12px"
                          : "12px 12px 12px 3px",
                        boxShadow: mine
                          ? "none"
                          : "0 1px 2px rgba(0,0,0,0.04)",
                      }}
                    >
                      {m.entryType === "Image" ? (
                        <HistoryImage key={m.id} item={m} chat onLoad={maybeScrollToBottom} />
                      ) : (
                        m.text
                      )}
                    </div>
                  </Dropdown>
                </div>
              </div>
            );
          })
        )}
      </div>

      {/* 底部浮层:粘贴图片预览 + 聊天输入区 */}
      <div ref={dockRef} className="chat-bottom-dock">
        {pastedImage && (
          <div className="chat-paste-preview">
            <img src={pastedImage.previewUrl} alt="待发送图片预览" />
            <div className="chat-paste-info">
              <div className="chat-paste-name" title={pastedImage.name}>{pastedImage.name}</div>
              <div className="chat-paste-meta">
                {formatBytes(pastedImage.size)} · {pastedImage.base64 ? "预览已就绪" : "读取中…"}
              </div>
            </div>
            <Button
              size="small"
              type="primary"
              className="chat-paste-send"
              disabled={!pastedImage.base64 || !hasTarget}
              onClick={sendPastedImage}
            >
              发送图片
            </Button>
            <Button
              size="small"
              type="text"
              aria-label="移除待发送图片"
              icon={<Icon name="x" size={13} />}
              onClick={clearPastedImage}
              style={{ width: 28, height: 28, padding: 0, flexShrink: 0 }}
            />
          </div>
        )}

        <div className="chat-composer">
          <Tooltip
            title="打开文件互传"
            mouseEnterDelay={0.3}
          >
            <Button
              variant="text"
              type="text"
              aria-label="发送文件"
              icon={<Icon name="fileUpload" size={14} />}
              onClick={openFileTransferModal}
              style={{ flexShrink: 0, width: 32, height: 32, padding: 0 }}
            />
          </Tooltip>
          <Tooltip
            title={hasTarget ? "添加图片(可多选)" : "先选择接收设备或“所有设备”"}
            mouseEnterDelay={0.3}
          >
            <Button
              variant="text"
              type="text"
              aria-label="添加图片"
              icon={<Icon name="image" size={14} />}
              onClick={() => void pickAndSendImages()}
              disabled={!hasTarget}
              style={{ flexShrink: 0, width: 32, height: 32, padding: 0 }}
            />
          </Tooltip>
          <Input.TextArea
            variant="borderless"
            className="chat-composer-input"
            autoSize={{ minRows: 1, maxRows: 4 }}
            placeholder={composerPlaceholder}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                if (draft.trim()) void sendText();
                else if (pastedImage?.base64) sendPastedImage();
              }
            }}
            disabled={textSending}
            aria-label="互传消息"
          />
          <Tooltip
            title={draft.trim() ? "发送" : pastedImage ? "发送图片" : "发送"}
            mouseEnterDelay={0.3}
          >
            <Button
              type="primary"
              aria-label="发送"
              icon={
                textSending
                  ? <Icon name="spinner" size={14} className="spin" />
                  : <Icon name="send" size={14} />
              }
              onClick={() => {
                if (draft.trim()) void sendText();
                else sendPastedImage();
              }}
              disabled={textSending || !hasTarget || (!draft.trim() && !pastedImage?.base64)}
              style={{ flexShrink: 0, width: 32, height: 32, padding: 0 }}
            />
          </Tooltip>
        </div>
      </div>
    </div>
  );
}
