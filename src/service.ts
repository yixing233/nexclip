import { mkdirSync, existsSync, writeFileSync, unlinkSync } from 'node:fs';
import { timingSafeEqual } from 'node:crypto';
import { join, extname, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { AppConfig } from './config.js';
import type { EntryRow, DeviceRow, ActivityRow, PairingRequestRow } from './db.js';
import { dbNow, toIso, sha256Hex, sha256Bytes, truncate, clamp, randomHex, randomCode, randomNumericCode, detectPlatform } from './util.js';
import type { SignalRHub } from './signalr.js';

export interface EntryDto {
  contentHash?: string;
  id: number; type: string; text: string | null; html: string | null; imageRef: string | null;
  deviceId: string; deviceName: string | null; isManual: boolean; createdAt: string;
  starred: boolean; remark: string | null;
}

/** 配对业务错误(status + 中文提示,与设计文档错误码一致) */
export class PairError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
  }
}

export type PairingRequestActor =
  | { kind: 'user'; userId: string }
  | { kind: 'device'; deviceId: string };

export interface DeviceConnectionDto {
  id: string;
  name: string;
  ip: string | null;
  transferPort: number | null;
  online: boolean;
}

const SQL_CHUNK_SIZE = 500;

function chunkArray<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

export class SyncService {
  private maxHistoryCount: number;
  /** 当前进程内最近一次连接上报的端口/地址。设备行已有 IP 时仍优先使用设备行。 */
  private readonly connectionMeta = new Map<string, { ip: string | null; transferPort: number | null }>();

  constructor(
    private readonly db: DatabaseSync,
    private readonly cfg: AppConfig,
    private readonly hub: SignalRHub,
  ) {
    this.maxHistoryCount = cfg.maxHistoryCount;
  }

  getImageStoragePath(): string {
    return this.cfg.imageStoragePath;
  }
  // ---------- 条目序列化 ----------
  private toDto(e: EntryRow): EntryDto {
    return {
      id: e.Id, type: e.Type, text: e.Text, html: e.Html ?? null, imageRef: e.ImageRef,
      ...(e.Type === 'Image' ? { contentHash: e.ContentHash.toLowerCase() } : {}),
      deviceId: e.DeviceId, deviceName: e.DeviceName, isManual: Boolean(e.IsManual), createdAt: toIso(e.CreatedAt),
      starred: Boolean(e.Starred), remark: e.Remark ?? null,
    };
  }

  private lastInsertId(): number {
    return Number((this.db.prepare('SELECT last_insert_rowid() AS id').get() as { id: number }).id);
  }

  // ---------- 查询 ----------
  getCurrent(userId: string | null): EntryRow | null {
    if (!userId) return null;
    return this.db.prepare(`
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
      LIMIT 1
    `).get(userId, userId) as unknown as EntryRow | null;
  }

  getById(id: number): EntryRow | null {
    return this.db.prepare('SELECT * FROM "Entries" WHERE "Id" = ?').get(id) as unknown as EntryRow | null;
  }

  ownsRecord(userId: string | null, key: number | string): boolean {
    if (!userId) return false;
    const field = typeof key === 'number' ? 'Id' : 'ImageRef';
    return !!this.db.prepare(`
      SELECT 1 FROM "Entries" e
      JOIN "Devices" d ON d."Id" = e."DeviceId"
      WHERE e."${field}" = ?
        AND (e."UploadUserId" = ? OR (e."UploadUserId" IS NULL AND d."UserId" = ?))
      LIMIT 1
    `).get(key, userId, userId);
  }

  getHistory(offset: number, limit: number, userId: string | null, q: string | null = null): { items: EntryDto[]; total: number } {
    limit = clamp(limit, 1, 200);
    offset = Math.max(0, offset);
    // 文本搜索:LIKE 转义 %/_
    const like = q && q.trim() ? '%' + q.trim().replace(/[\\%_]/g, ch => '\\' + ch) + '%' : null;
    if (!userId) return { items: [], total: 0 };
    const branchLimit = Math.min(offset + limit, Number.MAX_SAFE_INTEGER);
    // 按用户过滤:优先命中 UploadUserId 索引,并兼容旧库 UploadUserId IS NULL 回退到 Devices.UserId
    const total = Number((this.db.prepare(
      like
        ? `SELECT (
            SELECT COUNT(*) FROM "Entries" e
            WHERE e."UploadUserId" = ? AND e."Text" LIKE ? ESCAPE '\\'
          ) + (
            SELECT COUNT(*) FROM "Devices" d
            CROSS JOIN "Entries" e ON e."DeviceId" = d."Id"
            WHERE d."UserId" = ? AND e."UploadUserId" IS NULL AND e."Text" LIKE ? ESCAPE '\\'
          ) AS c`
        : `SELECT (
            SELECT COUNT(*) FROM "Entries" e
            WHERE e."UploadUserId" = ?
          ) + (
            SELECT COUNT(*) FROM "Devices" d
            CROSS JOIN "Entries" e ON e."DeviceId" = d."Id"
            WHERE d."UserId" = ? AND e."UploadUserId" IS NULL
          ) AS c`,
    ).get(...(like ? [userId, like, userId, like] : [userId, userId])) as { c: number }).c);
    if (total === 0 || offset >= total) return { items: [], total };
    const idRows = this.db.prepare(
      like
        ? `SELECT "Id" FROM (
            SELECT "Id" FROM (
              SELECT e."Id" FROM "Entries" e
              WHERE e."UploadUserId" = ? AND e."Text" LIKE ? ESCAPE '\\'
              ORDER BY e."Id" DESC
              LIMIT ?
            )
            UNION ALL
            SELECT "Id" FROM (
              SELECT e."Id" FROM "Devices" d
              CROSS JOIN "Entries" e ON e."DeviceId" = d."Id"
              WHERE d."UserId" = ? AND e."UploadUserId" IS NULL AND e."Text" LIKE ? ESCAPE '\\'
              ORDER BY e."Id" DESC
              LIMIT ?
            )
          )
          ORDER BY "Id" DESC
          LIMIT ? OFFSET ?`
        : `SELECT "Id" FROM (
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
    ).all(...(like
      ? [userId, like, branchLimit, userId, like, branchLimit, limit, offset]
      : [userId, branchLimit, userId, branchLimit, limit, offset])) as Array<{ Id: number }>;
    if (idRows.length === 0) return { items: [], total };
    const pageIds = idRows.map(r => r.Id);
    const placeholders = pageIds.map(() => '?').join(',');
    const rows = this.db.prepare(
      `SELECT * FROM "Entries" WHERE "Id" IN (${placeholders}) ORDER BY "Id" DESC`,
    ).all(...pageIds) as unknown as EntryRow[];
    return { items: rows.map(r => this.toDto(r)), total };
  }

  /** 设备是否在线:优先看实时连接,回退到 LastSeenAt 阈值 */
  isDeviceOnline(deviceId: string): boolean {
    const threshold = new Date(Date.now() - this.cfg.onlineThresholdSeconds * 1000).toISOString().replace('T', ' ').replace('Z', '');
    const isLive = this.hub.onlineDeviceIds().has(deviceId);
    if (isLive) return true;
    const d = this.getDevice(deviceId);
    return Boolean(d && d.LastSeenAt >= threshold);
  }

  /** 设备行 → 前端 DTO(在线状态以实时连接为准) */
  formatDevice(d: DeviceRow): Record<string, unknown> {
    const threshold = new Date(Date.now() - this.cfg.onlineThresholdSeconds * 1000).toISOString().replace('T', ' ').replace('Z', '');
    const isLive = this.hub.onlineDeviceIds().has(d.Id);
    const conn = this.connectionMeta.get(d.Id);
    return {
      id: d.Id, name: d.Name, platform: d.Platform, ip: d.Ip || conn?.ip || null, version: d.Version,
      transferPort: conn?.transferPort ?? null,
      online: isLive || d.LastSeenAt >= threshold,
      userId: d.UserId ?? null,
      bound: d.UserId != null,
      paired: d.Token != null,
      lastSeenAt: isLive ? toIso(dbNow()) : toIso(d.LastSeenAt),
    };
  }

  getDeviceConnectionInfo(id: string): DeviceConnectionDto | null {
    const device = this.getDevice(id);
    if (!device || device.RevokedAt) return null;
    const formatted = this.formatDevice(device);
    return {
      id: device.Id,
      name: device.Name,
      ip: (formatted.ip as string | null | undefined) ?? null,
      transferPort: (formatted.transferPort as number | null | undefined) ?? null,
      online: Boolean(formatted.online),
    };
  }

  listDevices(userId: string): Array<Record<string, unknown>> {
    const rows = this.db.prepare('SELECT * FROM "Devices" WHERE "RevokedAt" IS NULL AND "UserId" = ? ORDER BY "LastSeenAt" DESC')
      .all(userId) as unknown as DeviceRow[];
    return rows.map(d => this.formatDevice(d));
  }

  // ---------- 文本上传(含去重) ----------
  uploadText(
    text: string, html: string | null, deviceId: string, deviceName: string,
    platform: string | null, version: string | null, ip: string | null,
    broadcast: boolean,
    isManual: boolean = false,
  ): { entry: EntryDto; unchanged: boolean } {
    const dev = this.getDevice(deviceId);
    const userId = dev?.UserId ?? null;
    // 富文本片段参与哈希(分隔符 U+0001,与桌面端算法一致):html 为空时与加富文本之前逐字节一致,
    // 存量条目哈希不失效;非空时"同一段文字的纯文本版/富文本版"是两条独立记录,富文本不会被判成 unchanged 丢掉
    const hash = sha256Hex(html ? text + String.fromCharCode(1) + html : text);
    const current = this.getCurrent(userId);
    if (current && current.ContentHash === hash && current.Type === 'Text') {
      return { entry: this.toDto(current), unchanged: true };
    }
    const now = dbNow();
    this.db.prepare(`INSERT INTO "Entries" ("Type","Text","Html","ImageRef","ContentHash","DeviceId","DeviceName","IsManual","CreatedAt","UploadUserId","PayloadBytes") VALUES ('Text', ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)`)
      .run(text, html, hash, deviceId, deviceName, isManual ? 1 : 0, now, userId, Buffer.byteLength(text) + Buffer.byteLength(html ?? ''));
    const entry = this.getById(this.lastInsertId())!;
    this.touchDevice(deviceId, deviceName, platform, version, ip);
    this.addActivity(isManual ? 'transfer' : 'push', deviceName, truncate(text, 120), now, deviceId);
    this.trimHistory();
    if (broadcast) this.hub.broadcastUpdated(this.toDto(entry), userId);
    return { entry: this.toDto(entry), unchanged: false };
  }

  /** 定向推送:只通知指定设备(与 .NET 版 send 语义一致) */
  broadcastTo(entry: EntryDto, deviceIds: ReadonlySet<string>): void {
    this.hub.broadcastUpdatedTo(entry, deviceIds);
  }

  // ---------- 图片上传 ----------
  uploadImage(fileName: string, data: Buffer, deviceId: string, deviceName: string, ip: string | null, platform: string | null = null, version: string | null = null, isManual: boolean = false): EntryDto {
    const dev = this.getDevice(deviceId);
    const userId = dev?.UserId ?? null;
    const hash = sha256Bytes(data);
    const current = this.getCurrent(userId);
    if (current && current.Type === 'Image' && current.ContentHash === hash) {
      this.touchDevice(deviceId, deviceName, platform, version, ip);
      return this.toDto(current);
    }
    let ext = extname(fileName);
    if (!ext) ext = '.png';
    const dir = new Date().toISOString().slice(0, 10).replace(/-/g, ''); // yyyyMMdd
    const fullDir = join(this.getImageStoragePath(), dir);
    mkdirSync(fullDir, { recursive: true });
    const rel = dir + '/' + randomHex(16) + ext.toLowerCase();
    const full = join(this.getImageStoragePath(), rel);
    writeFileSync(full, data);
    const now = dbNow();
    this.db.prepare(`INSERT INTO "Entries" ("Type","Text","ImageRef","ContentHash","DeviceId","DeviceName","IsManual","CreatedAt","UploadUserId","PayloadBytes") VALUES ('Image', ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(fileName, rel, hash, deviceId, deviceName, isManual ? 1 : 0, now, userId, data.length);
    const entry = this.getById(this.lastInsertId())!;
    this.touchDevice(deviceId, deviceName, platform, version, ip);
    this.addActivity(isManual ? 'transfer' : 'push', deviceName, truncate(fileName, 120), now, deviceId);
    this.trimHistory();
    this.hub.broadcastUpdated(this.toDto(entry), userId);
    return this.toDto(entry);
  }

  // ---------- 删除 ----------
  /**
   * 收藏/备注属于同一用户组的轻量元数据,按字段局部更新:patch 里没出现的字段保持原值。
   *
   * 客户端收藏开关只会带上自己知道的备注,而本地拉到的远端条目并不缓存服务端备注,
   * 若这里做整体覆盖,在 A 设备收藏一条 B 设备加过备注的记录会把备注清掉。
   *
   * 刻意不广播 ClipboardUpdated:该事件在客户端一律按"来了新的剪贴板内容"处理
   * (桌面端写入剪贴板并对 5 分钟内的条目自动粘贴,Android 端无条件 setPrimaryClip 并弹推送,
   * Web 端弹"收到新剪贴板推送"),于是收藏一条最近的记录会在同组其它设备上凭空粘贴一次。
   * 各端收藏/备注都只读本地库,没有客户端消费广播里的该字段,静默写库即可。
   */
  updateEntryMetadata(id: number, patch: { starred?: boolean; remark?: string | null }): EntryDto | null {
    const existing = this.getById(id);
    if (!existing) return null;
    const sets: string[] = [];
    const args: Array<string | number | null> = [];
    if (patch.starred !== undefined) {
      sets.push('"Starred" = ?');
      args.push(patch.starred ? 1 : 0);
    }
    if (patch.remark !== undefined) {
      sets.push('"Remark" = ?');
      args.push(patch.remark && patch.remark.trim() ? patch.remark.trim() : null);
    }
    if (sets.length > 0) {
      this.db.prepare(`UPDATE "Entries" SET ${sets.join(', ')} WHERE "Id" = ?`).run(...args, id);
    }
    return this.toDto(this.getById(id)!);
  }

  batchSetStarred(userId: string | null, ids: readonly number[], starred: boolean): number {
    if (!userId) return 0;
    const uniqueIds = [...new Set(ids.filter(id => Number.isInteger(id) && id > 0))];
    if (uniqueIds.length === 0) return 0;
    const starVal = starred ? 1 : 0;
    let changed = 0;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const chunk of chunkArray(uniqueIds, SQL_CHUNK_SIZE)) {
        const placeholders = chunk.map(() => '?').join(',');
        const authorized = this.db.prepare(`
          SELECT e."Id" FROM "Entries" e
          JOIN "Devices" d ON d."Id" = e."DeviceId"
          WHERE e."Id" IN (${placeholders})
            AND (e."UploadUserId" = ? OR (e."UploadUserId" IS NULL AND d."UserId" = ?))
        `).all(...chunk, userId, userId) as Array<{ Id: number }>;
        if (authorized.length === 0) continue;
        const authIds = authorized.map(r => r.Id);
        const updatePlaceholders = authIds.map(() => '?').join(',');
        const res = this.db.prepare(
          `UPDATE "Entries" SET "Starred" = ? WHERE "Id" IN (${updatePlaceholders})`,
        ).run(starVal, ...authIds);
        changed += Number(res.changes);
      }
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
    return changed;
  }

  batchDeleteEntries(userId: string | null, ids: readonly number[]): number {
    if (!userId) return 0;
    const uniqueIds = [...new Set(ids.filter(id => Number.isInteger(id) && id > 0))];
    if (uniqueIds.length === 0) return 0;
    const imagesToDelete: string[] = [];
    const deletedByDevice = new Map<string, { deviceName: string | null; count: number }>();
    let changed = 0;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const chunk of chunkArray(uniqueIds, SQL_CHUNK_SIZE)) {
        const placeholders = chunk.map(() => '?').join(',');
        const authorized = this.db.prepare(`
          SELECT e."Id", e."ImageRef", e."DeviceId", e."DeviceName"
          FROM "Entries" e
          JOIN "Devices" d ON d."Id" = e."DeviceId"
          WHERE e."Id" IN (${placeholders})
            AND (e."UploadUserId" = ? OR (e."UploadUserId" IS NULL AND d."UserId" = ?))
        `).all(...chunk, userId, userId) as Array<{ Id: number; ImageRef: string | null; DeviceId: string; DeviceName: string | null }>;
        if (authorized.length === 0) continue;
        for (const row of authorized) {
          if (row.ImageRef) imagesToDelete.push(row.ImageRef);
          const stats = deletedByDevice.get(row.DeviceId);
          if (stats) {
            stats.count += 1;
            if (!stats.deviceName && row.DeviceName) stats.deviceName = row.DeviceName;
          } else {
            deletedByDevice.set(row.DeviceId, { deviceName: row.DeviceName, count: 1 });
          }
        }
        const authIds = authorized.map(r => r.Id);
        const delPlaceholders = authIds.map(() => '?').join(',');
        const res = this.db.prepare(`DELETE FROM "Entries" WHERE "Id" IN (${delPlaceholders})`).run(...authIds);
        changed += Number(res.changes);
      }
      if (changed > 0) {
        const now = dbNow();
        for (const [deviceId, stats] of deletedByDevice) {
          this.addActivity('delete', stats.deviceName ?? '?', `删除了 ${stats.count} 条剪贴板记录`, now, deviceId);
        }
        this.trimHistory(imagesToDelete);
      }
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
    for (const rel of imagesToDelete) this.tryDeleteImage(rel);
    return changed;
  }

  deleteEntry(id: number): void {
    const e = this.db.prepare('SELECT * FROM "Entries" WHERE "Id" = ?').get(id) as unknown as EntryRow | null;
    if (!e) return;
    if (e.ImageRef) this.tryDeleteImage(e.ImageRef);
    this.db.prepare('DELETE FROM "Entries" WHERE "Id" = ?').run(id);
    this.addActivity('delete', e.DeviceName ?? '?', '删除了 1 条剪贴板记录', dbNow(), e.DeviceId);
    this.trimHistory();
  }

  clearHistory(userId: string): void {
    if (!userId) throw new PairError(403, '请先配对');
    // 按用户清空:只删该用户名下设备产生的条目
    const rows = this.db.prepare(`
      SELECT e."ImageRef" FROM "Entries" e
      WHERE e."UploadUserId" = ? AND e."ImageRef" IS NOT NULL
      UNION ALL
      SELECT e."ImageRef" FROM "Devices" d
      CROSS JOIN "Entries" e ON e."DeviceId" = d."Id"
      WHERE d."UserId" = ? AND e."UploadUserId" IS NULL AND e."ImageRef" IS NOT NULL
    `).all(userId, userId) as unknown as { ImageRef: string }[];
    for (const r of rows) this.tryDeleteImage(r.ImageRef);
    this.db.prepare(`
      DELETE FROM "Entries" WHERE "Id" IN (
        SELECT e."Id" FROM "Entries" e
        WHERE e."UploadUserId" = ?
        UNION ALL
        SELECT e."Id" FROM "Devices" d
        CROSS JOIN "Entries" e ON e."DeviceId" = d."Id"
        WHERE d."UserId" = ? AND e."UploadUserId" IS NULL
      )
    `).run(userId, userId);
    this.hub.broadcastCleared(userId);
  }

  /**
   * 超上限删除最旧条目(含图片文件)。
   *
   * 收藏条目不参与淘汰:上限只按未收藏条目计算,与客户端 HistoryStore 的
   * `WHERE starred = 0 ... OFFSET @limit` 保持一致。否则收藏只是本地标记,
   * 服务端一旦到量就会把最旧的收藏连同图片一起删掉,用户看到的是"收藏的条目自己消失了"。
   */
  private trimHistory(deferredImageUnlinks?: string[]): void {
    const overflow = this.db.prepare(
      'SELECT "Id", "ImageRef" FROM "Entries" WHERE COALESCE("Starred", 0) = 0 AND "Id" > 0 ORDER BY "Id" DESC LIMIT -1 OFFSET ?')
      .all(this.maxHistoryCount) as unknown as Array<{ Id: number; ImageRef: string | null }>;
    if (overflow.length === 0) return;
    if (deferredImageUnlinks) {
      for (const e of overflow) if (e.ImageRef) deferredImageUnlinks.push(e.ImageRef);
    } else {
      for (const e of overflow) if (e.ImageRef) this.tryDeleteImage(e.ImageRef);
    }
    // 删除语句再带一次收藏条件:即便上方查询与删除之间条目被收藏,也不会误删
    for (const chunk of chunkArray(overflow.map(e => e.Id), SQL_CHUNK_SIZE)) {
      const placeholders = chunk.map(() => '?').join(',');
      this.db.prepare(`DELETE FROM "Entries" WHERE "Id" IN (${placeholders}) AND COALESCE("Starred", 0) = 0`).run(...chunk);
    }
  }

  private tryDeleteImage(rel: string): void {
    try {
      const root = resolve(this.getImageStoragePath());
      const full = resolve(join(this.getImageStoragePath(), rel));
      if (full.toLowerCase().startsWith(root.toLowerCase()) && existsSync(full)) {
        unlinkSync(full);
      }
    } catch { /* 忽略删除失败 */ }
  }

  // ---------- 设备 ----------
  getDevice(id: string): DeviceRow | null {
    return this.db.prepare('SELECT * FROM "Devices" WHERE "Id" = ?').get(id) as unknown as DeviceRow | null;
  }

  /** 生成设备凭证;只将哈希写入数据库,明文只返回给刚完成配对的客户端。 */
  private issueDeviceToken(): { token: string; hash: string } {
    const token = randomHex(32);
    return { token, hash: sha256Hex(token) };
  }

  /** 验证设备凭证。旧版本无 Token 的设备不能访问同步接口,必须重新配对。 */
  authenticateDevice(deviceId: string, token: string): DeviceRow | null {
    if (!deviceId || !token) return null;
    const d = this.getDevice(deviceId);
    if (!d || !d.UserId || d.RevokedAt || !d.Token) return null;
    return d.Token === sha256Hex(token) ? d : null;
  }

  /** 设备凭证失败原因,供 REST 返回可操作的状态码。 */
  deviceCredentialStatus(deviceId: string, token: string): 'ok' | 'missing' | 'revoked' | 'invalid' {
    if (!deviceId || !token) return 'missing';
    const d = this.getDevice(deviceId);
    if (d?.RevokedAt) return 'revoked';
    if (!d || !d.UserId || !d.Token) return 'invalid';
    if (d.Token !== sha256Hex(token)) return 'invalid';
    return 'ok';
  }

  /** 生成方设备必须属于该用户组,返回设备行供控制器进行授权判断。 */
  deviceForUser(deviceId: string, userId: string): DeviceRow | null {
    const d = this.getDevice(deviceId);
    return d?.UserId === userId && !d.RevokedAt ? d : null;
  }

  touchDevice(id: string, name: string, platform: string | null, version: string | null, ip: string | null): void {
    if (!id) return;
    const d = this.db.prepare('SELECT * FROM "Devices" WHERE "Id" = ?').get(id) as unknown as DeviceRow | null;
    if (!d) return; // 已删除或未登记设备不静默插表，防止删除后被自动复活
    const now = dbNow();
    this.db.prepare('UPDATE "Devices" SET "Name" = ?, "Platform" = ?, "Ip" = COALESCE(?, "Ip"), "Version" = COALESCE(?, "Version"), "LastSeenAt" = ? WHERE "Id" = ?')
      .run(name || d.Name, platform ?? d.Platform, ip, version, now, id);
  }

  /** hub 连接登记：仅对已登记设备更新心跳与信息，避免未配对/已删除设备静默建档 */
  registerHubDevice(
    deviceId: string | null, deviceName: string | null = null,
    platform: string | null = null, version: string | null = null,
    ip: string | null = null,
    transferPort: number | null = null,
  ): void {
    if (!deviceId) return;
    const d = this.db.prepare('SELECT * FROM "Devices" WHERE "Id" = ?').get(deviceId) as unknown as DeviceRow | null;
    if (!d) return; // 已删除或未登记设备不静默插表
    const now = dbNow();
    const name = deviceName?.trim() || d.Name || '未知设备';
    const plat = platform?.trim() || d.Platform || 'Unknown';
    const ver = version?.trim() || d.Version || null;
    const previous = this.connectionMeta.get(deviceId);
    this.connectionMeta.set(deviceId, {
      ip: ip ?? previous?.ip ?? null,
      transferPort: transferPort ?? previous?.transferPort ?? null,
    });
    // 已有 DeviceInfo IP 优先保留，连接来源地址只作为空值回退。
    this.db.prepare('UPDATE "Devices" SET "Name" = ?, "Platform" = ?, "Ip" = COALESCE(NULLIF("Ip", \'\'), ?), "Version" = COALESCE(?, "Version"), "LastSeenAt" = ? WHERE "Id" = ?')
      .run(name, plat, ip, ver, now, deviceId);
    this.addActivity('connect', name, null, now, deviceId);
  }

  generatePairingCode(
    issuer: { kind: 'device'; id: string; tokenHash: string },
  ): { code: string; expiresAt: string; userId: string } {
    const now = dbNow();
    const device = this.getDevice(issuer.id);
    if (!device?.UserId || device.RevokedAt || !device.Token || device.Token !== issuer.tokenHash) {
      throw new PairError(403, '请使用已配对的设备生成配对码');
    }
    const generatorId = device.Id;
    const userId = device.UserId;
    let code: string;
    do {
      code = randomNumericCode(6);
    } while (this.db.prepare('SELECT 1 FROM "PairingRequests" WHERE "Code" = ?').get(code));
    const expiresAt = new Date(Date.now() + this.cfg.pairingCodeTtlSeconds * 1000).toISOString().replace('T', ' ').replace('Z', '');
    this.db.prepare(`INSERT INTO "PairingRequests" ("Code","GeneratorId","UserId","Status","ExpiresAt","CreatedAt") VALUES (?,?,?,'open',?,?)`)
      .run(code, generatorId, userId, expiresAt, now);
    return { code, expiresAt: toIso(expiresAt), userId };
  }

  /** Server authorization and group invitation are checked in one transaction. */
  pair(
    code: string,
    deviceId: string,
    deviceName: string,
    ip: string | null = null,
    platform: string | null = null,
    version: string | null = null,
    authorization = '',
    currentHash?: string,
  ): { status: string; userId: string; deviceToken: string } {
    const now = dbNow();
    const plat = detectPlatform(platform, null, deviceName);
    const normCode = code.trim().toUpperCase();
    if (!deviceId || (normCode && !/^\d{6}$/.test(normCode))) throw new PairError(400, '配对验证码无效或已过期');
    const issued = this.issueDeviceToken();
    let userId: string;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.getDevice(deviceId);
      const bound = existing?.Token && existing.UserId && !existing.RevokedAt;
      const owner = bound && existing.Token === currentHash ? existing : null;
      if (bound && !owner) {
        throw new PairError(409, '该设备已有授权，请使用原有设备凭据或先移除旧设备');
      }
      if (!owner) {
        const key = this.cfg.enrollmentCode;
        if (!key || !authorization || !timingSafeEqual(Buffer.from(sha256Hex(key)), Buffer.from(sha256Hex(authorization)))) {
          throw new PairError(403, '请填写自建服务器的接入码');
        }
      }
      if (!normCode) {
        if (owner?.UserId) {
          userId = owner.UserId;
        } else {
          do { userId = randomCode(8); }
          while (this.getUser(userId) || this.db.prepare('SELECT 1 FROM PairingRequests WHERE UserId=?').get(userId));
          this.db.prepare('INSERT INTO Users (Id,Name,CreatedAt) VALUES (?,?,?)').run(userId, userId, now);
        }
      } else {
        const r = this.db.prepare('SELECT * FROM "PairingRequests" WHERE "Code" = ?').get(normCode) as unknown as PairingRequestRow | null;
        if (!r || !['open', 'pending'].includes(r.Status) || r.ExpiresAt <= now) {
          throw new PairError(400, '配对验证码无效或已过期');
        }
        if (r.GeneratorId === deviceId) {
          throw new PairError(400, '不能与本机自身配对');
        }
        userId = r.UserId;
      const issuer = this.deviceForUser(r.GeneratorId, userId);
      if (!issuer?.Token) throw new PairError(400, '配对验证码无效或已过期');

        // 将配对请求置为 approved 并关联目标设备
        this.db.prepare('UPDATE "PairingRequests" SET "TargetDeviceId" = ?, "TargetDeviceName" = ?, "TargetTokenHash" = ?, "Status" = \'approved\', "ConfirmedAt" = ? WHERE "Code" = ?')
          .run(deviceId, deviceName || existing?.Name || '未知设备', issued.hash, now, normCode);
      }

      if (existing) {
        // Freeze legacy ownership before a device changes groups. A previously
        // removed device must not transfer unattributed history to its new group.
        if (existing.UserId !== userId) {
          this.db.prepare("UPDATE Entries SET UploadUserId=? WHERE DeviceId=? AND UploadUserId IS NULL")
            .run(existing.UserId || '', deviceId);
        }
        this.db.prepare('UPDATE "Devices" SET "UserId" = ?, "Platform" = ?, "Token" = ?, "PairedAt" = ?, "RevokedAt" = NULL, "LastSeenAt" = ?, "Version" = COALESCE(?, "Version"), "Ip" = COALESCE(?, "Ip") WHERE "Id" = ?')
          .run(userId, plat, issued.hash, now, now, version, ip, deviceId);
      } else {
        this.db.prepare('INSERT INTO "Devices" ("Id","Name","Platform","Ip","Version","LastSeenAt","Token","PairedAt","UserId","RevokedAt") VALUES (?,?,?,?,?,?,?,?,?,NULL)')
          .run(deviceId, deviceName || '未知设备', plat, ip, version, now, issued.hash, now, userId);
      }
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
    this.hub.disconnectDevice(deviceId, false);
    this.hub.broadcastDevicesChanged(userId);
    return { status: 'approved', userId, deviceToken: issued.token };
  }

  /** 作废未完成配对码(open 或 pending 状态) */
  revokePairingRequest(code: string, actor: PairingRequestActor): boolean {
    const request = this.db.prepare('SELECT * FROM "PairingRequests" WHERE "Code" = ?').get(code) as unknown as PairingRequestRow | null;
    if (!request || !['open', 'pending'].includes(request.Status)) return false;
    const allowed =
      (actor.kind === 'user' && actor.userId === request.UserId) ||
      (actor.kind === 'device' && actor.deviceId === request.GeneratorId);
    if (!allowed) throw new PairError(403, '无权作废该配对码');
    const r = this.db.prepare('DELETE FROM "PairingRequests" WHERE "Code" = ? AND ("Status" = \'open\' OR "Status" = \'pending\')').run(code);
    return r.changes > 0;
  }

  /** 用户ID改名(全局唯一) */
  renameUser(userId: string, newName: string): void {
    const name = newName.trim();
    if (!name || name.length > 32 || !/^[A-Za-z0-9_-]+$/.test(name)) {
      throw new PairError(400, '用户ID仅支持字母数字与 _- ,长度 1-32');
    }
    const dup = this.db.prepare('SELECT "Id" FROM "Users" WHERE "Name" = ? AND "Id" != ?').get(name, userId) as { Id: string } | undefined;
    if (dup) throw new PairError(409, '用户ID已被占用');
    const r = this.db.prepare('UPDATE "Users" SET "Name" = ? WHERE "Id" = ?').run(name, userId);
    if (r.changes === 0) throw new PairError(404, '用户不存在');
  }

  /** 查询当前组信息。 */
  getUser(userId: string): Record<string, unknown> | null {
    const r = this.db.prepare('SELECT * FROM "Users" WHERE "Id" = ?').get(userId) as unknown as { Id: string; Name: string; CreatedAt: string } | null;
    if (!r) return null;
    return { id: r.Id, name: r.Name, createdAt: toIso(r.CreatedAt) };
  }

  heartbeat(): void {
    const ids = this.hub.onlineDeviceIds();
    if (ids.size === 0) return;
    const now = dbNow();
    const stmt = this.db.prepare('UPDATE "Devices" SET "LastSeenAt" = ? WHERE "Id" = ?');
    for (const id of ids) stmt.run(now, id);
  }

  renameDevice(id: string, name: string, userId?: string): boolean {
    const d = this.db.prepare('SELECT * FROM "Devices" WHERE "Id" = ?').get(id) as unknown as DeviceRow | null;
    if (!d) return false;
    if (name.trim()) {
      this.db.prepare('UPDATE "Devices" SET "Name" = ? WHERE "Id" = ?').run(name.trim(), id);
    }
    this.hub.broadcastDevicesChanged(userId || d.UserId || undefined);
    return true;
  }

  removeDevice(id: string, userId?: string): boolean {
    const d = this.db.prepare('SELECT * FROM "Devices" WHERE "Id" = ?').get(id) as unknown as DeviceRow | null;
    if (!d) return false;
    const now = dbNow();
    this.db.prepare('UPDATE "Devices" SET "Token" = NULL, "UserId" = NULL, "PairedAt" = NULL, "RevokedAt" = ? WHERE "Id" = ?').run(now, id);
    this.db.prepare('UPDATE "PairingRequests" SET "Status" = \'rejected\', "ConfirmedAt" = ? WHERE ("GeneratorId" = ? OR "TargetDeviceId" = ?) AND "Status" IN (\'open\',\'pending\')').run(now, id, id);
    this.addActivity('delete', d.Name, '移除了设备', dbNow(), id);
    this.hub.disconnectDevice(id);
    this.hub.broadcastDevicesChanged(userId || d.UserId || undefined);
    return true;
  }

  // ---------- 活动 ----------
  addActivity(action: string, deviceName: string, content: string | null, createdAt: string, deviceId: string | null = null): void {
    this.db.prepare('INSERT INTO "Activities" ("Action","DeviceName","Content","CreatedAt","DeviceId") VALUES (?,?,?,?,?)')
      .run(action, deviceName, content, createdAt, deviceId);
  }

  listActivities(limit: number, userId: string): Array<Record<string, unknown>> {
    limit = clamp(limit, 1, 200);
    const rows = this.db.prepare('SELECT a.* FROM Activities a JOIN Devices d ON d.Id = a.DeviceId WHERE d.UserId = ? ORDER BY a.Id DESC LIMIT ?')
      .all(userId, limit) as unknown as ActivityRow[];
    return rows.map(a => ({
      id: a.Id, action: a.Action, deviceName: a.DeviceName,
      content: a.Content,
      createdAt: toIso(a.CreatedAt),
    }));
  }
}
