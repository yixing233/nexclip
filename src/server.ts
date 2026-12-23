import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { existsSync } from 'node:fs';
import { loadConfig } from './config.js';
import { openDb } from './db.js';
import { LatencyTracker } from './latency.js';
import { routeClass, checkSession, extractToken, extractDeviceId, extractDeviceToken } from './auth.js';
import { SessionStore } from './sessions.js';
import { RateLimiter } from './rate.js';
import { SignalRHub } from './signalr.js';
import { SyncService } from './service.js';
import { FileTransferService } from './fileTransfer.js';
import { FileOfferService } from './fileOffers.js';
import { FileRelayService } from './fileRelay.js';
import { handleApi, sendJson, CredentialErrorCode, type Ctx } from './controllers.js';
import { serveStatic } from './static.js';

const cfg = loadConfig();
const db = openDb(cfg);
const hub = new SignalRHub();
const sessions = new SessionStore(db);
const rate = new RateLimiter();
const svc = new SyncService(db, cfg, hub);
const files = new FileTransferService(db, cfg.imageStoragePath, hub);
const offers = new FileOfferService(hub, cfg.fileConsentTtlSeconds);
const relay = new FileRelayService(offers);
const latency = new LatencyTracker();

hub.onConnected = (deviceId, deviceName, platform, version, ip, transferPort) => svc.registerHubDevice(deviceId, deviceName, platform, version, ip, transferPort);

// 心跳:45s 刷新在线设备 LastSeenAt(与 .NET HubHeartbeatService 一致)
// 确认制文件互传:周期清扫超时未确认的 pending 文件(广播 FileDeleted,发送方显示已过期)
const consentSweepTimer = setInterval(() => {
  try {
    files.sweepExpiredPending(cfg.fileConsentTtlSeconds);
    offers.sweepExpired();
  } catch (e) { console.warn('[consent-sweep]', e); }
}, 30_000);
consentSweepTimer.unref();

const heartbeatTimer = setInterval(() => {
  try { svc.heartbeat(); } catch (e) { console.warn('[heartbeat]', e); }
}, 45_000);
heartbeatTimer.unref();

setInterval(() => {
  for (const id of hub.onlineDeviceIds()) {
    const d = svc.getDevice(id);
    if (!d?.Token || d.RevokedAt) hub.disconnectDevice(id);
  }
}, 5000).unref();

const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
  const started = performance.now();
  const url = new URL(req.url ?? '/', 'http://localhost');
  const p = url.pathname;

  // CORS(与 .NET 一致:放开)
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Accept, X-Device-Id, X-Device-Token, X-File-Id, X-Content-Sha256');
  res.setHeader('Access-Control-Allow-Methods', 'GET, PUT, POST, DELETE, OPTIONS');
  if (req.method === 'OPTIONS') {
    res.statusCode = 204;
    res.end();
    return;
  }

  const cls = routeClass(req.method ?? 'GET', p);
  let actor: ReturnType<typeof checkSession> = checkSession(req, sessions);
  let invalidDeviceSession = false;
  if (actor?.role === 'user') {
    const device = actor.deviceId ? svc.getDevice(actor.deviceId) : null;
    const validDeviceSession = !!device &&
      !device.RevokedAt &&
      !!device.UserId &&
      device.UserId === actor.userId &&
      !!device.Token &&
      device.Token === actor.deviceTokenHash;
    if (!validDeviceSession) {
      invalidDeviceSession = true;
      const sessionToken = extractToken(req);
      if (sessionToken) sessions.revoke(sessionToken);
      actor = null;
    }
  }
  if (cls !== 'open') {
    if (!actor) {
      res.statusCode = invalidDeviceSession ? 410 : 401;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify({ error: invalidDeviceSession
        ? '网页会话关联的设备已被移除或重新配对,请重新登录'
        : 'unauthorized' }));
      return;
    }
  }

  // negotiate(必须走统一鉴权:query access_token 也接受)
  if (p === '/hubs/clipboard/negotiate') {
    // 设备凭证优先从请求头读取,query 仅作为旧客户端的兜底。
    // 令牌放 URL 会进 nginx/反代 access log 与浏览器历史,而它是长期有效的凭证,
    // 必须让客户端有机会用头传递。桌面端(.NET SignalR)与 Android 都走 header。
    const hubDeviceId = extractDeviceId(req) || (url.searchParams.get('deviceId') ?? '');
    const hubDeviceToken = extractDeviceToken(req) || (url.searchParams.get('deviceToken') ?? '');
    const hubDevice = hubDeviceId && hubDeviceToken ? svc.authenticateDevice(hubDeviceId, hubDeviceToken) : null;
    if (!actor && !hubDevice) {
      // 与 REST 侧保持同一套语义:同样都是 401,只有 code 能让客户端判断
      // 「缺少凭证」(客户端自身问题,不该清空配对)与「凭证无效/已移除」(该重新配对)。
      // 2026-10-23 的线上故障正是卡在这条路径上:客户端只能看到 401,
      // 于是把仍然有效的本地凭证清掉了。
      const status = svc.deviceCredentialStatus(hubDeviceId, hubDeviceToken);
      if (status === 'revoked') {
        sendJson(res, 410, { error: '设备已被移除,请重新配对', code: CredentialErrorCode.Revoked });
      } else if (status === 'missing') {
        sendJson(res, 401, { error: '缺少设备凭证,请先完成配对', code: CredentialErrorCode.Missing });
      } else {
        sendJson(res, 401, { error: '设备凭证无效,请重新配对', code: CredentialErrorCode.Invalid });
      }
      return;
    }
    // 网页会话与设备连接均接收实时剪贴板推送与设备变更
    const boundDeviceId = hubDevice?.Id ?? actor?.deviceId ?? null;
    const boundUserId = hubDevice?.UserId ?? actor?.userId ?? null;
    const r = hub.negotiate(url, { mutedClipboard: false, deviceId: boundDeviceId, userId: boundUserId });
    sendJson(res, r.status, r.body);
    return;
  }

  // API / 旧协议
  const ctx: Ctx = { cfg, svc, files, offers, relay, sessions, rate, latency: latency as unknown as Ctx['latency'], url, req, res, actor, invalidDeviceSession };
  const handled = await handleApi(ctx).catch((e) => {
    if (e.message === 'body-too-large') {
      res.statusCode = 413;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify({ error: '请求体过大' }));
    } else {
      console.error('[api]', e);
      res.statusCode = 500;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify({ error: 'internal' }));
    }
    return true;
  });
  if (!handled) {
    if (url.pathname.startsWith('/api/')) { res.writeHead(404); res.end(); return; }
    // 静态托管 + SPA 回退
    const served = serveStatic(cfg.webDist, req, res);
    if (!served) {
      res.statusCode = 404;
      res.end();
    }
  }

  // 耗时采样(与 .NET 一致:仅 /api 且状态 < 400)
  const ms = performance.now() - started;
  if (p.startsWith('/api/') && res.statusCode < 400) {
    latency.add(Math.round(ms * 1000));
  }
});

// relay 允许长文件传输,请求超时需与 relay 自身的 30 分钟窗口一致。
// relay 响应会在配对后立即发送并定期保活,避免公网反代把长时间等待判定为超时。
server.requestTimeout = 35 * 60_000;
server.headersTimeout = 60_000;
server.keepAliveTimeout = 65_000;

hub.attach(server, (url, req) => {
  // 1. 优先通过 SignalR 协商产生的 connectionToken (id) 进行校验 (标准 Java/Android/JS SDK 行为)
  const connectionId = url.searchParams.get('id');
  if (connectionId) {
    const negotiated = hub.getNegotiated(connectionId);
    if (negotiated?.deviceId) {
      const d = svc.getDevice(negotiated.deviceId);
      if (!d?.Token || d.RevokedAt || d.UserId !== negotiated.userId) return null;
    }
    if (negotiated) return negotiated;
  }

  // 2. 直连携带设备凭证 (自定义 WebSocket 客户端行为)
  const deviceId = url.searchParams.get('deviceId') || extractDeviceId(req);
  const deviceToken = url.searchParams.get('deviceToken') || extractDeviceToken(req);
  if (deviceId && deviceToken && svc.authenticateDevice(deviceId, deviceToken)) {
    const dev = svc.getDevice(deviceId);
    return { deviceId, userId: dev?.UserId ?? null, mutedClipboard: false };
  }
  const sessionToken = extractToken(req);
  const session = sessionToken ? sessions.validate(sessionToken) : null;
  if (session?.role === 'user') {
    const device = session.deviceId ? svc.getDevice(session.deviceId) : null;
    if (!device || device.RevokedAt || device.UserId !== session.userId || !device.Token || device.Token !== session.deviceTokenHash) {
      if (sessionToken) sessions.revoke(sessionToken);
      return null;
    }
  }
  if (session) return { deviceId: session.deviceId ?? null, userId: session.userId ?? null, mutedClipboard: session.role === 'user' };
  return null;
});

server.listen(cfg.port, () => {
  console.log('[NexClip] 端口 ' + cfg.port + ', 设备令牌认证');
  console.log('[NexClip Node Server] 数据库: ' + cfg.databasePath);
  console.log('[NexClip Node Server] 静态托管: ' + (cfg.webDist && existsSync(cfg.webDist) ? cfg.webDist : '(未找到 web/dist)'));
});

// 优雅退出
for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    clearInterval(heartbeatTimer);
    hub.dispose();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500).unref();
  });
}
