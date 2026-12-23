import assert from 'node:assert/strict';
import sharp from 'sharp';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

// 端点级回归:PUT /api/clipboard/{id} 与 POST /api/clipboard/batch 的字段语义,
// 桌面端收藏开关依赖"只提交 starred、不碰 remark"来避免清掉别的设备写的备注。
const port = 17_000 + Math.floor(Math.random() * 2_000);
const temp = await mkdtemp(join(tmpdir(), 'nexclip-metadata-'));
const base = `http://127.0.0.1:${port}`;

const enrollment = crypto.randomUUID();
const child = spawn(process.execPath, ['dist/server.js'], {
  cwd: new URL('..', import.meta.url),
  env: {
    ...process.env,
    SC_PORT: String(port),
    SC_DB_PATH: join(temp, 'syncclipboard.db'),
    SC_IMAGE_PATH: join(temp, 'images'),
    SC_MAX_HISTORY: '1000',
    SC_ENROLLMENT_CODE: enrollment,
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let output = '';
child.stdout.on('data', (c) => { output += c.toString(); });
child.stderr.on('data', (c) => { output += c.toString(); });

async function waitForHealth() {
  for (let i = 0; i < 80; i++) {
    try {
      if ((await fetch(`${base}/api/health`)).ok) return;
    } catch { /* starting */ }
    await delay(100);
  }
  throw new Error(`server did not start\n${output}`);
}

function deviceHeaders(id, token) {
  return { 'X-Device-Id': id, 'X-Device-Token': token, 'Content-Type': 'application/json' };
}

async function call(path, init = {}) {
  const res = await fetch(base + path, init);
  const text = await res.text();
  let body = null;
  if (text.trim()) { try { body = JSON.parse(text); } catch { body = text; } }
  return { res, body };
}

try {
  await waitForHealth();

  for (const path of ['/api/login', '/api/admin/licenses', '/api/admin/audit', '/api/users', '/api/stats']) {
    assert.equal((await call(path, { method: path === '/api/login' ? 'POST' : 'GET' })).res.status, 404);
  }
  const activate = (deviceId, authorizationCode) => call('/api/pair/activate', {
    method: 'POST', body: JSON.stringify({deviceId, authorizationCode}),
  });
  assert.equal((await activate('wrong', 'wrong')).res.status, 403);
  const first = await activate('first', enrollment);
  assert.equal(first.res.status, 200);
  const another = await activate('separate', enrollment);
  assert.notEqual(first.body.userId, another.body.userId);
  const invitation = await call('/api/pairing-codes', {
    method: 'POST', headers: deviceHeaders('first', first.body.deviceToken),
  });
  assert.equal(invitation.res.status, 200);
  const paired = await call('/api/pair', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({deviceId: 'dev-1', deviceName: 'Device 1', code: invitation.body.code, authorizationCode: enrollment}),
  });
  assert.equal(paired.res.status, 200, JSON.stringify(paired.body));
  assert.equal(paired.body.userId, first.body.userId);
  const deviceList = await call('/api/devices', {headers: {Authorization: 'Bearer '+first.body.token}});
  assert.deepEqual(deviceList.body.map(d=>d.id).sort(), ['dev-1','first']);
  const replay = await call('/api/pair', {method:'POST', body:JSON.stringify({deviceId:'repeat',code:invitation.body.code,authorizationCode:enrollment})});
  assert.equal(replay.res.status, 400);
  const token = paired.body.deviceToken;
  assert.ok(token);

  const original = await sharp({ create: { width: 1200, height: 600, channels: 3, background: '#abc' } }).png().toBuffer();
  const form = new FormData();
  form.append('deviceId', 'dev-1');
  form.append('file', new Blob([original], { type: 'image/png' }), 'fixture.png');
  const headers = { 'X-Device-Id': 'dev-1', 'X-Device-Token': token };
  const uploaded = await call('/api/clipboard/image', { method: 'POST', headers, body: form });
  assert.equal(uploaded.res.status, 200);
  assert.match(uploaded.body.contentHash, /^[a-f0-9]{64}$/);
  const imageUrl = base + '/api/images/' + uploaded.body.imageRef;
  assert.equal((await fetch(imageUrl)).status, 401);
  assert.equal((await fetch(imageUrl + '?thumbnail=1')).status, 401);
  const thumb = await fetch(imageUrl + '?thumbnail=1', { headers });
  assert.equal(thumb.headers.get('x-nexclip-thumbnail'), '1');
  const meta = await sharp(Buffer.from(await thumb.arrayBuffer())).metadata();
  assert.deepEqual([meta.width, meta.height], [320, 160]);
  const raw = await fetch(imageUrl, { headers });
  assert.equal(raw.headers.has('x-nexclip-thumbnail'), false);
  assert.deepEqual(Buffer.from(await raw.arrayBuffer()), original);

  // 造一条记录
  const push = await call('/api/clipboard', {
    method: 'PUT',
    headers: deviceHeaders('dev-1', token),
    body: JSON.stringify({ text: 'metadata-target', deviceId: 'dev-1', deviceName: 'Device 1' }),
  });
  assert.equal(push.res.status, 200, JSON.stringify(push.body));
  const id = push.body.id;
  assert.ok(id > 0);

  // 1) 只提交 remark
  const remarkOnly = await call(`/api/clipboard/${id}`, {
    method: 'PUT',
    headers: deviceHeaders('dev-1', token),
    body: JSON.stringify({ remark: '发票抬头' }),
  });
  assert.equal(remarkOnly.res.status, 200, JSON.stringify(remarkOnly.body));
  assert.equal(remarkOnly.body.remark, '发票抬头');
  assert.equal(remarkOnly.body.starred, false, '未提交 starred 时不应被置为 true');

  // 2) 只提交 starred(桌面端收藏开关的行为):必须保留已有备注
  const starOnly = await call(`/api/clipboard/${id}`, {
    method: 'PUT',
    headers: deviceHeaders('dev-1', token),
    body: JSON.stringify({ starred: true }),
  });
  assert.equal(starOnly.res.status, 200, JSON.stringify(starOnly.body));
  assert.equal(starOnly.body.starred, true);
  assert.equal(starOnly.body.remark, '发票抬头', '只收藏不应清空已有备注');

  // 3) 显式 remark: null 才清除备注,且不动 starred
  const clearRemark = await call(`/api/clipboard/${id}`, {
    method: 'PUT',
    headers: deviceHeaders('dev-1', token),
    body: JSON.stringify({ remark: null }),
  });
  assert.equal(clearRemark.res.status, 200, JSON.stringify(clearRemark.body));
  assert.equal(clearRemark.body.remark, null, '显式 null 应清除备注');
  assert.equal(clearRemark.body.starred, true, '清除备注不应重置收藏');

  // 4) 批量收藏同样必须保留备注
  const push2 = await call('/api/clipboard', {
    method: 'PUT',
    headers: deviceHeaders('dev-1', token),
    body: JSON.stringify({ text: 'batch-target', deviceId: 'dev-1', deviceName: 'Device 1' }),
  });
  const id2 = push2.body.id;
  await call(`/api/clipboard/${id2}`, {
    method: 'PUT',
    headers: deviceHeaders('dev-1', token),
    body: JSON.stringify({ remark: '批量备注' }),
  });
  const batch = await call('/api/clipboard/batch', {
    method: 'POST',
    headers: deviceHeaders('dev-1', token),
    body: JSON.stringify({ action: 'star', ids: [id2] }),
  });
  assert.equal(batch.res.status, 200, JSON.stringify(batch.body));
  assert.equal(batch.body.changed, 1);

  const afterBatch = await call(`/api/clipboard/${id2}`, {
    method: 'GET',
    headers: deviceHeaders('dev-1', token),
  });
  assert.equal(afterBatch.res.status, 200, JSON.stringify(afterBatch.body));
  assert.equal(afterBatch.body.starred, true);
  assert.equal(afterBatch.body.remark, '批量备注', '批量收藏不应清空备注');

  // 5) 历史列表返回 starred/remark,供跨端读取
  const history = await call('/api/clipboard/history?limit=50', {
    headers: deviceHeaders('dev-1', token),
  });
  assert.equal(history.res.status, 200);
  const found = history.body.items.find((e) => e.id === id2);
  assert.ok(found, '历史列表应包含该条目');
  assert.equal(found.starred, true);
  assert.equal(found.remark, '批量备注');

  const other = { Authorization: 'Bearer ' + another.body.token };
  const isolated = await call('/api/clipboard/history?userId=' + first.body.userId, { headers: other });
  assert.equal(isolated.body.total, 0);
  assert.equal((await call('/api/clipboard/' + id2, { headers: other })).res.status, 404);
  assert.equal((await call('/api/clipboard/history', { method: 'DELETE', headers: other })).res.status, 204);
  const kept = await call('/api/clipboard/history', { headers: deviceHeaders('dev-1', token) });
  assert.equal(kept.body.total, history.body.total);
  assert.equal((await call('/api/clipboard/history', { method: 'DELETE' })).res.status, 401);
} finally {
  child.kill('SIGTERM');
  await Promise.race([new Promise((r) => child.once('exit', r)), delay(2_000)]);
  await rm(temp, { recursive: true, force: true });
}

console.log('entry metadata regression passed');
