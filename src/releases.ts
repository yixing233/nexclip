import publicKey from './update-public.b64?raw'
import { cdn, origin, item, defaultReleaseInfo, acceptsAndroidRelease, type Platform } from './releaseInfo'

const decode = (value: string) => Uint8Array.from(atob(value), char => char.charCodeAt(0))
export async function getRelease(platform: Platform, signal: AbortSignal) {
  const pinned = platform === 'android' ? defaultReleaseInfo.android : defaultReleaseInfo.windows
  const manifest = platform === 'android' ? 'stable-android-v2.json' : 'stable-windowsTauri.json'
  for (const base of [cdn, origin]) {
    if (signal.aborted) break
    const controller = new AbortController()
    const cancel = () => controller.abort()
    signal.addEventListener('abort', cancel)
    const timeout = setTimeout(cancel, 6000)
    try {
      const response = await fetch(`${base}/${manifest}`, { signal: controller.signal, credentials: 'omit' })
      if (!response.ok) continue
      const { payload, signature } = await response.json()
      const bytes = decode(payload)
      const key = await crypto.subtle.importKey('spki', decode(publicKey.trim()),
        { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify'])
      if (!await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, decode(signature), bytes)) continue
      const data = JSON.parse(new TextDecoder().decode(bytes))
      if (data.platform !== platform || typeof data.version !== 'string' || !/^[0-9a-f]{64}$/.test(data.sha256)
        || !Number.isSafeInteger(data.size) || data.size < 1) continue
      if (platform === 'android') {
        if (!acceptsAndroidRelease(data.version, data.versionCode, data.sha256)) continue
      } else if (!/^\d+\.\d+\.\d+(?:\.\d+)?$/.test(data.version)
        || ('v' + data.version).localeCompare(pinned.version, 'en', { numeric: true }) < 0) continue
      const result = item(platform, data.version, data.size, data.sha256, base)
      if (data.filename === result.filename) return result
    } catch { /* Fall back independently for each platform. */ }
    finally { clearTimeout(timeout); signal.removeEventListener('abort', cancel) }
  }
  return pinned
}
