export type Platform = 'windowsTauri' | 'android'
export const cdn = 'https://update.157342.xyz/releases'
export const origin = 'https://nexclip.157342.xyz/releases'
export const repository = 'https://github.com/yixing233/nexclip'

export function item(platform: Platform, version: string, size: number, sha256: string, source = cdn) {
  const filename = platform === 'windowsTauri'
    ? `NexClip_Tauri_${version}_x64-setup.exe` : `NexClip_v${version}_Android.apk`
  const mirrorUrl = `${origin}/${filename}?v=${sha256.slice(0, 12)}`
  return {
    version: 'v' + version, filename, sha256,
    size: (size / 1048576).toFixed(1) + ' MB',
    serverUrl: source === cdn ? `${cdn}/${filename}` : mirrorUrl,
    mirrorUrl: source === cdn ? mirrorUrl : `${cdn}/${filename}`,
    releaseUrl: `${repository}/releases/tag/v${version}`,
    githubUrl: `${repository}/releases/download/v${version}/${filename}`,
  }
}

// Verified release pins keep both buttons usable while the manifests load.
export const defaultReleaseInfo = {
  windows: item('windowsTauri', '2.0.7.1', 6231243, '00e7e30b1ed62e738a6ae2453d16d64628581c2140eb71cf8cd9ffd907d9691d'),
  android: item('android', '20261222.02', 16601784, '0f11cc494802db54fb2d37b089cf1a6325381896e1cbb9de03720dba306eebcb'),
}
