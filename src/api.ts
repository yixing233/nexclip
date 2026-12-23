import { getToken, getRole, setToken, getBrowserPlatform, getDefaultDeviceName, readResponseSafely, pairDirect } from './session'
export * from './session'

// API 类型与请求封装(与 NexClip Server 契约一致)
// 请求走同源 /api,由服务端静态托管或 Vite 代理转发;Bearer 令牌鉴权

export type ClipType = 'Text' | 'Image';

export interface ClipboardEntry {
  id: number;
  type: ClipType;
  text?: string | null;
  imageRef?: string | null;
  deviceId: string;
  deviceName?: string | null;
  createdAt: string;
}

export interface DeviceInfo {
  id: string;
  name: string;
  platform: string;
  ip?: string | null;
  version?: string | null;
  online: boolean;
  userId?: string | null;
  bound?: boolean;
  paired?: boolean;
  lastSeenAt: string;
}

export interface PairingCode {
  code: string;
  expiresAt: string;
  userId?: string;
  deviceToken?: string;
  qrPayload?: string;
}

export type ActivityAction = 'push' | 'transfer' | 'receive' | 'connect' | 'delete';

export interface ActivityLog {
  id: number;
  action: ActivityAction;
  deviceName: string;
  content?: string | null;
  createdAt: string;
}

export interface HistoryPage {
  items: ClipboardEntry[];
  total: number;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const headers: Record<string, string> = { ...(init?.headers as Record<string, string> | undefined) };
  // FormData must keep the browser-generated multipart boundary. Setting a
  // JSON content type here makes image uploads unparsable on the server.
  if (!(init?.body instanceof FormData) && !headers['Content-Type']) headers['Content-Type'] = 'application/json';
  const token = getToken();
  if (token) headers['Authorization'] = 'Bearer ' + token;
  const res = await fetch(path, { ...init, headers });
  const parsed = await readResponseSafely<Record<string, unknown>>(res);
  // 401 = 会话失效;410 = 会话关联的设备已被移除/重配对(服务端已吊销该会话)。
  // 两者都要清掉本地凭证,避免先报一轮错再被下一次 401 自愈。
  if ((res.status === 401 || res.status === 410) && token === getToken()) {
    setToken(null);
    window.dispatchEvent(new Event('clipsync:unauthorized'));
  }
  if (!res.ok) {
    const errMsg = (parsed.data && typeof parsed.data.error === 'string')
      ? parsed.data.error
      : parsed.invalidJson
        ? `服务器返回了无效响应(${res.status})`
        : `请求失败: ${res.status} ${res.statusText}`;
    throw new Error(errMsg);
  }
  if (res.status === 204 || parsed.data === null) return undefined as T;
  return parsed.data as T;
}

// ---------- API 函数 ----------
/** 当前会话信息(用户名/角色/服务端版本) */
export function getMe(): Promise<{ role: 'user'; username: string | null; userId: string | null; deviceId: string | null; version: string }> {
  return request('/api/me');
}

/** 健康检查(免认证,含版本号) */
export function getHealth(): Promise<{ status: string; version: string; time: string }> {
  return request('/api/health');
}

export async function getCurrentClipboard(): Promise<ClipboardEntry | null> {
  try {
    return await request<ClipboardEntry>('/api/clipboard');
  } catch {
    return null;
  }
}

export function getHistory(offset = 0, limit = 20, userId?: string | null, q?: string): Promise<HistoryPage> {
  const u = userId ? '&userId=' + encodeURIComponent(userId) : '';
  const s = q && q.trim() ? '&q=' + encodeURIComponent(q.trim()) : '';
  return request<HistoryPage>('/api/clipboard/history?offset=' + offset + '&limit=' + limit + u + s);
}

export function pushText(text: string, deviceId: string, deviceName: string): Promise<ClipboardEntry> {
  return request<ClipboardEntry>('/api/clipboard', {
    method: 'PUT',
    body: JSON.stringify({ type: 'Text', text, deviceId, deviceName }),
  });
}

export function pushImage(file: File | Blob, deviceId: string, deviceName: string): Promise<ClipboardEntry> {
  const form = new FormData();
  form.append('file', file, file instanceof File ? file.name : 'clipboard.png');
  form.append('deviceId', deviceId);
  form.append('deviceName', deviceName || getDefaultDeviceName());
  form.append('platform', getBrowserPlatform());
  return request<ClipboardEntry>('/api/clipboard/image', { method: 'POST', body: form });
}

// ============ 文件互传 ============

export interface FileItem {
  id: number;
  fileId: string;
  fileName: string;
  size: number;
  contentHash: string;
  deviceId: string;
  deviceName?: string | null;
  createdAt: string;
  downloadUrl: string;
  /** 确认制状态:pending/accepted/rejected;null=旧式广播 */
  transferStatus?: string | null;
}

export interface FileListPage {
  items: FileItem[];
  total: number;
}

export function listFiles(offset = 0, limit = 50): Promise<FileListPage> {
  return request<FileListPage>('/api/files?offset=' + offset + '&limit=' + limit);
}

/**
 * 上传文件(即时互传)。
 *
 * 走 XHR 以支持上传进度(onProgress 报告 0-100);fetch 没有上传进度。
 * targets 非空时服务端只向这些设备定向推送 FileTransferred,缺省全员广播。
 */
export function uploadFile(file: File, opts?: { targets?: string[]; requestId?: string; onProgress?: (pct: number) => void }): Promise<FileItem> {
  return new Promise<FileItem>((resolve, reject) => {
    const form = new FormData();
    form.append('file', file);
    form.append('deviceName', getDefaultDeviceName());
    form.append('platform', getBrowserPlatform());
    if (opts?.requestId) {
      form.append('requestId', opts.requestId);
    }
    if (opts?.targets && opts.targets.length > 0) {
      form.append('deviceIds', opts.targets.join(','));
    }

    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/files');
    const token = getToken();
    if (token) xhr.setRequestHeader('Authorization', 'Bearer ' + token);
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable && opts?.onProgress) opts.onProgress(Math.round((e.loaded / e.total) * 100));
    };
    xhr.onload = () => {
      if (xhr.status === 401) {
        if (token === getToken()) {
          setToken(null);
          window.dispatchEvent(new Event('clipsync:unauthorized'));
        }
        reject(new Error('登录已失效,请重新登录'));
        return;
      }
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          resolve(JSON.parse(xhr.responseText) as FileItem);
        } catch {
          reject(new Error('服务器返回了无效响应(' + xhr.status + ')'));
        }
        return;
      }
      let errMsg = '请求失败: ' + xhr.status;
      try {
        const data = JSON.parse(xhr.responseText);
        if (data && typeof data.error === 'string') errMsg = data.error;
      } catch { /* 非 JSON 响应,用状态码文案 */ }
      reject(new Error(errMsg));
    };
    xhr.onerror = () => reject(new Error('网络错误,上传中断'));
    xhr.send(form);
  });
}

/** 确认制传输第一步:只登记请求(仅元数据,不含文件本体),目标设备接受后才开始上传 */
export function requestFileTransfer(fileName: string, size: number, targets: string[]): Promise<FileItem> {
  return request<FileItem>('/api/files/request', {
    method: 'POST',
    body: JSON.stringify({ fileName, size, deviceIds: targets }),
  });
}

/** 确认制传输:本端接受目标请求(仅目标设备可调) */
export function acceptFile(fileId: string): Promise<{ ok: boolean; action: string }> {
  return request('/api/files/' + encodeURIComponent(fileId) + '/accept', { method: 'POST' });
}

/** 确认制传输:本端拒绝目标请求(服务端立即删除文件) */
export function rejectFile(fileId: string): Promise<{ ok: boolean; action: string }> {
  return request('/api/files/' + encodeURIComponent(fileId) + '/reject', { method: 'POST' });
}

export function deleteFile(fileId: string): Promise<void> {
  return request('/api/files/' + encodeURIComponent(fileId), { method: 'DELETE' });
}

/**
 * 带凭证下载文件。
 *
 * 不直接用 downloadUrl:Authorization 头不能放在 <a href> 上,
 * 所以走 fetch → blob → objectURL,下载完立即释放。
 */
export async function downloadFile(item: FileItem): Promise<void> {
  const res = await fetch(item.downloadUrl, {
    headers: { Authorization: 'Bearer ' + (getToken() ?? '') },
  });
  if (!res.ok) throw new Error(res.status === 410 ? '文件已丢失' : '下载失败');
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = item.fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export function getDevices(): Promise<DeviceInfo[]> {
  return request<DeviceInfo[]>('/api/devices');
}

export function renameDevice(id: string, name: string): Promise<void> {
  return request('/api/devices/' + encodeURIComponent(id), {
    method: 'PUT',
    body: JSON.stringify({ name }),
  });
}

export function removeDevice(id: string): Promise<void> {
  return request('/api/devices/' + encodeURIComponent(id), { method: 'DELETE' });
}

/** 生成 6 位纯数字配对码与扫码直连 URL */
export function createPairingCode(): Promise<PairingCode & { userId: string; qrPayload?: string }> {
  return request<PairingCode & { userId: string; qrPayload?: string }>('/api/pairing-codes', {
    method: 'POST',
    body: JSON.stringify({ deviceId: deviceId(), deviceName: getDefaultDeviceName(), platform: getBrowserPlatform() }),
  });
}

export const pair = pairDirect;

/** 作废未使用的配对码 */
export function revokePairingCode(code: string): Promise<void> {
  return request('/api/pairing-codes/' + encodeURIComponent(code), { method: 'DELETE' });
}

/** 用户信息(本组) */
export function getUser(uid: string): Promise<{ id: string; name: string; createdAt: string }> {
  return request('/api/users/' + encodeURIComponent(uid));
}

/** 修改用户ID(本组;全局唯一) */
export function renameUser(uid: string, name: string): Promise<void> {
  return request('/api/users/' + encodeURIComponent(uid), {
    method: 'PUT',
    body: JSON.stringify({ name }),
  });
}

export function getActivities(limit = 20, userId?: string | null): Promise<ActivityLog[]> {
  const u = userId ? '&userId=' + encodeURIComponent(userId) : '';
  return request<ActivityLog[]>('/api/activities?limit=' + limit + u);
}

export function deleteEntry(id: number): Promise<void> {
  return request('/api/clipboard/' + id, { method: 'DELETE' });
}

export function clearHistory(): Promise<void> {
  return request('/api/clipboard/history', { method: 'DELETE' });
}

export function sendToDevices(text: string, deviceIds: string[]): Promise<ClipboardEntry> {
  return request<ClipboardEntry>('/api/clipboard/send', {
    method: 'POST',
    body: JSON.stringify({ text, deviceIds, deviceId: deviceId(), deviceName: 'Web 用户端' }),
  });
}

export async function fetchImage(ref: string, signal?: AbortSignal): Promise<Blob> {
  const token = getToken();
  if (!token) throw new Error('请先登录');
  const res = await fetch('/api/images/' + ref, { headers: { Authorization: 'Bearer ' + token }, signal });
  if (!res.ok) throw new Error('图片不可用');
  return res.blob();
}

/** 本端设备标识(localStorage 持久化) */
export function deviceId(): string {
  let id = localStorage.getItem('clipsync_device_id');
  if (!id) {
    id = crypto.randomUUID();
    localStorage.setItem('clipsync_device_id', id);
  }
  return id;
}
