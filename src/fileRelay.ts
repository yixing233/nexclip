import type { IncomingMessage, ServerResponse } from 'node:http';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { FileOfferService } from './fileOffers.js';

interface RelaySession {
  key: string;
  offerId: string;
  targetDeviceId: string;
  size: number;
  fileId: string;
  contentHash: string;
  senderRequest: IncomingMessage | null;
  senderResponse: ServerResponse | null;
  receiverRequest: IncomingMessage | null;
  receiverResponse: ServerResponse | null;
  timer: NodeJS.Timeout;
  heartbeat: NodeJS.Timeout | null;
  paired: boolean;
  forwardingDone: boolean;
  settled: boolean;
}

const PAIR_TIMEOUT_MS = 90_000;
const CONFIRM_TIMEOUT_MS = 120_000;
const TRANSFER_TIMEOUT_MS = 30 * 60_000;

/** In-memory HTTP stream bridge. File bytes are never accumulated or persisted. */
export class FileRelayService {
  private readonly sessions = new Map<string, RelaySession>();

  constructor(private readonly offers: FileOfferService) {}

  async send(offerId: string, targetDeviceId: string, size: number, fileId: string, contentHash: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const session = this.getOrCreate(offerId, targetDeviceId, size, fileId, contentHash);
    if (!session || session.senderRequest) {
      this.reject(res, session ? 409 : 409, 'relay 已存在或文件大小不匹配');
      return;
    }
    session.senderRequest = req;
    session.senderResponse = res;
    res.on('close', () => {
      if (!res.writableEnded) this.fail(session, 502, '发送端已断开');
    });
    req.on('aborted', () => this.fail(session, 502, '发送端已断开'));
    this.pair(session);
    await new Promise<void>((resolve) => {
      session.senderResponse!.once('finish', resolve);
      session.senderResponse!.once('close', resolve);
    });
  }

  async receive(offerId: string, targetDeviceId: string, size: number, fileId: string, contentHash: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const session = this.getOrCreate(offerId, targetDeviceId, size, fileId, contentHash);
    if (!session || session.receiverRequest) {
      this.reject(res, 409, 'relay 已存在或文件大小不匹配');
      return;
    }
    session.receiverRequest = req;
    session.receiverResponse = res;
    req.on('aborted', () => this.fail(session, 502, '接收端已断开'));
    res.on('close', () => {
      if (!res.writableEnded) this.fail(session, 502, '接收端已断开');
    });
    this.pair(session);
    await new Promise<void>((resolve) => {
      res.once('finish', resolve);
      res.once('close', resolve);
    });
  }

  complete(offerId: string, targetDeviceId: string): boolean {
    const key = this.key(offerId, targetDeviceId);
    const session = this.sessions.get(key);
    if (!session?.paired || !session.forwardingDone || session.settled) return false;
    session.settled = true;
    clearTimeout(session.timer);
    this.stopHeartbeat(session);
    this.sessions.delete(key);
    this.finishSender(session, { ok: true });
    return true;
  }

  canComplete(offerId: string, targetDeviceId: string): boolean {
    const session = this.sessions.get(this.key(offerId, targetDeviceId));
    return Boolean(session?.paired && session.forwardingDone && !session.settled);
  }

  /** 接收端校验失败时立即结束发送端请求,避免发送端等待确认超时。 */
  abort(offerId: string, targetDeviceId: string, message: string): boolean {
    const session = this.sessions.get(this.key(offerId, targetDeviceId));
    if (!session || session.settled) return false;
    this.fail(session, 502, message || '接收端校验失败');
    return true;
  }

  cancel(offerId: string, targetDeviceId: string | null, message = '传输已取消'): boolean {
    const sessions = [...this.sessions.values()].filter((session) =>
      session.offerId.toLowerCase() === offerId.toLowerCase()
      && (!targetDeviceId || session.targetDeviceId.toLowerCase() === targetDeviceId.toLowerCase()),
    );
    for (const session of sessions) this.fail(session, 499, message);
    return sessions.length > 0;
  }

  private getOrCreate(offerId: string, targetDeviceId: string, size: number, fileId: string, contentHash: string): RelaySession | null {
    const key = this.key(offerId, targetDeviceId);
    let session = this.sessions.get(key);
    if (session) return session.size === size && session.fileId === fileId && session.contentHash === contentHash && !session.settled ? session : null;
    session = {
      key, offerId, targetDeviceId, size, fileId, contentHash,
      senderRequest: null, senderResponse: null, receiverRequest: null, receiverResponse: null,
      timer: setTimeout(() => this.fail(session!, 504, 'relay 等待超时'), PAIR_TIMEOUT_MS),
      heartbeat: null,
      paired: false, forwardingDone: false, settled: false,
    };
    session.timer.unref();
    this.sessions.set(key, session);
    return session;
  }

  private pair(session: RelaySession): void {
    if (session.paired || !session.senderRequest || !session.senderResponse || !session.receiverResponse) return;
    if (!this.offers.beginRelay(session.offerId, session.targetDeviceId)) {
      this.fail(session, 409, 'offer 状态已变化');
      return;
    }
    session.paired = true;
    clearTimeout(session.timer);
    session.timer = setTimeout(() => this.fail(session, 504, 'relay 传输或确认超时'), TRANSFER_TIMEOUT_MS);
    session.timer.unref();

    const receiver = session.receiverResponse;
    const sender = session.senderResponse;
    sender.statusCode = 200;
    sender.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
    sender.setHeader('Cache-Control', 'no-store');
    sender.setHeader('X-Accel-Buffering', 'no');
    sender.flushHeaders();
    sender.write(JSON.stringify({ state: 'started' }) + '\n');
    session.heartbeat = setInterval(() => {
      if (!sender.destroyed && !sender.writableEnded) sender.write(JSON.stringify({ state: 'heartbeat' }) + '\n');
    }, 15_000);
    session.heartbeat.unref();

    receiver.statusCode = 200;
    receiver.setHeader('Content-Type', 'application/octet-stream');
    receiver.setHeader('Content-Length', String(session.size));
    receiver.setHeader('X-File-Id', session.fileId);
    receiver.setHeader('X-Content-Sha256', session.contentHash);
    receiver.setHeader('Cache-Control', 'no-store');
    receiver.setHeader('X-Accel-Buffering', 'no');
    receiver.flushHeaders();

    let received = 0;
    const lengthGuard = new Transform({
      highWaterMark: 1024 * 1024,
      transform(chunk: Buffer, _encoding, callback) {
        received += chunk.length;
        if (received > session.size) callback(new Error('relay body exceeds offer size'));
        else callback(null, chunk);
      },
      flush(callback) {
        callback(received === session.size ? undefined : new Error('relay body size mismatch'));
      },
    });
    const markForwardingDone = () => {
      if (session.settled || session.forwardingDone) return;
      session.forwardingDone = true;
      clearTimeout(session.timer);
      session.timer = setTimeout(() => this.fail(session, 504, '接收端确认超时'), CONFIRM_TIMEOUT_MS);
      session.timer.unref();
    };
    receiver.once('finish', markForwardingDone);
    void pipeline(session.senderRequest!, lengthGuard, receiver).then(markForwardingDone).catch(() => {
      this.fail(session, 502, 'relay 流中断');
    });
  }

  private fail(session: RelaySession, status: number, message: string): void {
    if (session.settled) return;
    session.settled = true;
    clearTimeout(session.timer);
    this.stopHeartbeat(session);
    this.sessions.delete(session.key);
    this.offers.endRelay(session.offerId, session.targetDeviceId);
    const senderResponse = session.senderResponse;
    if (senderResponse && !senderResponse.headersSent && !senderResponse.destroyed) this.reject(senderResponse, status, message);
    else if (senderResponse && !senderResponse.writableEnded) this.finishSender(session, { ok: false, error: message });
    const receiverResponse = session.receiverResponse;
    if (receiverResponse && !receiverResponse.headersSent && !receiverResponse.destroyed) {
      this.reject(receiverResponse, status, message);
    } else if (receiverResponse && !receiverResponse.writableEnded) {
      receiverResponse.destroy();
    }
    if (session.senderRequest && !session.senderRequest.destroyed && !session.senderRequest.complete) session.senderRequest.destroy();
  }

  private reject(res: ServerResponse, status: number, error: string): void {
    if (res.headersSent || res.destroyed) return;
    res.statusCode = status;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({ error }));
  }

  private finishSender(session: RelaySession, result: { ok: boolean; error?: string }): void {
    const response = session.senderResponse;
    if (!response || response.destroyed || response.writableEnded) return;
    response.end(JSON.stringify(result) + '\n');
  }

  private stopHeartbeat(session: RelaySession): void {
    if (session.heartbeat) clearInterval(session.heartbeat);
    session.heartbeat = null;
  }

  private key(offerId: string, targetDeviceId: string): string {
    return `${offerId.toLowerCase()}:${targetDeviceId.toLowerCase()}`;
  }
}
