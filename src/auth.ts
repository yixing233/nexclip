import type { IncomingMessage } from 'node:http';
import type { SessionStore } from './sessions.js';

/** 提取 Bearer header 或 query access_token */
export function extractToken(req: IncomingMessage): string {
  const auth = req.headers.authorization ?? '';
  if (auth.startsWith('Bearer ')) return auth.slice('Bearer '.length).trim();
  const u = new URL(req.url ?? '/', 'http://localhost');
  return u.searchParams.get('access_token') ?? '';
}

/** 设备 REST 凭证:设备 ID 与令牌分开传输,避免与网页会话 Bearer 混淆。 */
export function extractDeviceId(req: IncomingMessage): string {
  const value = req.headers['x-device-id'];
  return typeof value === 'string' ? value.trim() : '';
}

export function extractDeviceToken(req: IncomingMessage): string {
  const value = req.headers['x-device-token'];
  if (typeof value === 'string' && value.trim()) return value.trim();
  return '';
}

export function routeClass(method: string, p: string): 'open' | 'user' {
  if (
    (p === '/api/clipboard/history' && method === 'DELETE') ||
    p === '/api/me' ||
    p === '/api/activities' ||
    /^\/api\/users\//.test(p) ||
    (/^\/api\/clipboard\/\d+$/.test(p) && method === 'DELETE')
  ) return 'user';
  return 'open';
}

/** Web sessions are bound to paired devices. */
export function checkSession(req: IncomingMessage, sessions: SessionStore) {
  const token = extractToken(req);
  if (!token) return null;
  return sessions.validate(token);
}
