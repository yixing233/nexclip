import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { openDb } from '../dist/db.js';
import { SyncService } from '../dist/service.js';

function fakeHub() {
  const noop = () => {};
  return {
    broadcastUpdated: noop,
    broadcastUpdatedTo: noop,
    broadcastCleared: noop,
    broadcastDevicesChanged: noop,
    disconnectDevice: noop,
    onlineDeviceIds: () => new Set(),
  };
}

function testConfig(dir, maxHistoryCount = 1000) {
  return {
    port: 0,
    maxHistoryCount,
    databasePath: join(dir, 'syncclipboard.db'),
    imageStoragePath: join(dir, 'images'),
    maxImageSizeBytes: 10 * 1024 * 1024,
    onlineThresholdSeconds: 120,
    webDist: null,
    pairingCodeTtlSeconds: 600,
    sessionTtlHours: 24,
    startedAt: new Date(),
    enrollmentCode: crypto.randomUUID(),
  };
}

async function makeEnv(t, maxHistoryCount = 1000) {
  const dir = await mkdtemp(join(tmpdir(), 'nexclip-idx-'));
  const cfg = testConfig(dir, maxHistoryCount);
  const db = openDb(cfg);
  t.after(async () => {
    db.close();
    await rm(dir, { recursive: true, force: true });
  });
  const svc = new SyncService(db, cfg, fakeHub());
  return { dir, cfg, db, svc };
}

test('openDb idempotently creates indexes on fresh and legacy-upgraded databases without backfilling UploadUserId', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'nexclip-upgrade-'));
  const dbPath = join(dir, 'legacy.db');
  let legacy = null;
  let db1 = null;
  let db2 = null;
  t.after(async () => {
    for (const handle of [db2, db1, legacy]) {
      try { handle?.close(); } catch { /* already closed */ }
    }
    await rm(dir, { recursive: true, force: true });
  });

  // Simulate an older EF Core / legacy SQLite DB missing incremental columns
  legacy = new DatabaseSync(dbPath);
  legacy.exec(`
    CREATE TABLE "Entries" (
      "Id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
      "Type" TEXT NOT NULL,
      "Text" TEXT NULL,
      "ImageRef" TEXT NULL,
      "ContentHash" TEXT NOT NULL,
      "DeviceId" TEXT NOT NULL,
      "DeviceName" TEXT NULL,
      "CreatedAt" TEXT NOT NULL
    );
    CREATE TABLE "Devices" (
      "Id" TEXT NOT NULL PRIMARY KEY,
      "Name" TEXT NOT NULL,
      "Platform" TEXT NOT NULL,
      "Ip" TEXT NULL,
      "Version" TEXT NULL,
      "LastSeenAt" TEXT NOT NULL
    );
    CREATE TABLE "Activities" (
      "Id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
      "Action" TEXT NOT NULL,
      "DeviceName" TEXT NOT NULL,
      "Content" TEXT NULL,
      "CreatedAt" TEXT NOT NULL
    );
    INSERT INTO "Devices" ("Id","Name","Platform","LastSeenAt") VALUES ('legacy-dev', 'LegacyPC', 'Windows', '2026-01-01 00:00:00');
    INSERT INTO "Entries" ("Type","Text","ImageRef","ContentHash","DeviceId","DeviceName","CreatedAt")
      VALUES ('Text', 'legacy-item', NULL, 'hash-legacy', 'legacy-dev', 'LegacyPC', '2026-01-01 00:00:00');
  `);
  legacy.close();

  const cfg = testConfig(dir);
  cfg.databasePath = dbPath;

  // First open upgrades schema and creates indexes; second open is idempotent
  db1 = openDb(cfg);
  db1.close();
  db1 = null;
  db2 = openDb(cfg);

  const indexes = new Set(
    db2.prepare(`SELECT name FROM sqlite_master WHERE type = 'index'`).all().map((r) => r.name),
  );
  for (const expected of [
    'IX_Entries_ImageRef',
    'IX_Entries_UploadUserId_Id',
    'IX_Entries_DeviceId_Id',
    'IX_Entries_Legacy_DeviceId_Id',
    'IX_Entries_Unstarred_Id',
    'IX_Devices_UserId_LastSeenAt',
    'IX_Activities_DeviceId_Id',
  ]) {
    assert.ok(indexes.has(expected), `expected index ${expected} to exist`);
  }

  // Legacy row UploadUserId must remain NULL (not backfilled)
  const row = db2.prepare('SELECT "UploadUserId" FROM "Entries" WHERE "ContentHash" = ?').get('hash-legacy');
  assert.equal(row.UploadUserId, null, 'legacy UploadUserId must not be backfilled');
});

test('EXPLAIN QUERY PLAN uses index SEARCH (no SCAN e / SCAN Entries) for hot queries', async (t) => {
  const { db } = await makeEnv(t);

  const plans = {
    ownsRecord_ImageRef: `
      SELECT 1 FROM "Entries" e
      JOIN "Devices" d ON d."Id" = e."DeviceId"
      WHERE e."ImageRef" = ?
        AND (e."UploadUserId" = ? OR (e."UploadUserId" IS NULL AND d."UserId" = ?))
      LIMIT 1`,
    ownsRecord_Id: `
      SELECT 1 FROM "Entries" e
      JOIN "Devices" d ON d."Id" = e."DeviceId"
      WHERE e."Id" = ?
        AND (e."UploadUserId" = ? OR (e."UploadUserId" IS NULL AND d."UserId" = ?))
      LIMIT 1`,
    getCurrent: `
      SELECT * FROM (
        SELECT * FROM (
          SELECT e.* FROM "Entries" e
          WHERE e."UploadUserId" = ?
          ORDER BY e."Id" DESC
          LIMIT 1
        )
        UNION ALL
        SELECT * FROM (
          SELECT e.* FROM "Devices" d
          CROSS JOIN "Entries" e ON e."DeviceId" = d."Id"
          WHERE d."UserId" = ? AND e."UploadUserId" IS NULL
          ORDER BY e."Id" DESC
          LIMIT 1
        )
      )
      ORDER BY "Id" DESC
      LIMIT 1`,
    getHistory_count: `
      SELECT (
        SELECT COUNT(*) FROM "Entries" e
        WHERE e."UploadUserId" = ?
      ) + (
        SELECT COUNT(*) FROM "Devices" d
        CROSS JOIN "Entries" e ON e."DeviceId" = d."Id"
        WHERE d."UserId" = ? AND e."UploadUserId" IS NULL
      ) AS c`,
    getHistory_page_ids: `
      SELECT "Id" FROM (
        SELECT "Id" FROM (
          SELECT e."Id" FROM "Entries" e
          WHERE e."UploadUserId" = ?
          ORDER BY e."Id" DESC
          LIMIT ?
        )
        UNION ALL
        SELECT "Id" FROM (
          SELECT e."Id" FROM "Devices" d
          CROSS JOIN "Entries" e ON e."DeviceId" = d."Id"
          WHERE d."UserId" = ? AND e."UploadUserId" IS NULL
          ORDER BY e."Id" DESC
          LIMIT ?
        )
      )
      ORDER BY "Id" DESC
      LIMIT ? OFFSET ?`,
    getHistory_page_rows: `
      SELECT * FROM "Entries"
      WHERE "Id" IN (?, ?, ?)
      ORDER BY "Id" DESC`,
    trimHistory: `
      SELECT "Id", "ImageRef" FROM "Entries"
      WHERE COALESCE("Starred", 0) = 0 AND "Id" > 0
      ORDER BY "Id" DESC
      LIMIT -1 OFFSET ?`,
    listDevices: `
      SELECT * FROM "Devices"
      WHERE "RevokedAt" IS NULL AND "UserId" = ?
      ORDER BY "LastSeenAt" DESC`,
    listActivities: `
      SELECT a.* FROM Activities a
      JOIN Devices d ON d.Id = a.DeviceId
      WHERE d.UserId = ?
      ORDER BY a.Id DESC
      LIMIT ?`,
  };

  for (const [name, sql] of Object.entries(plans)) {
    const details = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map((r) => String(r.detail));
    const joined = details.join('\n');
    assert.ok(
      details.some((d) => d.includes('SEARCH ')),
      `${name} should use index SEARCH:\n${joined}`,
    );
    assert.ok(
      !details.some((d) => /\bSCAN (e|Entries)\b/.test(d)),
      `${name} must not perform a table scan on Entries:\n${joined}`,
    );
  }
});

test('legacy UploadUserId IS NULL ownership works across read, batch, clear, and device regrouping', async (t) => {
  const { db, cfg, svc } = await makeEnv(t, 100);
  const p1 = svc.pair('', 'dev-1', 'Device 1', null, 'Windows', null, cfg.enrollmentCode);
  const p2 = svc.pair('', 'dev-2', 'Device 2', null, 'Android', null, cfg.enrollmentCode);
  const user1 = p1.userId;
  const user2 = p2.userId;

  // Modern row for user1
  const modern = svc.uploadText('modern-1', null, 'dev-1', 'Device 1', 'Windows', null, null, false).entry;

  // Legacy row (UploadUserId IS NULL) for dev-1 (belongs to user1)
  db.prepare(`
    INSERT INTO "Entries" ("Type","Text","ImageRef","ContentHash","DeviceId","DeviceName","IsManual","CreatedAt","Starred","UploadUserId")
    VALUES ('Image', 'legacy.png', '20260101/legacy.png', 'hash-l1', 'dev-1', 'Device 1', 0, '2026-01-01 00:00:01', 0, NULL)
  `).run();
  const legacyId = Number(db.prepare('SELECT last_insert_rowid() AS id').get().id);

  // Other user's row
  const other = svc.uploadText('other-1', null, 'dev-2', 'Device 2', 'Android', null, null, false).entry;

  assert.equal(svc.ownsRecord(user1, modern.id), true);
  assert.equal(svc.ownsRecord(user1, legacyId), true);
  assert.equal(svc.ownsRecord(user1, '20260101/legacy.png'), true);
  assert.equal(svc.ownsRecord(user2, legacyId), false);
  assert.equal(svc.ownsRecord(user2, '20260101/legacy.png'), false);

  // getCurrent picks highest Id across modern + legacy
  assert.equal(svc.getCurrent(user1)?.Id, legacyId);
  assert.equal(svc.getCurrent(user2)?.Id, other.id);

  // getHistory returns both modern and legacy rows in descending Id order
  const hist = svc.getHistory(0, 10, user1, null);
  assert.equal(hist.total, 2);
  assert.deepEqual(hist.items.map((x) => x.id), [legacyId, modern.id]);

  // Deep-page pagination (offset=1, limit=1) and past-end pagination (offset=2)
  const histPage2 = svc.getHistory(1, 1, user1, null);
  assert.equal(histPage2.total, 2);
  assert.deepEqual(histPage2.items.map((x) => x.id), [modern.id]);
  const histPastEnd = svc.getHistory(2, 10, user1, null);
  assert.equal(histPastEnd.total, 2);
  assert.deepEqual(histPastEnd.items, []);

  // Text search works across both branches
  const searchLegacy = svc.getHistory(0, 10, user1, 'legacy');
  assert.equal(searchLegacy.total, 1);
  assert.equal(searchLegacy.items[0].id, legacyId);

  // Batch star works on mixed modern, legacy, unauthorized, and non-existent IDs
  const starredCount = svc.batchSetStarred(user1, [modern.id, legacyId, other.id, 999999, modern.id], true);
  assert.equal(starredCount, 2);
  assert.equal(svc.getById(modern.id)?.Starred, 1);
  assert.equal(svc.getById(legacyId)?.Starred, 1);
  assert.equal(svc.getById(other.id)?.Starred, 0);

  // Remove dev-1 and re-pair into user2's group -> legacy row must be frozen to user1, NOT transferred to user2
  svc.removeDevice('dev-1', user1);
  const invite = svc.generatePairingCode({ kind: 'device', id: 'dev-2', tokenHash: svc.getDevice('dev-2').Token });
  svc.pair(invite.code, 'dev-1', 'Device 1', null, 'Windows', null, cfg.enrollmentCode);

  assert.equal(svc.ownsRecord(user2, legacyId), false, 'regrouped device must not transfer legacy history');
  assert.equal(svc.getHistory(0, 10, user2, null).total, 1);

  // clearHistory for user1 clears modern row and does not touch user2
  svc.clearHistory(user1);
  assert.equal(svc.getHistory(0, 10, user1, null).total, 0);
  assert.equal(svc.getHistory(0, 10, user2, null).total, 1);
});

test('batchDeleteEntries runs transactionally, chunks >500 IDs, deletes images, and calls trimHistory at most once', async (t) => {
  const { db, cfg, svc } = await makeEnv(t, 2000);
  const p1 = svc.pair('', 'dev-1', 'Device 1', null, 'Windows', null, cfg.enrollmentCode);
  const p2 = svc.pair('', 'dev-2', 'Device 2', null, 'Android', null, cfg.enrollmentCode);
  const user1 = p1.userId;

  const png = Buffer.from('89504e470d0a1a0a', 'hex');
  const img1 = svc.uploadImage('one.png', Buffer.concat([png, Buffer.from([1])]), 'dev-1', 'Device 1', null);
  const imgOther = svc.uploadImage('two.png', Buffer.concat([png, Buffer.from([2])]), 'dev-2', 'Device 2', null);
  assert.ok(existsSync(join(cfg.imageStoragePath, img1.imageRef)));
  assert.ok(existsSync(join(cfg.imageStoragePath, imgOther.imageRef)));

  // Seed 550 entries (> SQL_CHUNK_SIZE=500) for user1 inside a transaction
  const idsToDelete = [img1.id];
  db.exec('BEGIN IMMEDIATE');
  const ins = db.prepare(`
    INSERT INTO "Entries" ("Type","Text","ImageRef","ContentHash","DeviceId","DeviceName","IsManual","CreatedAt","Starred","UploadUserId")
    VALUES ('Text', ?, NULL, ?, 'dev-1', 'Device 1', 0, '2026-01-01 00:00:00', 0, ?)
  `);
  for (let i = 0; i < 550; i++) {
    const res = ins.run(`bulk-${i}`, `bulk-hash-${i}`, user1);
    idsToDelete.push(Number(res.lastInsertRowid));
  }
  db.exec('COMMIT');

  // Spy on trimHistory invocation count
  let trimCalls = 0;
  const origTrim = svc.trimHistory.bind(svc);
  svc.trimHistory = (...args) => {
    trimCalls++;
    return origTrim(...args);
  };

  // Mix authorized (>500), unauthorized (imgOther.id), non-existent, and duplicate IDs
  const changed = svc.batchDeleteEntries(user1, [...idsToDelete, imgOther.id, 9999999, img1.id]);
  assert.equal(changed, 551);
  assert.equal(trimCalls, 1, 'trimHistory should be called at most once per batch delete');

  assert.ok(!svc.getById(img1.id));
  assert.equal(existsSync(join(cfg.imageStoragePath, img1.imageRef)), false, 'deleted image file should be removed');
  assert.ok(svc.getById(imgOther.id), 'unauthorized entry must remain');
  assert.ok(existsSync(join(cfg.imageStoragePath, imgOther.imageRef)), 'unauthorized image file must remain');

  // Batch delete with only unauthorized/missing IDs should return 0 and not invoke trimHistory
  trimCalls = 0;
  assert.equal(svc.batchDeleteEntries(user1, [imgOther.id, 8888888]), 0);
  assert.equal(trimCalls, 0);
});

test('batchDeleteEntries logs per-device delete activities for mixed devices and cleans up images', async (t) => {
  const { db, cfg, svc } = await makeEnv(t, 100);
  const p1 = svc.pair('', 'dev-a', 'Desktop A', null, 'Windows', null, cfg.enrollmentCode);
  const invite = svc.generatePairingCode({ kind: 'device', id: 'dev-a', tokenHash: svc.getDevice('dev-a').Token });
  svc.pair(invite.code, 'dev-b', 'Phone B', null, 'Android', null, cfg.enrollmentCode);
  const pOther = svc.pair('', 'dev-other', 'Other PC', null, 'Linux', null, cfg.enrollmentCode);
  const user1 = p1.userId;

  const png = Buffer.from('89504e470d0a1a0a', 'hex');
  const a1 = svc.uploadText('from-a-1', null, 'dev-a', 'Desktop A', 'Windows', null, null, false).entry;
  const aImg = svc.uploadImage('a.png', Buffer.concat([png, Buffer.from([11])]), 'dev-a', 'Desktop A', null);
  const b1 = svc.uploadText('from-b-1', null, 'dev-b', 'Phone B', 'Android', null, null, false).entry;
  const b2 = svc.uploadText('from-b-2', null, 'dev-b', 'Phone B', 'Android', null, null, false).entry;
  const bImg = svc.uploadImage('b.png', Buffer.concat([png, Buffer.from([22])]), 'dev-b', 'Phone B', null);
  const otherImg = svc.uploadImage('other.png', Buffer.concat([png, Buffer.from([33])]), 'dev-other', 'Other PC', null);

  assert.ok(existsSync(join(cfg.imageStoragePath, aImg.imageRef)));
  assert.ok(existsSync(join(cfg.imageStoragePath, bImg.imageRef)));
  assert.ok(existsSync(join(cfg.imageStoragePath, otherImg.imageRef)));

  const changed = svc.batchDeleteEntries(user1, [a1.id, aImg.id, b1.id, b2.id, bImg.id, otherImg.id]);
  assert.equal(changed, 5);

  // Verify separate delete activities recorded per real device with exact counts
  const deleteActs = db.prepare(`
    SELECT "DeviceId", "DeviceName", "Content"
    FROM "Activities"
    WHERE "Action" = 'delete'
    ORDER BY "DeviceId" ASC
  `).all().map((r) => ({ ...r }));
  assert.deepEqual(deleteActs, [
    { DeviceId: 'dev-a', DeviceName: 'Desktop A', Content: '删除了 2 条剪贴板记录' },
    { DeviceId: 'dev-b', DeviceName: 'Phone B', Content: '删除了 3 条剪贴板记录' },
  ]);

  // Verify images for both deleted devices were cleaned up while other user's image remains
  assert.equal(existsSync(join(cfg.imageStoragePath, aImg.imageRef)), false);
  assert.equal(existsSync(join(cfg.imageStoragePath, bImg.imageRef)), false);
  assert.equal(existsSync(join(cfg.imageStoragePath, otherImg.imageRef)), true);
  assert.ok(svc.getById(otherImg.id));
  assert.equal(svc.getHistory(0, 10, pOther.userId, null).total, 1);
});

test('batchDeleteEntries rolls back DB changes and preserves image files on mid-transaction failure', async (t) => {
  const { db, cfg, svc } = await makeEnv(t, 100);
  const p1 = svc.pair('', 'dev-a', 'Desktop A', null, 'Windows', null, cfg.enrollmentCode);
  const invite = svc.generatePairingCode({ kind: 'device', id: 'dev-a', tokenHash: svc.getDevice('dev-a').Token });
  svc.pair(invite.code, 'dev-b', 'Phone B', null, 'Android', null, cfg.enrollmentCode);
  const user1 = p1.userId;

  const png = Buffer.from('89504e470d0a1a0a', 'hex');
  const aImg = svc.uploadImage('rollback-a.png', Buffer.concat([png, Buffer.from([41])]), 'dev-a', 'Desktop A', null);
  const bImg = svc.uploadImage('rollback-b.png', Buffer.concat([png, Buffer.from([42])]), 'dev-b', 'Phone B', null);
  const aText = svc.uploadText('keep-on-rollback', null, 'dev-a', 'Desktop A', 'Windows', null, null, false).entry;

  const origTrim = svc.trimHistory.bind(svc);
  svc.trimHistory = () => {
    throw new Error('simulated trim failure');
  };

  assert.throws(
    () => svc.batchDeleteEntries(user1, [aImg.id, bImg.id, aText.id]),
    /simulated trim failure/,
  );

  // Entries must be restored by ROLLBACK
  assert.ok(svc.getById(aImg.id), 'aImg entry must survive rollback');
  assert.ok(svc.getById(bImg.id), 'bImg entry must survive rollback');
  assert.ok(svc.getById(aText.id), 'aText entry must survive rollback');

  // No delete activity may be committed
  const deleteActs = db.prepare(`SELECT * FROM "Activities" WHERE "Action" = 'delete'`).all();
  assert.equal(deleteActs.length, 0, 'no delete activity should be committed after rollback');

  // Image files must NOT have been deleted since COMMIT never happened
  assert.equal(existsSync(join(cfg.imageStoragePath, aImg.imageRef)), true, 'aImg file must remain after rollback');
  assert.equal(existsSync(join(cfg.imageStoragePath, bImg.imageRef)), true, 'bImg file must remain after rollback');

  // Restore trimHistory and confirm DB is clean (not stuck in a transaction) and delete now succeeds
  svc.trimHistory = origTrim;
  assert.equal(svc.batchDeleteEntries(user1, [aImg.id, bImg.id, aText.id]), 3);
  assert.equal(existsSync(join(cfg.imageStoragePath, aImg.imageRef)), false);
  assert.equal(existsSync(join(cfg.imageStoragePath, bImg.imageRef)), false);
});

test('POST /api/clipboard/batch endpoint returns exact changed count for mixed authorized and unauthorized IDs', async (t) => {
  const port = 19_000 + Math.floor(Math.random() * 2_000);
  const temp = await mkdtemp(join(tmpdir(), 'nexclip-batch-http-'));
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
  t.after(async () => {
    child.kill('SIGTERM');
    await Promise.race([new Promise((r) => child.once('exit', r)), delay(2_000)]);
    await rm(temp, { recursive: true, force: true });
  });

  for (let i = 0; i < 80; i++) {
    try {
      if ((await fetch(`${base}/api/health`)).ok) break;
    } catch { /* starting */ }
    await delay(100);
  }

  const call = async (path, init = {}) => {
    const res = await fetch(base + path, init);
    const text = await res.text();
    return { res, body: text.trim() ? JSON.parse(text) : null };
  };
  const headers = (id, token) => ({ 'X-Device-Id': id, 'X-Device-Token': token, 'Content-Type': 'application/json' });

  const u1 = await call('/api/pair/activate', { method: 'POST', body: JSON.stringify({ deviceId: 'd1', authorizationCode: enrollment }) });
  const u2 = await call('/api/pair/activate', { method: 'POST', body: JSON.stringify({ deviceId: 'd2', authorizationCode: enrollment }) });

  const e1 = await call('/api/clipboard', { method: 'PUT', headers: headers('d1', u1.body.deviceToken), body: JSON.stringify({ text: 'a', deviceId: 'd1' }) });
  const e2 = await call('/api/clipboard', { method: 'PUT', headers: headers('d1', u1.body.deviceToken), body: JSON.stringify({ text: 'b', deviceId: 'd1' }) });
  const eOther = await call('/api/clipboard', { method: 'PUT', headers: headers('d2', u2.body.deviceToken), body: JSON.stringify({ text: 'c', deviceId: 'd2' }) });

  // Add remark to e1, then batch star [e1, e2, eOther, 99999]
  await call(`/api/clipboard/${e1.body.id}`, { method: 'PUT', headers: headers('d1', u1.body.deviceToken), body: JSON.stringify({ remark: 'keep-me' }) });
  const starRes = await call('/api/clipboard/batch', {
    method: 'POST',
    headers: headers('d1', u1.body.deviceToken),
    body: JSON.stringify({ action: 'star', ids: [e1.body.id, e2.body.id, eOther.body.id, 99999] }),
  });
  assert.equal(starRes.res.status, 200);
  assert.deepEqual(starRes.body, { changed: 2 });

  const e1After = await call(`/api/clipboard/${e1.body.id}`, { headers: headers('d1', u1.body.deviceToken) });
  assert.equal(e1After.body.starred, true);
  assert.equal(e1After.body.remark, 'keep-me');

  // Batch unstar
  const unstarRes = await call('/api/clipboard/batch', {
    method: 'POST',
    headers: headers('d1', u1.body.deviceToken),
    body: JSON.stringify({ action: 'unstar', ids: [e1.body.id, eOther.body.id] }),
  });
  assert.equal(unstarRes.res.status, 200);
  assert.deepEqual(unstarRes.body, { changed: 1 });

  // Batch delete
  const delRes = await call('/api/clipboard/batch', {
    method: 'POST',
    headers: headers('d1', u1.body.deviceToken),
    body: JSON.stringify({ action: 'delete', ids: [e1.body.id, e2.body.id, eOther.body.id, 99999] }),
  });
  assert.equal(delRes.res.status, 200);
  assert.deepEqual(delRes.body, { changed: 2 });

  const h1 = await call('/api/clipboard/history', { headers: headers('d1', u1.body.deviceToken) });
  const h2 = await call('/api/clipboard/history', { headers: headers('d2', u2.body.deviceToken) });
  assert.equal(h1.body.total, 0);
  assert.equal(h2.body.total, 1);

  // Invalid action preserves 400
  const badRes = await call('/api/clipboard/batch', {
    method: 'POST',
    headers: headers('d1', u1.body.deviceToken),
    body: JSON.stringify({ action: 'invalid', ids: [1] }),
  });
  assert.equal(badRes.res.status, 400);
});
