import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { gzipSync } from 'node:zlib'

const dist = new URL('../dist/', import.meta.url)
const read = file => readFileSync(new URL(file, dist), 'utf8')
for (const page of ['index.html', 'landing.html']) {
  test(page + ' contains inert login forms and no eager console code', () => {
    const html = read(page)
    assert.match(html, /<template id="login-user"/)
    assert.doesNotMatch(html, /login-admin|autocomplete="current-password"/i)
    assert.equal(html.match(/inputmode="numeric"/gi)?.length, 6)
    assert.doesNotMatch(html, /rel="stylesheet"/)
    const scripts = [...html.matchAll(/(?:src|href)="\/(assets\/[^"]+\.js)"/g)]
    assert.equal(scripts.length, 1)
    const js = scripts.map(([, path]) => read(path)).join('\n')
    assert.ok(gzipSync(js).length < 16 * 1024, 'public entry exceeds 16 KiB gzip')
    assert.doesNotMatch(js, /\/hubs\/clipboard|\/api\/admin\/|react-dom\/client|ant-table/)
    assert.ok(!js.includes('/api/login') && js.includes('/api/pair/activate'))
  })
}
