import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { gzipSync } from 'node:zlib'
import test from 'node:test'

const dist = new URL('../dist/', import.meta.url)
const page = new URL('landing.html', dist)
const html = readFileSync(existsSync(page) ? page : new URL('index.html', dist), 'utf8')

test('home renders navigation and both pinned downloads without JavaScript', () => {
  assert.match(html, /<h1[^>]*>跨平台剪贴板秒级同步系统/)
  for (const path of ['/index', '#clients']) assert.ok(html.includes('href="' + path + '"'))
  assert.match(html, /href="https:\/\/update\.157342\.xyz\/releases\/[^"]+\.exe"/)
  assert.match(html, /href="https:\/\/update\.157342\.xyz\/releases\/[^"]+\.apk"/)
  assert.doesNotMatch(html, /rel="stylesheet"/)
  assert.ok(gzipSync(html).length < 16 * 1024)
})

test('public home omits admin links and the admin sign-in form', () => {
  assert.doesNotMatch(html, /href="\/pro\b|管理后台|login-admin|admin-link|autocomplete="current-password"/i)
})

test('home scripts exclude the application bundle and still verify releases', () => {
  const scripts = [...html.matchAll(/(?:src|href)="\/(assets\/[^"]+\.js)"/g)]
  assert.ok(scripts.length)
  const js = scripts.map(([, path]) => readFileSync(new URL(path, dist), 'utf8')).join('\n')
  assert.ok(gzipSync(js).length < 16 * 1024, 'home JS exceeds 16 KiB compressed')
  assert.match(js, /subtle\.verify/)
  assert.doesNotMatch(js, /\/hubs\/clipboard|\/api\/admin\//)
  assert.doesNotMatch(readFileSync(new URL('index.html', dist), 'utf8'), /<h1/)
})
