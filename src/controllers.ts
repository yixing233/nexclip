import type { IncomingMessage, ServerResponse } from 'node:http';
import { resolve, join, relative, isAbsolute } from 'node:path';
import sharp from 'sharp';
import { existsSync, readFileSync } from 'node:fs';
import type { AppConfig } from './config.js';
import { SERVER_VERSION } from './config.js';
import type { SyncService } from './service.js';
import { PairError } from './service.js';
import type { SessionStore, SessionPayload } from './sessions.js';
import { RateLimiter } from './rate.js';
import { parseMultipart } from './multipart.js';
import type { FileTransferService } from './fileTransfer.js';
import type { FileOfferService } from './fileOffers.js';
import type { FileRelayService } from './fileRelay.js';
import { clamp, randomHex, detectPlatform, extractClientIpv4, sha256Hex } from './util.js';
import { extractToken, extractDeviceId, extractDeviceToken } from './auth.js';

export interface Ctx {
  cfg: AppConfig;
  svc: SyncService;
  files: FileTransferService;
  offers: FileOfferService;
  relay: FileRelayService;
  sessions: SessionStore;
  rate: RateLimiter;
  latency: { add(us: number): void; avgMs: number; last12: number[] };
  url: URL;
  req: IncomingMessage;
  res: ServerResponse;
  actor: SessionPayload | null;
  /** Bearer 用户会话关联设备已被移除或重新配对。 */
  invalidDeviceSession: boolean;
}

export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(body));
}

export function sendNoContent(res: ServerResponse): void {
  res.statusCode = 204;
  res.end();
}

/**
 * 统一的 API 错误响应。
 *
 * code 是可选的机器可读错误码,供客户端做精确分支判断,避免"靠状态码 + 中文文案匹配"
 * 这种脆弱写法(客户端改文案或换语言就会失效)。
 * 用于设备凭证类错误和邀请制准入提示。
 * 老客户端只读 error 字段,新增 code 不破坏兼容。
 */
function sendApiError(res: ServerResponse, status: number, error: string, code?: string): void {
  sendJson(res, status, code ? { error, code } : { error });
}

/** 凭证类错误码:客户端据此决定是否清除本地配对状态。 */
export const CredentialErrorCode = {
  /** 请求没带设备凭证(客户端 bug 或从未配对):不应清除已有的有效凭证。 */
  Missing: 'credential_missing',
  /** 凭证存在但无效(被重置/已重新配对):需要用户重新配对。 */
  Invalid: 'credential_invalid',
  /** 设备已被移除(撤销):需要用户重新配对。 */
  Revoked: 'credential_revoked',
  /** 凭证有效但设备身份不匹配(403):属于客户端参数问题,不应清除凭证。 */
  IdentityMismatch: 'device_identity_mismatch',
} as const;

/** 读取请求体(带大小上限) */
export function readBody(req: IncomingMessage, limitBytes: number): Promise<Buffer> {
  return new Promise((resolvePromise, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > limitBytes) {
        reject(new Error('body-too-large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolvePromise(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

const IP_CT: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.bmp': 'image/bmp',
};

/** 主路由:/api/* 与 /SyncClipboard.json */
export async function handleApi(ctx: Ctx): Promise<boolean> {
  const { url, req, res, svc, cfg } = ctx;
  const p = url.pathname;
  const method = req.method ?? 'GET';
  const requestDeviceId = extractDeviceId(req);
  const requestDeviceToken = extractDeviceToken(req);
  const deviceActor = requestDeviceId && requestDeviceToken
    ? svc.authenticateDevice(requestDeviceId, requestDeviceToken)
    : null;
  const rejectDeviceCredential = (): boolean => {
    const status = svc.deviceCredentialStatus(requestDeviceId, requestDeviceToken);
    if (status === 'revoked') {
      sendApiError(res, 410, '设备已被移除,请重新配对', CredentialErrorCode.Revoked);
    } else if (status === 'missing') {
      sendApiError(res, 401, '缺少设备凭证,请先完成配对', CredentialErrorCode.Missing);
    } else {
      sendApiError(res, 401, '设备凭证无效,请重新配对', CredentialErrorCode.Invalid);
    }
    return false;
  };
  const requireDeviceOrSession = (): boolean => {
    if (ctx.actor || deviceActor) return true;
    if (ctx.invalidDeviceSession) {
      sendApiError(res, 410, '网页会话关联的设备已被移除或重新配对,请重新登录');
      return false;
    }
    return rejectDeviceCredential();
  };
  const rejectDeviceOrSessionCredential = (): boolean => {
    if (ctx.invalidDeviceSession) {
      sendApiError(res, 410, '网页会话关联的设备已被移除或重新配对,请重新登录');
      return false;
    }
    return rejectDeviceCredential();
  };
  const requireDeviceOnly = (): boolean => {
    if (deviceActor) return true;
    return rejectDeviceCredential();
  };
  const groupId = deviceActor?.UserId ?? ctx.actor?.userId ?? null;
  const canAccessRecord = (key: number | string) =>
    svc.ownsRecord(groupId, key);

  const mRelay = /^\/api\/file-offers\/([^/]+)\/relay\/([^/]+)$/.exec(p);
  if (mRelay && (method === 'PUT' || method === 'GET')) {
    if (!requireDeviceOnly()) return true;
    const offerId = decodeURIComponent(mRelay[1]);
    const targetDeviceId = decodeURIComponent(mRelay[2]);
    const offer = ctx.offers.get(offerId);
    if (!offer) { sendJson(res, 404, { error: 'offer 不存在或已过期' }); return true; }
    const direction = method === 'PUT' ? 'send' : 'receive';
    const auth = ctx.offers.authorizeRelay(offerId, deviceActor?.Id ?? null, targetDeviceId, direction);
    if (auth === 'not_found') { sendJson(res, 404, { error: 'offer 不存在或已过期' }); return true; }
    if (auth === 'forbidden') { sendJson(res, 403, { error: '无权访问该 relay' }); return true; }
    if (auth === 'invalid_state') { sendJson(res, 409, { error: 'offer 尚未被接受或传输方式不匹配' }); return true; }
    const declaredSize = Number(req.headers['content-length']);
    if (method === 'PUT' && (!Number.isSafeInteger(declaredSize) || declaredSize !== offer.size)) {
      sendJson(res, 400, { error: 'Content-Length 与 offer 不一致' }); return true;
    }
    if ((method === 'PUT' || method === 'GET') && req.headers['x-file-id'] && req.headers['x-file-id'] !== offer.fileId) {
      sendJson(res, 400, { error: 'X-File-Id 与 offer 不一致' }); return true;
    }
    if ((method === 'PUT' || method === 'GET') && req.headers['x-content-sha256'] && req.headers['x-content-sha256'] !== offer.contentHash) {
      sendJson(res, 400, { error: 'X-Content-Sha256 与 offer 不一致' }); return true;
    }
    if (method === 'GET' && req.headers['content-length'] && Number(req.headers['content-length']) !== 0) {
      sendJson(res, 400, { error: 'GET 请求体无效' }); return true;
    }
    if (method === 'PUT') await ctx.relay.send(offerId, targetDeviceId, offer.size, offer.fileId, offer.contentHash, req, res);
    else await ctx.relay.receive(offerId, targetDeviceId, offer.size, offer.fileId, offer.contentHash, req, res);
    return true;
  }

  const mRelayFailure = /^\/api\/file-offers\/([^/]+)\/fail$/.exec(p);
  if (mRelayFailure && method === 'POST') {
    if (!requireDeviceOnly()) return true;
    const body = await readBody(req, 8 * 1024);
    let json: Record<string, unknown> = {};
    try { if (body.length > 0) json = JSON.parse(body.toString('utf8')); } catch { sendJson(res, 400, { error: '无效的 JSON' }); return true; }
    const offerId = decodeURIComponent(mRelayFailure[1]);
    const targetDeviceId = typeof json.targetDeviceId === 'string' ? json.targetDeviceId.trim() : '';
    const message = typeof json.error === 'string' ? json.error.trim().slice(0, 512) : '接收端校验失败';
    if (!targetDeviceId) { sendJson(res, 400, { error: '缺少目标设备' }); return true; }
    const offer = ctx.offers.get(offerId);
    if (!offer) { sendJson(res, 404, { error: 'offer 不存在或已过期' }); return true; }
    const auth = ctx.offers.authorizeRelay(offerId, deviceActor?.Id ?? null, targetDeviceId, 'receive');
    if (auth === 'not_found') { sendJson(res, 404, { error: 'offer 不存在或已过期' }); return true; }
    if (auth === 'forbidden') { sendJson(res, 403, { error: '无权访问该 relay' }); return true; }
    if (auth === 'invalid_state') { sendJson(res, 409, { error: 'offer 尚未被接受或传输方式不匹配' }); return true; }
    ctx.relay.abort(offerId, targetDeviceId, message);
    sendJson(res, 200, { ok: true });
    return true;
  }

  const mOfferCancel = /^\/api\/file-offers\/([^/]+)\/cancel$/.exec(p);
  if (mOfferCancel && method === 'POST') {
    if (!requireDeviceOnly()) return true;
    const body = await readBody(req, 8 * 1024);
    let json: Record<string, unknown> = {};
    try { if (body.length > 0) json = JSON.parse(body.toString('utf8')); } catch { sendJson(res, 400, { error: '无效的 JSON' }); return true; }
    const offerId = decodeURIComponent(mOfferCancel[1]);
    const targetDeviceId = typeof json.targetDeviceId === 'string' ? json.targetDeviceId.trim() : null;
    const offer = ctx.offers.get(offerId);
    if (!offer) { sendJson(res, 404, { error: 'offer 不存在或已过期' }); return true; }
    const result = ctx.offers.cancel(offerId, {
      userId: deviceActor?.UserId ?? ctx.actor?.userId ?? null,
      deviceId: deviceActor?.Id ?? ctx.actor?.deviceId ?? null,
    }, targetDeviceId);
    if (result === 'not_found') { sendJson(res, 404, { error: 'offer 不存在或已过期' }); return true; }
    if (result === 'forbidden') { sendJson(res, 403, { error: '无权取消该 offer' }); return true; }
    if (result === 'invalid_state') { sendJson(res, 409, { error: 'offer 已完成或已结束' }); return true; }
    ctx.relay.cancel(offerId, targetDeviceId, '传输已取消');
    sendJson(res, 200, { ok: true });
    return true;
  }

  if (p === '/api/logout' && method === 'POST') {
    const token = extractToken(req);
    if (token) ctx.sessions.revoke(token);
    sendNoContent(res);
    return true;
  }

  // 当前会话信息(侧栏展示用户名/角色)
  if (p === '/api/me' && method === 'GET') {
    if (!ctx.actor) { sendJson(res, 401, { error: 'unauthorized' }); return true; }
    sendJson(res, 200, {
      role: ctx.actor.role,
      username: ctx.actor.username ?? null,
      userId: ctx.actor.userId ?? null,
      deviceId: ctx.actor.deviceId ?? null,
      version: SERVER_VERSION,
    });
    return true;
  }

  // ============ /api/clipboard ============
  if (p === '/api/clipboard' && method === 'GET') {
    if (!requireDeviceOrSession()) return true;
    const maxAgeRaw = url.searchParams.get('maxAgeSeconds');
    const maxAgeSeconds = maxAgeRaw ? Number(maxAgeRaw) : null;
    const userId = ctx.actor?.role === 'user'
      ? (ctx.actor.userId ?? null)
      : (deviceActor?.UserId ?? null);
    const cur = svc.getCurrent(userId);
    if (!cur) { sendNoContent(res); return true; }
    if (maxAgeSeconds && maxAgeSeconds > 0) {
      const ageSec = (Date.now() - new Date(cur.CreatedAt).getTime()) / 1000;
      if (ageSec > maxAgeSeconds) {
        sendNoContent(res);
        return true;
      }
    }
    sendJson(res, 200, toEntryDto(svc, cur));
    return true;
  }

  if (p === '/api/clipboard' && method === 'PUT') {
    if (!requireDeviceOrSession()) return true;
    // 上限 2MB:text 上限 500K 字符,加上可选的 256KB 富文本片段后 1MB 不够用
    const body = await readBody(req, 2 * 1024 * 1024);
    let json: Record<string, unknown>;
    try { json = JSON.parse(body.toString('utf8')); } catch { sendJson(res, 400, { error: '无效的 JSON' }); return true; }
    const text = typeof json.text === 'string' ? json.text.trim() : '';
    if (!text || text.length > 500_000) {
      sendJson(res, 400, { error: 'text 不能为空且不超过 500KB' });
      return true;
    }
    // 富文本片段可选:超限或非字符串时静默降级为纯文本(老客户端不带该字段)
    const rawHtml = typeof json.html === 'string' ? json.html : '';
    const html = rawHtml && rawHtml.length <= 262_144 ? rawHtml : null;
    const requestedId = typeof json.deviceId === 'string' && json.deviceId ? json.deviceId : 'web-' + randomHex(4);
    const deviceId = deviceActor?.Id ?? ctx.actor?.deviceId ?? requestedId;
    if (deviceActor && requestedId !== deviceActor.Id) { sendApiError(res, 403, '上传设备身份与凭证不匹配', CredentialErrorCode.IdentityMismatch); return true; }
    const deviceName = typeof json.deviceName === 'string' && json.deviceName ? json.deviceName : deviceId;
    const platform = typeof json.platform === 'string' ? json.platform : null;
    const version = typeof json.version === 'string' ? json.version : null;
    const isManual = Boolean(json.isManual);
    const { entry, unchanged } = svc.uploadText(text, html, deviceId, deviceName, platform, version, remoteIp(req), true, isManual);
    sendJson(res, 200, { ...entry, unchanged });
    return true;
  }

  if (p === '/api/clipboard/image' && method === 'POST') {
    if (!requireDeviceOrSession()) return true;
    const body = await readBody(req, cfg.maxImageSizeBytes + 64 * 1024).catch(() => { sendJson(res, 413, { error: '请求体过大' }); return null as unknown as Buffer; });
    if (!body) return true;
    const mp = parseMultipart(req.headers['content-type'], body);
    if (!mp.file || mp.file.data.length === 0) {
      sendJson(res, 400, { error: '缺少图片文件' });
      return true;
    }
    if (mp.file.data.length > cfg.maxImageSizeBytes) {
      sendJson(res, 400, { error: '图片超过大小限制(' + Math.floor(cfg.maxImageSizeBytes / 1024 / 1024) + 'MB)' });
      return true;
    }
    const requestedId = mp.fields.deviceId || 'web-' + randomHex(4);
    const deviceId = deviceActor?.Id ?? ctx.actor?.deviceId ?? requestedId;
    if (deviceActor && requestedId !== deviceActor.Id) { sendApiError(res, 403, '上传设备身份与凭证不匹配', CredentialErrorCode.IdentityMismatch); return true; }
    const deviceName = mp.fields.deviceName || deviceId;
    const explicitPlat = mp.fields.platform?.trim() || null;
    const platform = detectPlatform(explicitPlat, req.headers['user-agent'], deviceName);
    const version = mp.fields.version?.trim() || null;
    const isManual = mp.fields.isManual === 'true' || mp.fields.isManual === '1';
    const entry = svc.uploadImage(mp.file.filename || 'image', mp.file.data, deviceId, deviceName, remoteIp(req), platform, version, isManual);
    sendJson(res, 200, entry);
    return true;
  }

  // 旧的文件上传协议会把文件本体写入服务端存储。
  if (p === '/api/files/request' && method === 'POST') {
    if (!requireDeviceOrSession()) return true;
    sendJson(res, 410, { error: '文件上传已切换为点对点互传，请使用 /api/file-offers' });
    return true;
  }

  // 点对点文件信令:只登记短期内存 offer，文件本体不经服务端落盘。
  if (p === '/api/file-offers' && method === 'POST') {
    if (!requireDeviceOrSession()) return true;
    if (!ctx.rate.allow('file-offers:' + (ctx.actor?.userId ?? deviceActor?.Id ?? remoteIp(req)), 30, 60_000)) {
      sendJson(res, 429, { error: '操作过于频繁,请稍后再试' });
      return true;
    }
    const body = await readBody(req, 16 * 1024);
    let json: Record<string, unknown>;
    try { json = JSON.parse(body.toString('utf8')); } catch { sendJson(res, 400, { error: '无效的 JSON' }); return true; }
    const fileId = typeof json.fileId === 'string' ? json.fileId.trim() : '';
    const fileName = typeof json.fileName === 'string' ? json.fileName.trim() : '';
    const contentHash = typeof json.contentHash === 'string' ? json.contentHash.trim() : '';
    const size = typeof json.size === 'number' && Number.isSafeInteger(json.size) && json.size >= 0 ? json.size : -1;
    const rawTransferPort = typeof json.transferPort === 'number' ? json.transferPort : Number(json.transferPort);
    const transferPort = Number.isInteger(rawTransferPort) && rawTransferPort >= 1 && rawTransferPort <= 65_535 ? rawTransferPort : null;
    const transport = json.transport === 'lan' || (json.transport == null && transferPort !== null) ? 'lan' : 'relay';
    const rawTargets = Array.isArray(json.targetDeviceIds)
      ? json.targetDeviceIds.filter((x): x is string => typeof x === 'string' && !!x.trim()).map(x => x.trim())
      : [];
    const targetDeviceIds = [...new Set(rawTargets)];
    if (!fileId || fileId.length > 128) { sendJson(res, 400, { error: 'fileId 无效' }); return true; }
    if (!fileName || fileName.length > 512) { sendJson(res, 400, { error: 'fileName 无效' }); return true; }
    if (size < 0) { sendJson(res, 400, { error: 'size 无效' }); return true; }
    if (!contentHash || contentHash.length > 256) { sendJson(res, 400, { error: 'contentHash 无效' }); return true; }
    if (targetDeviceIds.length === 0) { sendJson(res, 400, { error: '缺少目标设备' }); return true; }
    if (transport === 'lan' && transferPort === null) {
      sendJson(res, 400, { error: 'transferPort 无效' });
      return true;
    }

    const senderDeviceId = deviceActor?.Id ?? ctx.actor?.deviceId ?? '';
    const senderUserId = deviceActor?.UserId ?? ctx.actor?.userId ?? null;
    const senderDeviceName = typeof json.deviceName === 'string' && json.deviceName.trim()
      ? json.deviceName.trim().slice(0, 128)
      : (deviceActor?.Name || senderDeviceId || '网页');
    const senderInfo = senderDeviceId ? svc.getDeviceConnectionInfo(senderDeviceId) : null;
    const senderIp = senderInfo?.ip ?? remoteIp(req);

    const targets = [];
    for (const targetId of targetDeviceIds) {
      const target = svc.getDeviceConnectionInfo(targetId);
      if (!target) { sendJson(res, 404, { error: '目标设备不存在:' + targetId }); return true; }
      if (senderUserId) {
        const targetRow = svc.getDevice(targetId);
        if (!targetRow || targetRow.UserId !== senderUserId) {
          sendJson(res, 403, { error: '无权向该设备发起传输' });
          return true;
        }
      }
      targets.push(target);
    }

    const offer = ctx.offers.create({
      fileId,
      fileName,
      size,
      contentHash,
      deviceId: senderDeviceId,
      deviceName: senderDeviceName,
      ip: senderIp,
      targetDeviceIds,
      transport,
      transferPort,
    }, senderUserId);
    sendJson(res, 200, { offer, targets });
    return true;
  }

  const mOfferComplete = /^\/api\/file-offers\/([^/]+)\/complete$/.exec(p);
  if (mOfferComplete && method === 'POST') {
    if (!requireDeviceOrSession()) return true;
    const body = await readBody(req, 8 * 1024);
    let json: Record<string, unknown> = {};
    if (body.length > 0) {
      try { json = JSON.parse(body.toString('utf8')); } catch { sendJson(res, 400, { error: '无效的 JSON' }); return true; }
    }
    const offerId = decodeURIComponent(mOfferComplete[1]);
    const targetDeviceId = typeof json.targetDeviceId === 'string' ? json.targetDeviceId : null;
    const currentOffer = ctx.offers.get(offerId);
    if (
      currentOffer?.transport === 'relay' &&
      targetDeviceId &&
      !ctx.relay.canComplete(offerId, targetDeviceId) &&
      !ctx.offers.isCompleted(offerId, targetDeviceId)
    ) {
      sendJson(res, 409, { error: 'relay 尚未完成接收校验' }); return true;
    }
    const result = ctx.offers.complete(offerId, {
      userId: deviceActor?.UserId ?? ctx.actor?.userId ?? null,
      deviceId: deviceActor?.Id ?? ctx.actor?.deviceId ?? null,
    }, targetDeviceId);
    if (result === 'not_found') { sendJson(res, 404, { error: 'offer 不存在或已过期' }); return true; }
    if (result === 'forbidden') { sendJson(res, 403, { error: '无权完成该 offer' }); return true; }
    if (result === 'invalid_state') { sendJson(res, 409, { error: 'offer 尚未被接受或已完成' }); return true; }
    if (targetDeviceId) ctx.relay.complete(offerId, targetDeviceId);
    sendJson(res, 200, { ok: true });
    return true;
  }

  const mOfferRespond = /^\/api\/file-offers\/([^/]+)\/(accept|reject)$/.exec(p);
  if (mOfferRespond && method === 'POST') {
    if (!requireDeviceOnly()) return true;
    const body = await readBody(req, 8 * 1024);
    if (body.length > 0) {
      try { JSON.parse(body.toString('utf8')); } catch { sendJson(res, 400, { error: '无效的 JSON' }); return true; }
    }
    const result = ctx.offers.respond(
      decodeURIComponent(mOfferRespond[1]),
      { userId: deviceActor?.UserId ?? null, deviceId: deviceActor?.Id ?? null },
      mOfferRespond[2] === 'accept',
    );
    if (result === 'not_found') { sendJson(res, 404, { error: 'offer 不存在或已过期' }); return true; }
    if (result === 'forbidden') { sendJson(res, 403, { error: '当前设备不是目标设备' }); return true; }
    if (result === 'already_resolved') { sendJson(res, 409, { error: '该设备已经处理过此请求' }); return true; }
    sendJson(res, 200, { ok: true, action: result });
    return true;
  }

  // 旧上传协议会把文件本体写入服务端存储。
  if (p === '/api/files' && method === 'POST') {
    if (!requireDeviceOrSession()) return true;
    sendJson(res, 410, { error: '文件上传已切换为点对点互传，请使用 /api/file-offers' });
    return true;
  }

  if (p === '/api/files' && method === 'GET') {
    if (!requireDeviceOrSession()) return true;
    const userId = deviceActor?.UserId ?? ctx.actor?.userId ?? null;
    const limit = Number(url.searchParams.get('limit') ?? 50);
    const offset = Number(url.searchParams.get('offset') ?? 0);
    const { items, total } = ctx.files.list(userId, Number.isFinite(limit) ? limit : 50, Number.isFinite(offset) ? offset : 0);
    sendJson(res, 200, { items, total });
    return true;
  }

  const mFileDownload = /^\/api\/files\/([0-9a-f]+)\/download$/.exec(p);
  // HEAD 支持:下载工具/浏览器预检常用 HEAD 探测大小,404 会让它们误判文件不存在
  if (mFileDownload && (method === 'GET' || method === 'HEAD')) {
    if (!requireDeviceOrSession()) return true;
    const row = ctx.files.getByFileId(mFileDownload[1]);
    if (!row) { sendJson(res, 404, { error: '文件不存在' }); return true; }
    // 用户组隔离:登录用户只能下载自己组里的文件
    const actorUserId = deviceActor?.UserId ?? ctx.actor?.userId ?? null;
    if (actorUserId && row.UserId && actorUserId !== row.UserId) {
      sendJson(res, 403, { error: '无权访问该文件' });
      return true;
    }
    const opened = ctx.files.openStream(row);
    if (!opened) { sendJson(res, 410, { error: '文件已丢失(可能被磁盘清理)' }); return true; }
    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Length', String(opened.size));
    // RFC 5987:非 ASCII 原名走 filename* 编码;ASCII 名直接给 filename
    const asciiFallback = row.FileName.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, '');
    res.setHeader('Content-Disposition',
      `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(row.FileName)}`);
    opened.stream.pipe(res);
    return true;
  }

  const mFileDelete = /^\/api\/files\/([0-9a-f]+)$/.exec(p);
  if (mFileDelete && method === 'DELETE') {
    if (!requireDeviceOrSession()) return true;
    const userId = deviceActor?.UserId ?? ctx.actor?.userId ?? null;
    const ok = ctx.files.delete(mFileDelete[1], userId);
    if (!ok) { sendJson(res, 404, { error: '文件不存在或无权删除' }); return true; }
    sendJson(res, 200, { ok: true });
    return true;
  }

  // 确认制传输:目标设备接受/拒绝。reject 时服务端立即删除文件。
  const mFileRespond = /^\/api\/files\/([0-9a-f]+)\/(accept|reject)$/.exec(p);
  if (mFileRespond && method === 'POST') {
    if (!requireDeviceOrSession()) return true;
    const responderDeviceId = deviceActor?.Id ?? ctx.actor?.deviceId ?? '';
    if (!responderDeviceId) { sendJson(res, 401, { error: 'unauthorized' }); return true; }
    const ok = ctx.files.respond(
      mFileRespond[1],
      responderDeviceId,
      mFileRespond[2] === 'accept',
      deviceActor?.UserId ?? ctx.actor?.userId ?? null,
    );
    if (!ok) { sendJson(res, 404, { error: '无待确认的文件传输,或设备不在目标列表' }); return true; }
    sendJson(res, 200, { ok: true, action: mFileRespond[2] });
    return true;
  }

  if (p === '/api/clipboard/history' && method === 'GET') {
    if (!requireDeviceOrSession()) return true;
    const offset = Number(url.searchParams.get('offset') ?? 0);
    const limit = Number(url.searchParams.get('limit') ?? 20);
    const userId = groupId;
    const q = url.searchParams.get('q');
    sendJson(res, 200, svc.getHistory(Number.isFinite(offset) ? offset : 0, Number.isFinite(limit) ? limit : 20, userId, q));
    return true;
  }

  if (p === '/api/clipboard/history' && method === 'DELETE') {
    if (!ctx.actor?.userId) { sendApiError(res, 403, '请先登录'); return true; }
    const userId = ctx.actor.userId;
    svc.clearHistory(userId);
    sendNoContent(res);
    return true;
  }

  if (p === '/api/clipboard/send' && method === 'POST') {
    if (!requireDeviceOrSession()) return true;
    const body = await readBody(req, 1024 * 1024);
    let json: Record<string, unknown>;
    try { json = JSON.parse(body.toString('utf8')); } catch { sendJson(res, 400, { error: '无效的 JSON' }); return true; }
    const text = typeof json.text === 'string' ? json.text.trim() : '';
    if (!text) { sendJson(res, 400, { error: 'text 不能为空' }); return true; }
    const requestedId = typeof json.deviceId === 'string' && json.deviceId ? json.deviceId : 'web-' + randomHex(4);
    const deviceId = deviceActor?.Id ?? ctx.actor?.deviceId ?? requestedId;
    if (deviceActor && requestedId !== deviceActor.Id) { sendApiError(res, 403, '上传设备身份与凭证不匹配', CredentialErrorCode.IdentityMismatch); return true; }
    const deviceName = typeof json.deviceName === 'string' && json.deviceName ? json.deviceName : (deviceActor?.Name ?? deviceId);
    const rawTargets = Array.isArray(json.deviceIds) ? json.deviceIds.filter((x): x is string => typeof x === 'string' && !!x.trim()) : [];
    const targets = [...new Set(rawTargets)];
    if (targets.some(id => !groupId || !svc.deviceForUser(id, groupId))) {
      sendJson(res, 403, { error: '只能发送到同一组的设备' });
      return true;
    }
    // 未指定目标 → 广播全员(旧行为);指定 → 只写库 + 定向通知
    const { entry } = svc.uploadText(text, null, deviceId, deviceName, deviceActor?.Platform ?? 'Web', null, remoteIp(req), targets.length === 0, true);
    if (targets.length > 0) {
      svc.broadcastTo(entry, new Set(targets));
    }
    sendJson(res, 200, entry);
    return true;
  }

  if (p === '/api/clipboard/batch' && method === 'POST') {
    if (!requireDeviceOrSession()) return true;
    const body = await readBody(req, 64 * 1024);
    let json: Record<string, unknown>;
    try { json = JSON.parse(body.toString('utf8')); } catch { sendJson(res, 400, { error: '无效的 JSON' }); return true; }
    const action = typeof json.action === 'string' ? json.action : '';
    const rawIds = Array.isArray(json.ids) ? json.ids : [];
    const ids = [...new Set(rawIds.filter((x): x is number => Number.isInteger(x) && x > 0))];
    if (action === 'star' || action === 'unstar') {
      const starred = action === 'star';
      let changed = 0;
      for (const id of ids) {
        if (!canAccessRecord(id) || !svc.getById(id)) continue;
        svc.updateEntryMetadata(id, { starred });
        changed++;
      }
      sendJson(res, 200, { changed });
      return true;
    }
    if (action === 'delete') {
      let changed = 0;
      for (const id of ids) {
        if (!canAccessRecord(id) || !svc.getById(id)) continue;
        svc.deleteEntry(id);
        changed++;
      }
      sendJson(res, 200, { changed });
      return true;
    }
    sendJson(res, 400, { error: '不支持的批量操作' });
    return true;
  }

  const mEntry = /^\/api\/clipboard\/(\d+)$/.exec(p);
  if (mEntry) {
    const id = Number(mEntry[1]);
    if (method === 'PUT') {
      if (!requireDeviceOrSession()) return true;
      const body = await readBody(req, 32 * 1024);
      if (!canAccessRecord(id)) { sendApiError(res, 404, '条目不存在'); return true; }
      let json: Record<string, unknown> = {};
      try { json = JSON.parse(body.toString('utf8')); } catch { sendJson(res, 400, { error: '无效的 JSON' }); return true; }
      // 只更新请求体里出现的字段:客户端收藏开关不带 remark,不能借机把它清空
      const patch: { starred?: boolean; remark?: string | null } = {};
      if ('starred' in json) patch.starred = Boolean(json.starred);
      if ('remark' in json) patch.remark = typeof json.remark === 'string' ? json.remark.slice(0, 4096) : null;
      const updated = svc.updateEntryMetadata(id, patch);
      if (!updated) { sendApiError(res, 404, '条目不存在'); return true; }
      sendJson(res, 200, updated);
      return true;
    }
    if (method === 'GET') {
      if (!requireDeviceOrSession()) return true;
      if (!canAccessRecord(id)) { sendApiError(res, 404, '条目不存在'); return true; }
      const e = svc.getById(id);
      if (!e) { res.statusCode = 404; res.end(); return true; }
      sendJson(res, 200, toEntryDto(svc, e));
      return true;
    }
    if (method === 'DELETE') {
      if (ctx.actor?.role === 'user' && !svc.ownsRecord(ctx.actor.userId ?? null, id)) {
        sendJson(res, 403, { error: '无权删除该条目' });
        return true;
      }
      svc.deleteEntry(id);
      sendNoContent(res);
      return true;
    }
  }

  // ============ /api/images/{**path} ============
  const mImg = /^\/api\/images\/(.+)$/.exec(p);
  if (mImg && method === 'GET') {
    if (!requireDeviceOrSession()) return true;
    res.setHeader('Cache-Control', 'private, no-store');
    const root = resolve(svc.getImageStoragePath());
    const full = resolve(join(root, decodeURIComponent(mImg[1])));
    const local = relative(root, full);
    if (!local || local.startsWith('..') || isAbsolute(local) || !canAccessRecord(local.replaceAll('\\', '/')) || !existsSync(full)) {
      res.statusCode = 404; res.end(); return true;
    }
    if (url.searchParams.get('thumbnail') === '1') {
      // Decode on libvips workers. Never send an original as a successful thumbnail.
      try {
        const thumbnail = await sharp(full, { limitInputPixels: 64 * 1024 * 1024 })
          .rotate().resize(320, 160, { fit: 'inside', withoutEnlargement: true })
          .png().toBuffer();
        res.setHeader('Content-Type', 'image/png');
        res.setHeader('X-NexClip-Thumbnail', '1');
        res.end(thumbnail);
      } catch {
        res.statusCode = 422;
        res.end();
      }
      return true;
    }
    const ext = full.slice(full.lastIndexOf('.')).toLowerCase();
    res.statusCode = 200;
    res.setHeader('Content-Type', IP_CT[ext] ?? 'application/octet-stream');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.end(readFileSync(full));
    return true;
  }

  // ============ /api/devices ============
  if (p === '/api/devices' && method === 'GET') {
    if (!requireDeviceOrSession()) return true;
    sendJson(res, 200, groupId ? svc.listDevices(groupId) : []);
    return true;
  }
  const mDev = /^\/api\/devices\/(.+)$/.exec(p);
  if (mDev) {
    const id = decodeURIComponent(mDev[1]);
    const targetDev = svc.getDevice(id);
    if (!targetDev || targetDev.RevokedAt) {
      res.statusCode = 404;
      res.end();
      return true;
    }

    const currentUserId = ctx.actor?.role === 'user' ? ctx.actor.userId : (deviceActor?.UserId ?? null);
    const isOwner = currentUserId && targetDev.UserId === currentUserId;
    const isSelfUnpaired = !currentUserId && deviceActor?.Id === id;

    if (!isOwner && !isSelfUnpaired) {
      sendApiError(res, 403, '无权操作该设备');
      return true;
    }

    if (method === 'PUT') {
      const body = await readBody(req, 64 * 1024);
      let name = '';
      try { name = String((JSON.parse(body.toString('utf8')) as { name?: unknown }).name ?? ''); } catch { /* 忽略 */ }
      if (!svc.renameDevice(id, name, targetDev.UserId ?? undefined)) { res.statusCode = 404; res.end(); return true; }
      sendNoContent(res);
      return true;
    }
    if (method === 'DELETE') {
      if (!svc.removeDevice(id, targetDev.UserId ?? undefined)) { res.statusCode = 404; res.end(); return true; }
      sendNoContent(res);
      return true;
    }
  }

  // 只接受服务端已验证的身份，禁止通过请求体自报用户组或自行注册设备。
  if (p === '/api/pairing-codes' && method === 'POST') {
    if (ctx.invalidDeviceSession && !deviceActor) { rejectDeviceOrSessionCredential(); return true; }
    if (!ctx.actor && !deviceActor) {
      if (requestDeviceToken) rejectDeviceCredential();
      else sendApiError(res, 403, '请先填写自建服务器接入码', 'authorization_required');
      return true;
    }
    if (!ctx.rate.allow('paircode:' + remoteIp(req), 30, 60_000)) {
      sendJson(res, 429, { error: '操作过于频繁,请稍后再试' });
      return true;
    }
    const body = await readBody(req, 64 * 1024);
    let suppliedId = '';
    if (body.length) {
      try {
        const j = JSON.parse(body.toString('utf8'));
        if (typeof j?.deviceId === 'string') suppliedId = j.deviceId.trim();
      } catch { sendJson(res, 400, { error: '无效的 JSON' }); return true; }
    }
    if (deviceActor && suppliedId && suppliedId !== deviceActor.Id) {
      sendApiError(res, 403, '设备身份不匹配', CredentialErrorCode.IdentityMismatch);
      return true;
    }
    try {
      const r = svc.generatePairingCode(
        {
          kind: 'device',
          id: deviceActor?.Id ?? ctx.actor?.deviceId ?? '',
          tokenHash: deviceActor?.Token ?? ctx.actor?.deviceTokenHash ?? '',
        },
      );
      const proto = req.headers['x-forwarded-proto'] || 'https';
      const host = req.headers['x-forwarded-host'] || req.headers.host || 'localhost';
      const origin = `${proto}://${host}`;
      const qrPayload = `${origin}/index?pairCode=${r.code}`;
      sendJson(res, 200, { ...r, qrPayload });
    } catch (e) {
      if (e instanceof PairError) { sendJson(res, e.status, { error: e.message }); return true; }
      throw e;
    }
    return true;
  }

  if ((p === '/api/pair' || p === '/api/pair/direct' || p === '/api/pair/activate') && method === 'POST') {
    res.setHeader('Cache-Control', 'no-store');
    if (!ctx.rate.allow('pair:' + remoteIp(req), 15, 60_000)) {
      sendJson(res, 429, { error: '尝试过于频繁,请稍后再试' });
      return true;
    }
    const body = await readBody(req, 64 * 1024);
    let json: Record<string, unknown>;
    try { json = JSON.parse(body.toString('utf8')); } catch { sendJson(res, 400, { error: '无效的 JSON' }); return true; }
    // 兼容 code 或 pairingCode 字段名
    const code = (typeof json.code === 'string' ? json.code : typeof json.pairingCode === 'string' ? json.pairingCode : '').trim().toUpperCase();
    const deviceId = typeof json.deviceId === 'string' ? json.deviceId.trim().slice(0, 64) : '';
    const deviceName = typeof json.deviceName === 'string' ? json.deviceName.trim().slice(0, 128) : '';
    const explicitPlat = typeof json.platform === 'string' ? json.platform.trim().slice(0, 32) : null;
    const platform = detectPlatform(explicitPlat, req.headers['user-agent'], deviceName);
    const version = typeof json.version === 'string' ? json.version.trim().slice(0, 64) : null;
    const authorization = typeof json.authorizationCode === 'string' ? json.authorizationCode.trim() : '';
    if ((!code && p !== '/api/pair/activate') || !deviceId) { sendJson(res, 400, { error: '配对码与设备ID不能为空' }); return true; }
    const currentHash = requestDeviceId === deviceId && requestDeviceToken ? sha256Hex(requestDeviceToken)
      : ctx.actor?.role === 'user' && ctx.actor.deviceId === deviceId ? ctx.actor.deviceTokenHash : undefined;
    try {
      const r = svc.pair(code, deviceId, deviceName, remoteIp(req), platform, version, authorization, currentHash);
      const sessionToken = ctx.sessions.create({
        role: 'user',
        userId: r.userId,
        username: r.userId,
        deviceId,
        deviceTokenHash: sha256Hex(r.deviceToken),
      }, 24 * 30);
      sendJson(res, 200, {
        status: 'approved',
        userId: r.userId,
        token: sessionToken,
        deviceToken: r.deviceToken,
      });
    } catch (e) {
      if (e instanceof PairError) { sendJson(res, e.status, { error: e.message }); return true; }
      throw e;
    }
    return true;
  }

  // 作废未完成配对码(open 状态): 免认证/设备/用户认证
  const mPairRevoke = /^\/api\/pairing-codes\/([^/]+)$/.exec(p);
  if (mPairRevoke && method === 'DELETE') {
    let actor: { kind: 'user'; userId: string } | { kind: 'device'; deviceId: string } | null = null;
    if (ctx.actor?.userId) actor = { kind: 'user', userId: ctx.actor.userId };
    else if (deviceActor) actor = { kind: 'device', deviceId: deviceActor.Id };
    else { rejectDeviceOrSessionCredential(); return true; }
    try {
      const ok = svc.revokePairingRequest(decodeURIComponent(mPairRevoke[1]).trim().toUpperCase(), actor);
      if (!ok) { sendApiError(res, 404, '配对码不存在、已处理或已过期'); return true; }
      sendNoContent(res);
    } catch (e) {
      if (e instanceof PairError) { sendJson(res, e.status, { error: e.message }); return true; }
      throw e;
    }
    return true;
  }

  const mUser = /^\/api\/users\/([^/]+)$/.exec(p);
  if (mUser && method === 'GET') {
    const uid = decodeURIComponent(mUser[1]);
    if (!(ctx.actor?.role === 'user' && ctx.actor.userId === uid)) {
      sendJson(res, 401, { error: 'unauthorized' }); return true;
    }
    const u = svc.getUser(uid);
    if (!u) { res.statusCode = 404; res.end(); return true; }
    sendJson(res, 200, u);
    return true;
  }
  if (mUser && method === 'PUT') {
    const uid = decodeURIComponent(mUser[1]);
    if (!(ctx.actor?.role === 'user' && ctx.actor.userId === uid)) {
      sendJson(res, 401, { error: 'unauthorized' }); return true;
    }
    const body = await readBody(req, 16 * 1024);
    let name = '';
    try { name = String((JSON.parse(body.toString('utf8')) as { name?: unknown }).name ?? ''); } catch { /* 忽略 */ }
    try {
      svc.renameUser(uid, name);
      sendNoContent(res);
    } catch (e) {
      if (e instanceof PairError) { sendJson(res, e.status, { error: e.message }); return true; }
      throw e;
    }
    return true;
  }
  if (p === '/api/activities' && method === 'GET') {
    const limit = Number(url.searchParams.get('limit') ?? 20);
    const userId = ctx.actor?.userId;
    if (!userId) { sendJson(res, 403, { error: '需要已配对的用户组' }); return true; }
    sendJson(res, 200, svc.listActivities(Number.isFinite(limit) ? limit : 20, userId));
    return true;
  }
  if (p === '/api/health' && method === 'GET') {
    sendJson(res, 200, { status: 'ok', version: SERVER_VERSION, time: new Date().toISOString() });
    return true;
  }

  // ============ 旧协议 /SyncClipboard.json ============
  if (p === '/SyncClipboard.json' && method === 'GET') {
    if (!requireDeviceOnly()) return true;
    const cur = svc.getCurrent(deviceActor!.UserId);
    if (!cur) { sendJson(res, 200, { text: '', deviceId: '', deviceName: '', createdAt: '' }); return true; }
    sendJson(res, 200, { text: cur.Text ?? '', deviceId: cur.DeviceId, deviceName: cur.DeviceName ?? '', createdAt: toIsoStr(cur.CreatedAt) });
    return true;
  }
  if (p === '/SyncClipboard.json' && method === 'PUT') {
    if (!requireDeviceOnly()) return true;
    const body = await readBody(req, 1024 * 1024);
    let json: Record<string, unknown>;
    try { json = JSON.parse(body.toString('utf8')); } catch { sendJson(res, 400, { error: '无效的 JSON' }); return true; }
    const text = typeof json.text === 'string' ? json.text.trim() : '';
    if (!text) { sendJson(res, 400, { error: 'text 不能为空' }); return true; }
    const deviceId = typeof json.deviceId === 'string' && json.deviceId ? json.deviceId : deviceActor!.Id;
    if (deviceId !== deviceActor!.Id) { sendApiError(res, 403, '上传设备身份与凭证不匹配', CredentialErrorCode.IdentityMismatch); return true; }
    const deviceName = typeof json.deviceName === 'string' && json.deviceName ? json.deviceName : 'Legacy Client';
    svc.uploadText(text, null, deviceId, deviceName, null, null, remoteIp(req), true);
    sendJson(res, 200, { ok: true });
    return true;
  }

  return false;
}

function toEntryDto(svc: SyncService, e: { Id: number; Type: string; Text: string | null; Html?: string | null; ImageRef: string | null; DeviceId: string; DeviceName: string | null; CreatedAt: string }) {
  const row = e as { Starred?: number | null; Remark?: string | null };
  return {
    id: e.Id, type: e.Type, text: e.Text, html: e.Html ?? null, imageRef: e.ImageRef,
    deviceId: e.DeviceId, deviceName: e.DeviceName, createdAt: toIsoStr(e.CreatedAt),
    // 与 PUT /api/clipboard/{id}、/api/clipboard/history 的条目结构保持一致,
    // 否则客户端从单条接口读到的条目会缺少收藏/备注字段
    starred: Boolean(row.Starred), remark: row.Remark ?? null,
  };
}

function toIsoStr(dbValue: string): string {
  return dbValue.replace(' ', 'T').replace('Z', '') + 'Z';
}

function remoteIp(req: IncomingMessage): string | null {
  return extractClientIpv4(req);
}
