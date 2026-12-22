// IPC:智能直达 + 互传聊天
import { invoke } from "@tauri-apps/api/core";

export type SmartKind =
  | "url"
  | "netdisk"
  | "color"
  | "local_folder"
  | "local_file"
  | (string & {});

export type SmartActionKind =
  | "open_url"
  | "open_path"
  | "locate_path"
  | "open_terminal"
  | "open_file"
  | "copy_text"
  | "open_netdisk"
  | "open_netdisk_client"
  | (string & {});

export interface SmartActionSpec {
  kind: SmartActionKind;
  arg: string;
}

export interface NetdiskClient {
  id: string;
  name: string;
  installed: boolean;
}

export interface SmartAction {
  kind: SmartKind;
  title: string;
  subtitle: string;
  primary: SmartActionSpec;
  secondary: SmartActionSpec | null;
  previewColor: string | null;
  hexColor: string | null;
  rgbColor: string | null;
  hslColor: string | null;
  extractionCode: string | null;
  targetPath: string | null;
}

export async function getNetdiskClients(): Promise<NetdiskClient[]> {
  return invoke<NetdiskClient[]>("get_netdisk_clients");
}

export interface LinkBrowser {
  id: string;
  name: string;
  isDefault: boolean;
  icon: string | null;
}

export function listLinkBrowsers(): Promise<LinkBrowser[]> {
  return invoke<LinkBrowser[]>("list_link_browsers");
}

export function openLinkInBrowser(browserId: string, revision: number): Promise<void> {
  return invoke("open_link_in_browser", { browserId, revision });
}

export async function smartExec(action: SmartActionSpec): Promise<void> {
  await invoke("smart_exec", { action });
}

/// 检测文本的智能动作(forToast=false 返回完整元数据;路径存在性由后端判定)
export async function smartDetect(
  text: string,
  forToast: boolean,
): Promise<SmartAction | null> {
  return invoke<SmartAction | null>("smart_detect", { text, forToast });
}

export async function hideToast(revision: number): Promise<void> {
  await invoke("hide_toast", { revision });
}

export interface ChatMessage {
  id: number;
  text: string;
  entryType: "Text" | "Image";
  imagePath: string | null;
  // 本端发送(origin=2)或远端手动推送(origin=1)
  origin: number;
  isManual: boolean;
  deviceName: string | null;
  createdAt: number;
  /// 是否本机发出(后端按 origin + deviceId 判定,前端不再自行推断)
  isFromSelf: boolean;
}

export async function chatQuery(limit = 200): Promise<ChatMessage[]> {
  return invoke<ChatMessage[]>("chat_query", { limit });
}

/// 清空本机聊天记录，可同时清空文件互传记录，返回删除条数。
export async function chatClear(includeTransferFiles = true): Promise<number> {
  return invoke<number>("chat_clear", { includeTransferFiles });
}

/// 图片消息另存为(系统对话框),返回保存路径;取消返回 null
export async function saveChatImage(id: number): Promise<string | null> {
  return invoke<string | null>("save_image_as", { id });
}

/// 打开所在位置(打开/定位路径)
export async function openInExplorer(path: string): Promise<void> {
  await invoke("open_in_explorer", { path });
}

export async function syncSendText(
  text: string,
  targetDeviceIds: string[],
): Promise<unknown> {
  return invoke("sync_send_text", { text, targetDeviceIds });
}

export interface TransferProgress {
  transferId: string;
  sentBytes: number;
  totalBytes: number;
  percent: number;
  /** 接收端进度事件可携带的补充字段；现有发送端事件可以省略。 */
  direction?: "send" | "receive";
  fileName?: string;
  offerId?: string;
  fileId?: string;
  receivedBytes?: number;
  bytesPerSecond?: number;
  status?: "uploading" | "receiving" | "running" | "completed" | "success" | "error" | "cancelled";
  error?: string;
}

export interface FileOffer {
  offerId: string;
  fileId: string;
  fileName: string;
  size: number;
  sha256: string;
  deviceId: string;
  deviceName: string | null;
  ip: string | null;
  targetDeviceIds: string[];
  transferPort: number | null;
  expiresAt: string | null;
}

export async function syncPendingFileOffers(): Promise<FileOffer[]> {
  return invoke<FileOffer[]>("sync_pending_file_offers");
}

export async function syncRespondFileOffer(offer: FileOffer, accept: boolean): Promise<void> {
  await invoke("sync_respond_file_offer", { offer, accept });
}

export async function syncCancelFileTransfer(transferId: string): Promise<void> {
  await invoke("sync_cancel_file_transfer", { transferId });
}

export interface SendFileOptions {
  /** 后端进度事件关联 ID */
  transferId?: string;
  /** 粘贴图片的 base64 内容；不落地到用户目录 */
  inlineBase64?: string;
  /** 粘贴图片的文件名 */
  inlineFileName?: string;
}

export async function syncSendFile(
  filePath: string,
  targetDeviceIds: string[],
  options: SendFileOptions = {},
): Promise<TransferFile> {
  return invoke<TransferFile>("sync_send_file", {
    filePath,
    targetDeviceIds,
    transferId: options.transferId ?? null,
    inlineFileBase64: options.inlineBase64 ?? null,
    inlineFileName: options.inlineFileName ?? null,
  });
}

export interface TransferFile {
  fileId: string;
  offerId?: string;
  fileName: string;
  size: number;
  deviceId: string;
  deviceName: string | null;
  createdAt: string | null;
  downloadUrl: string;
  receivedAt: number;
  isFromSelf: boolean;
}

export function transferFilesQuery(): Promise<TransferFile[]> {
  return invoke<TransferFile[]>("transfer_files_query");
}

/// 打开系统保存对话框并保存互传文件,返回用户选择的路径
export async function downloadTransferFile(
  fileId: string,
  fileName: string,
): Promise<string> {
  return invoke<string>("download_transfer_file", { fileId, fileName });
}

/// 选择图片文件(系统对话框,支持多选);用户取消返回空数组
export async function pickImages(): Promise<string[]> {
  return invoke<string[]>("pick_images");
}

/// 选择任意文件(二进制互传);用户取消返回空数组
export async function pickFiles(): Promise<string[]> {
  return invoke<string[]>("pick_files");
}
