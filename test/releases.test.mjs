import assert from 'node:assert/strict'
import test from 'node:test'
import { acceptsAndroidRelease, defaultReleaseInfo, item } from '../src/releaseInfo.ts'

test('the Android bridge and subsequent stable releases use versionCode', () => {
  const pin = defaultReleaseInfo.android
  assert.equal(acceptsAndroidRelease('20261224.01', 16, pin.sha256), true)
  assert.equal(acceptsAndroidRelease('1.0.0', 17, 'a'.repeat(64)), true)
  assert.equal(acceptsAndroidRelease('1.0.10', 27, 'a'.repeat(64)), true)
  assert.equal(item('android', '1.0.0', 123, pin.sha256).filename, 'NexClip_v1.0.0_Android.apk')
})

test('Android rejects rollback, conflicting pins and invalid stable metadata', () => {
  const hash = 'a'.repeat(64)
  for (const code of [15, 16, '17', 17.5, 2147483648, undefined]) {
    assert.equal(acceptsAndroidRelease('1.0.0', code, hash), false)
  }
  assert.equal(acceptsAndroidRelease('20261224.01', 16, hash), false)
  for (const version of ['1.0', '01.0.0', '1.0.0-rc.1', '2.0.7.3', '../1.0.0']) {
    assert.equal(acceptsAndroidRelease(version, 17, hash), false)
  }
})
