export type ThemeMode = 'light' | 'dark' | 'system'

export function getThemeMode(): ThemeMode {
  return (localStorage.getItem('clipsync_theme') as ThemeMode) ?? 'light'
}

export function setThemeMode(m: ThemeMode) {
  localStorage.setItem('clipsync_theme', m)
}

export function getToken(): string | null {
  return localStorage.getItem('clipsync_token');
}

export function getRole(): 'user' | null {
  const r = localStorage.getItem('clipsync_role');
  return r === 'user' ? r : null;
}

export function getUserId(): string | null {
  return localStorage.getItem('clipsync_user_id');
}

export function setSession(token: string, role: 'user', userId?: string, username?: string) {
  localStorage.setItem('clipsync_token', token);
  localStorage.setItem('clipsync_role', role);
  if (userId) localStorage.setItem('clipsync_user_id', userId);
  else localStorage.removeItem('clipsync_user_id');
  if (username) localStorage.setItem('clipsync_username', username);
  else localStorage.removeItem('clipsync_username');
}

export function getUsername(): string | null {
  return localStorage.getItem('clipsync_username');
}

export function setToken(t: string | null) {
  if (t) localStorage.setItem('clipsync_token', t);
  else {
    localStorage.removeItem('clipsync_token');
    localStorage.removeItem('clipsync_role');
    localStorage.removeItem('clipsync_user_id');
    localStorage.removeItem('clipsync_username');
  }
}

export async function readResponseSafely<T = unknown>(res: Response): Promise<{ data: T | null; text: string; invalidJson: boolean }> {
  // Response body is a one-shot stream. Always consume the original response exactly once.
  const text = await res.text();
  if (!text.trim()) return { data: null, text: '', invalidJson: false };
  try {
    return { data: JSON.parse(text) as T, text, invalidJson: false };
  } catch {
    return { data: null, text, invalidJson: true };
  }
}

/** 登出:注销会话令牌 */
export async function logout(): Promise<void> {
  const token = getToken();
  setToken(null);
  if (token) {
    try {
      await fetch('/api/logout', { method: 'POST', headers: { Authorization: 'Bearer ' + token } });
    } catch { /* 忽略 */ }
  }
}

/** 单向即入配对(方案 1 扫码直连 + 方案 2 纯 6 位数字验证码): 凭码直接准入并登录 */
export async function pairDirect(
  code: string,
  deviceName?: string,
  authorizationCode = ''
): Promise<{ status: string; userId: string; token: string; deviceToken: string }> {
  const newId = crypto.randomUUID();
  const res = await fetch(code ? '/api/pair' : '/api/pair/activate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      code: code.trim(),
      deviceId: newId,
      authorizationCode: authorizationCode.trim(),
      deviceName: deviceName || getDefaultDeviceName(),
      platform: getBrowserPlatform(),
    }),
  });
  const parsed = await readResponseSafely<{ status?: string; userId?: string; token?: string; deviceToken?: string; error?: string }>(res);
  if (!res.ok || !parsed.data?.token) {
    throw new Error(parsed.data?.error || `配对失败(${res.status})`);
  }
  localStorage.setItem('clipsync_device_id', newId);
  return parsed.data as { status: string; userId: string; token: string; deviceToken: string };
}

/** 智能检测当前浏览器所在平台 (精细区分电脑端与手机端) */
export function getBrowserPlatform(): string {
  if (typeof navigator === 'undefined') return 'Web (Browser)';
  const ua = navigator.userAgent.toLowerCase();
  if (ua.includes('android')) return 'Web (Android)';
  if (ua.includes('iphone') || ua.includes('ipod')) return 'Web (iOS)';
  if (ua.includes('ipad')) return 'Web (iPadOS)';
  if (ua.includes('windows nt') || ua.includes('windows')) return 'Web (Windows)';
  if (ua.includes('macintosh') || ua.includes('mac os')) return 'Web (macOS)';
  if (ua.includes('linux')) return 'Web (Linux)';
  return 'Web (Browser)';
}

/** 智能生成默认设备名称 */
export function getDefaultDeviceName(): string {
  if (typeof navigator === 'undefined') return 'Web 控制台';
  const ua = navigator.userAgent.toLowerCase();
  let browser = 'Web 浏览器';
  if (ua.includes('edg/')) browser = 'Edge';
  else if (ua.includes('chrome/')) browser = 'Chrome';
  else if (ua.includes('safari/') && !ua.includes('chrome')) browser = 'Safari';
  else if (ua.includes('firefox/')) browser = 'Firefox';

  if (ua.includes('android')) return `${browser} (Android 手机)`;
  if (ua.includes('iphone')) return `${browser} (iPhone)`;
  if (ua.includes('ipad')) return `${browser} (iPad)`;
  if (ua.includes('windows')) return `${browser} (Windows)`;
  if (ua.includes('macintosh') || ua.includes('mac os')) return `${browser} (Mac)`;
  if (ua.includes('linux')) return `${browser} (Linux)`;
  return `${browser} 端`;
}
