//! 历史存储实现。
//!
//! 移植自 C# `Services/HistoryStore.cs`(1020 行)。所有方法线程安全
//! (Mutex 串行);单条数据量小,同步执行。

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use rusqlite::functions::FunctionFlags;
use rusqlite::{params, Connection, OptionalExtension};

use super::pinyin;
use crate::clipboard::files_meta as file_meta;
use crate::clipboard::hash;

/// 条目类型常量。
pub const TYPE_TEXT: &str = "Text";
pub const TYPE_IMAGE: &str = "Image";
pub const TYPE_FILE: &str = "File";

/// 来源:0=本地捕获 1=远端推送 2=本端主动同步。
pub const ORIGIN_LOCAL: i32 = 0;
pub const ORIGIN_REMOTE: i32 = 1;
pub const ORIGIN_MANUAL: i32 = 2;

/// .NET DateTime.Ticks 纪元(0001-01-01)与 Unix 纪元的差值,单位 100ns。
const DOTNET_EPOCH_TICKS: i64 = 621_355_968_000_000_000;

/// 拼音检索串中"主读音"与"备选读音"的分段符(控制字符,不会出现在用户输入里)。
const VARIANT_SEPARATOR: char = '\u{0001}';

/// 参与拼音检索串计算的最大源文本长度(字符)。
/// 超出部分不进入拼音索引,但字面检索(LIKE text)仍然覆盖全文。
const MAX_PINYIN_SOURCE_CHARS: usize = 2000;

const UNDO_TTL_MILLIS: i64 = 30_000;

#[derive(Debug)]
pub enum HistoryUndoError {
    Database(rusqlite::Error),
    InvalidToken,
    Expired,
    Conflict(String),
    Io(std::io::Error),
}

impl std::fmt::Display for HistoryUndoError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Database(error) => write!(f, "数据库操作失败：{error}"),
            Self::InvalidToken => write!(f, "撤销令牌无效或已使用"),
            Self::Expired => write!(f, "撤销已过期"),
            Self::Conflict(message) => write!(f, "撤销失败：{message}"),
            Self::Io(error) => write!(f, "图片缓存恢复失败：{error}"),
        }
    }
}

impl std::error::Error for HistoryUndoError {}

impl From<rusqlite::Error> for HistoryUndoError {
    fn from(error: rusqlite::Error) -> Self {
        Self::Database(error)
    }
}

impl From<std::io::Error> for HistoryUndoError {
    fn from(error: std::io::Error) -> Self {
        Self::Io(error)
    }
}

#[derive(Debug, Clone)]
struct OutboxSnapshot {
    entry_id: i64,
    revision: i64,
    available_at: i64,
    server: Option<String>,
}

#[derive(Debug, Clone)]
struct TagSnapshot {
    entry_id: i64,
    tags: Vec<String>,
}

#[derive(Debug, Clone)]
struct UndoBatch {
    expires_at_millis: i64,
    entries: Vec<HistoryItem>,
    tags: Vec<TagSnapshot>,
    outbox: Vec<OutboxSnapshot>,
    server: String,
    images: BTreeMap<PathBuf, String>,
}

impl UndoBatch {
    fn unchanged_image_paths(self) -> Vec<String> {
        self.images.into_iter().filter_map(|(path, original)| {
            (image_digest(&path).as_ref() == Some(&original)).then(|| path.to_string_lossy().into_owned())
        }).collect()
    }
}

fn image_digest(path: &Path) -> Option<String> {
    use sha2::{Digest, Sha256};
    let mut file = std::fs::File::open(path).ok()?;
    let mut digest = Sha256::new();
    std::io::copy(&mut file, &mut digest).ok()?;
    Some(format!("{:x}", digest.finalize()))
}

/// 本地历史条目。
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryItem {
    pub id: i64,
    pub server_id: Option<i64>,
    /// Text | Image | File
    pub entry_type: String,
    pub text: Option<String>,
    /// 富文本 HTML 片段(仅 Text 条目;纯文本条目为 null)
    pub html: Option<String>,
    /// 本地缓存文件
    pub image_path: Option<String>,
    /// 远端引用
    pub image_ref: Option<String>,
    /// 文件条目的路径元数据 JSON。仅本地保存,永不上传;
    /// 条目 image_path 必须保持为 NULL,否则超限清理会把用户真实文件当作图片缓存删除。
    pub file_paths_json: Option<String>,
    /// 内容哈希(文本/图片字节,文件条目取路径元数据哈希)
    pub content_hash: Option<String>,
    pub device_id: String,
    pub device_name: Option<String>,
    pub source_app_name: Option<String>,
    pub source_app_path: Option<String>,
    pub source_app_icon: Option<String>,
    /// UTC,内部存储为 .NET DateTime.Ticks(与旧库兼容)
    pub created_at_ticks: i64,
    pub origin: i32,
    pub starred: bool,
    pub remark: Option<String>,
    /// 图片原始编码超过同步上限(10MB);本地仅保留降采样预览,不参与同步。
    pub oversized: bool,
}

impl HistoryItem {
    pub fn is_file(&self) -> bool {
        self.entry_type == TYPE_FILE
    }

    pub(crate) fn should_sync_capture(&self) -> bool {
        self.origin == ORIGIN_LOCAL && !self.is_file() && !self.oversized
    }

    /// IsManual:Origin==2 或来源应用为互传/手动推送。
    pub fn is_manual(&self) -> bool {
        self.origin == ORIGIN_MANUAL
            || self.source_app_name.as_deref() == Some("即时互传")
            || self.source_app_name.as_deref() == Some("手动推送")
    }

    /// 文件条目的文件列表;非文件条目为空列表。
    pub fn files(&self) -> Vec<file_meta::ClipboardFileInfo> {
        if self.is_file() {
            file_meta::parse(self.file_paths_json.as_deref())
        } else {
            Vec::new()
        }
    }

    /// 前端友好的 UTC 毫秒时间戳。
    pub fn created_at_millis(&self) -> i64 {
        ticks_to_millis(self.created_at_ticks)
    }
}

/// .NET Ticks(100ns,0001-01-01 纪元)→ Unix 毫秒。
pub fn ticks_to_millis(ticks: i64) -> i64 {
    (ticks - DOTNET_EPOCH_TICKS) / 10_000
}

/// Unix 毫秒 → .NET Ticks。
pub fn millis_to_ticks(millis: i64) -> i64 {
    millis * 10_000 + DOTNET_EPOCH_TICKS
}

/// 当前时刻的 .NET Ticks(UTC)。Phase 2 捕获管线(Insert/TouchByHash 调用方)使用。
#[allow(dead_code)]
pub fn now_ticks() -> i64 {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .expect("系统时间早于 1970");
    millis_to_ticks(now.as_millis() as i64)
}

fn now_millis() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

struct Inner {
    conn: Connection,
    max_entries: i64,
    db_path: PathBuf,
    undo_batches: HashMap<String, UndoBatch>,
}

pub struct HistoryStore {
    inner: Mutex<Inner>,
}

#[derive(PartialEq, Eq)]
pub(crate) enum TouchResult {
    Missing,
    Older,
    Updated(i64),
}

fn queue_capture(tx: &rusqlite::Transaction<'_>, id: i64) -> rusqlite::Result<()> {
    // A later copy supersedes backoff and must survive completion of an in-flight upload.
    tx.execute(
        "INSERT INTO upload_outbox (entry_id, revision, available_at, server)
         VALUES (?1, 1, 0, (SELECT server FROM sync_context))
         ON CONFLICT(entry_id) DO UPDATE SET revision = revision + 1, available_at = 0, server = excluded.server",
        params![id],
    )?;
    Ok(())
}

impl HistoryStore {
    pub fn open(storage_dir: &Path) -> Result<Self, rusqlite::Error> {
        map_io(storage_dir_creation(storage_dir))?;
        let db_path = storage_dir.join("history.db");
        let conn = open_connection(&db_path)?;
        ensure_schema(&conn)?;
        Ok(HistoryStore {
            inner: Mutex::new(Inner {
                conn,
                max_entries: 200,
                db_path,
                undo_batches: HashMap::new(),
            }),
        })
    }

    /// 切换数据储存目录(设置页"修改"储存位置):关闭旧库,在新目录重建连接。
    pub fn reopen(&self, storage_dir: &Path) -> Result<(), rusqlite::Error> {
        let server = self.with_inner(|inner| current_server(&inner.conn))?;
        self.reopen_for_server(storage_dir, &server)
    }

    pub(crate) fn reopen_for_server(&self, storage_dir: &Path, server: &str) -> rusqlite::Result<()> {
        map_io(storage_dir_creation(storage_dir))?;
        let db_path = storage_dir.join("history.db");
        let mut conn = open_connection(&db_path)?;
        ensure_schema(&conn)?;
        bind_server(&mut conn, server, storage_dir)?;
        let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        let old_batches = std::mem::take(&mut guard.undo_batches);
        let old_cache_dir = image_cache_dir(&guard.db_path);
        let old_image_paths = old_batches
            .into_values()
            .flat_map(UndoBatch::unchanged_image_paths)
            .collect();
        cleanup_image_cache_paths(&guard, &old_cache_dir, old_image_paths);
        guard.db_path = db_path;
        guard.conn = conn;
        Ok(())
    }

    pub(crate) fn bind_server(&self, server: &str) -> rusqlite::Result<()> {
        self.with_inner(|inner| bind_server(&mut inner.conn, server, inner.db_path.parent().unwrap()))
    }

    pub(crate) fn chat_wave(&self) -> rusqlite::Result<i64> {
        self.with_inner(|inner| inner.conn.query_row(
            "SELECT COALESCE((SELECT wave FROM chat_waves WHERE server=(SELECT server FROM sync_context)), 0)",
            [], |row| row.get(0)))
    }

    // 链接保留已合并的旧编号和已删除的编号。撤销恢复原行 id 后自动重新关联。
    pub(crate) fn seen_remote(&self, server_id: i64) -> rusqlite::Result<bool> {
        self.with_inner(|inner| inner.conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM remote_links WHERE server=(SELECT server FROM sync_context) AND server_id=?1)",
            [server_id], |row| row.get(0)))
    }

    pub(crate) fn latest_copy_ticks(&self) -> rusqlite::Result<i64> {
        self.with_inner(|inner| inner.conn.query_row(
            "SELECT COALESCE(MAX(created_at),0) FROM entries WHERE origin != 2
             AND COALESCE(source_app_name,'') NOT IN ('即时互传','手动推送')", [], |row| row.get(0)))
    }

    /// 数据库文件路径(数据管理页展示)。
    pub fn db_path(&self) -> PathBuf {
        self.with_inner(|inner| Ok(inner.db_path.clone())).unwrap_or_default()
    }

    /// 条目上限(仅限制未收藏条目;收藏项不参与自动淘汰)。
    pub fn max_entries(&self) -> i64 {
        self.with_inner(|inner| Ok(inner.max_entries)).unwrap_or(200)
    }

    pub fn set_max_entries(&self, value: i64) {
        if value <= 0 {
            return;
        }
        let _ = self.with_inner(|inner| {
            inner.max_entries = value;
            let tx = inner.conn.transaction()?;
            let cleanup = trim_to_limit_tx(&tx, value)?;
            tx.commit()?;
            cleanup_image_cache_paths(
                inner,
                &image_cache_dir(&inner.db_path),
                cleanup.image_paths,
            );
            Ok(())
        });
    }

    pub fn count(&self) -> i64 {
        self.with_inner(|inner| {
            inner.conn.query_row("SELECT COUNT(*) FROM entries", [], |r| r.get(0))
        })
        .unwrap_or(0)
    }

    pub fn count_starred(&self) -> i64 {
        self.with_inner(|inner| {
            inner
                .conn
                .query_row("SELECT COUNT(1) FROM entries WHERE starred = 1", [], |r| r.get(0))
        })
        .unwrap_or(0)
    }

    /// 返回本次设置变化预计会清理的未收藏条目数量。
    pub fn cleanup_count(
        &self,
        max_entries: Option<i64>,
        retention_days: Option<i64>,
    ) -> Result<i64, rusqlite::Error> {
        self.with_inner(|inner| {
            let conn = &inner.conn;
            let mut total = 0i64;
            if let Some(max) = max_entries.filter(|value| *value > 0) {
                let count: i64 = conn.query_row(
                    "SELECT COUNT(*) FROM entries WHERE starred = 0",
                    [],
                    |row| row.get(0),
                )?;
                total += (count - max).max(0);
            }
            if let Some(days) = retention_days.filter(|value| *value > 0) {
                let cutoff = now_ticks() - days.saturating_mul(86_400 * 10_000_000);
                total = total.max(conn.query_row(
                    "SELECT COUNT(*) FROM entries WHERE starred = 0 AND created_at < ?1",
                    params![cutoff],
                    |row| row.get(0),
                )?);
            }
            Ok(total)
        })
    }

    /// 把 WAL 中的内容强制并回主库文件。
    ///
    /// 用途:WAL 模式下最近写入的页可能还只在 -wal 文件里,主库文件本身并不完整。
    /// 因此任何"只复制 history.db"的操作都必须先调用本方法。
    pub fn checkpoint(&self) {
        let _ = self.with_inner(|inner| {
            inner
                .conn
                .execute_batch("PRAGMA wal_checkpoint(TRUNCATE);")
                .or_else(|e| {
                    log::warn!("WAL checkpoint 失败: {e}");
                    Err(e)
                })
        });
    }

    /// 迁移后更新条目图片路径(旧目录 → 新目录)。
    pub fn update_image_paths(&self, old_dir: &str, new_dir: &str) {
        let _ = self.with_inner(|inner| {
            inner.conn.execute(
                "UPDATE entries
                 SET image_path = REPLACE(image_path, ?1, ?2)
                 WHERE image_path LIKE ?1 || '%'",
                params![old_dir, new_dir],
            )?;
            Ok(())
        });
    }

    /// 查询历史(新→旧)。search 匹配文本、备注、来源应用、来源设备、文件路径,
    /// 以及拼音全拼/首字母;type 过滤;starred_only 只看收藏;url_only 只看链接。
    #[allow(clippy::too_many_arguments)]
    pub fn query(
        &self,
        search: Option<&str>,
        entry_type: Option<&str>,
        starred_only: bool,
        url_only: bool,
        limit: i64,
        offset: i64,
    ) -> Result<Vec<HistoryItem>, rusqlite::Error> {
        self.query_projected(
            search,
            entry_type,
            starred_only,
            url_only,
            limit,
            offset,
            false,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn query_summaries(
        &self, search: Option<&str>, entry_type: Option<&str>, starred_only: bool,
        url_only: bool, limit: i64, offset: i64,
    ) -> Result<Vec<HistoryItem>, rusqlite::Error> {
        self.query_projected(
            search,
            entry_type,
            starred_only,
            url_only,
            limit,
            offset,
            true,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn query_projected(
        &self, search: Option<&str>, entry_type: Option<&str>, starred_only: bool,
        url_only: bool, limit: i64, offset: i64, summary: bool,
    ) -> Result<Vec<HistoryItem>, rusqlite::Error> {
        self.with_inner(|inner| {
            let conn = &inner.conn;
            let search = search.filter(|s| !s.trim().is_empty());

            let mut sql = String::from(
                "SELECT id, server_id, type, text, image_path, image_ref, device_id, device_name, \
                 created_at, origin, starred, content_hash, source_app_name, source_app_path, \
                 source_app_icon, remark, html, file_paths, oversized FROM entries",
            );
            if summary {
                sql = sql.replacen("type, text,", "type, substr(text, 1, 513),", 1)
                    .replacen("remark, html,", "remark, NULL,", 1);
            }
            let mut conds: Vec<String> = Vec::new();
            // 绑定参数统一收集后按索引绑定,占位符索引动态分配,避免错位
            let mut bind_values: Vec<rusqlite::types::Value> = Vec::new();
            let mut next_idx = 1usize;

            if let Some(s) = search {
                // 字面命中:通配符已转义。file_paths 存的是 JSON,反斜杠被转义成双写;
                // 先 REPLACE 归一化,用户按资源管理器里复制的单反斜杠路径才能命中。
                //
                // 拼音命中:直接匹配预计算好的 pinyin_blob / initials_blob,只做连续子串匹配。
                //
                // 优化:拼音串只含 a-z0-9,任何含非 ASCII 字符的查询都不可能命中它,
                // 整列跳过以省掉两列的全表扫描。
                let mut parts = vec![
                    "text LIKE ?1 ESCAPE '\\'".to_string(),
                    "remark LIKE ?1 ESCAPE '\\'".to_string(),
                    "source_app_name LIKE ?1 ESCAPE '\\'".to_string(),
                    "device_name LIKE ?1 ESCAPE '\\'".to_string(),
                    "REPLACE(file_paths, char(92) || char(92), char(92)) LIKE ?1 ESCAPE '\\'".to_string(),
                ];
                bind_values.push(rusqlite::types::Value::Text(format!(
                    "%{}%",
                    escape_like(s)
                )));
                next_idx += 1;
                if is_ascii_only(s) {
                    parts.push(format!("pinyin_blob LIKE ?{next_idx} ESCAPE '\\'"));
                    parts.push(format!("initials_blob LIKE ?{next_idx} ESCAPE '\\'"));
                    bind_values.push(rusqlite::types::Value::Text(format!(
                        "%{}%",
                        escape_like(s.trim().to_lowercase().as_str())
                    )));
                    next_idx += 1;
                }
                // Trigram MATCH narrows candidates. LIKE retains the exact field, case
                // and pinyin semantics, including literal % and _.
                if let Some(phrase) = search_phrase(s) {
                    conds.push(format!("id IN (SELECT rowid FROM history_fts WHERE history_fts MATCH ?{next_idx})"));
                    bind_values.push(rusqlite::types::Value::Text(phrase));
                    next_idx += 1;
                }
                conds.push(format!("({})", parts.join(" OR ")));
            }
            if let Some(t) = entry_type.filter(|t| !t.trim().is_empty()) {
                conds.push(format!("type = ?{next_idx}"));
                bind_values.push(rusqlite::types::Value::Text(t.to_string()));
                next_idx += 1;
            }
            if starred_only {
                conds.push("starred = 1".to_string());
            }
            if url_only {
                conds.push("(type = 'Text' AND is_web_link(text))".to_string());
            }
            if !conds.is_empty() {
                sql += " WHERE ";
                sql += &conds.join(" AND ");
            }
            sql += &format!(" ORDER BY created_at DESC LIMIT ?{next_idx} OFFSET ?{}", next_idx + 1);
            bind_values.push(rusqlite::types::Value::Integer(limit));
            bind_values.push(rusqlite::types::Value::Integer(offset));

            let mut stmt = conn.prepare(&sql)?;
            for (i, v) in bind_values.iter().enumerate() {
                stmt.raw_bind_parameter(i + 1, v)?;
            }
            let mut rows = stmt.raw_query();
            read_items(&mut rows)
        })
    }

    pub fn known_tags(&self) -> Result<Vec<String>, rusqlite::Error> {
        self.with_inner(|inner| {
            let mut stmt = inner.conn.prepare("SELECT DISTINCT tag FROM entry_tags WHERE TRIM(tag) <> '' ORDER BY tag COLLATE NOCASE, tag")?;
            let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
            rows.collect()
        })
    }

    pub fn entry_tags(&self, id: i64) -> Result<Vec<String>, rusqlite::Error> {
        self.with_inner(|inner| load_entry_tags(&inner.conn, id))
    }

    pub fn set_tags(&self, id: i64, tags: &[String]) -> Result<(), rusqlite::Error> {
        let tags = normalize_tags(tags);
        self.with_inner(|inner| {
            let tx = inner.conn.transaction()?;
            let exists: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM entries WHERE id = ?1)",
                params![id],
                |row| row.get(0),
            )?;
            if !exists {
                return Ok(());
            }
            tx.execute("DELETE FROM entry_tags WHERE entry_id = ?1", params![id])?;
            for (position, tag) in tags.iter().enumerate() {
                tx.execute(
                    "INSERT INTO entry_tags (entry_id, tag, position) VALUES (?1, ?2, ?3)",
                    params![id, tag, position as i64],
                )?;
            }
            tx.commit()
        })
    }

    /// 批量删除并返回可用于撤销的令牌。记录、标签、上传队列与聊天墓碑在同一事务中处理。
    pub fn delete_batch(&self, ids: &[i64]) -> Result<String, HistoryUndoError> {
        let ids: Vec<i64> = ids
            .iter()
            .copied()
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect();
        if ids.is_empty() {
            return Ok(String::new());
        }

        let token = uuid::Uuid::new_v4().simple().to_string();
        let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        purge_expired_undo(&mut guard);

        let server = current_server(&guard.conn)?;
        let (entries, tags, outbox, unique_images) = {
            let tx = guard.conn.transaction()?;
            let entries = load_items_by_ids(&tx, &ids)?;
            if entries.is_empty() {
                return Ok(String::new());
            }
            let mut tags = Vec::new();
            let mut outbox = Vec::new();
            for item in &entries {
                let item_tags = load_entry_tags(&tx, item.id)?;
                if !item_tags.is_empty() {
                    tags.push(TagSnapshot {
                        entry_id: item.id,
                        tags: item_tags,
                    });
                }
                if let Some((revision, available_at, server)) = tx
                    .query_row(
                        "SELECT revision, available_at, server FROM upload_outbox WHERE entry_id = ?1",
                        params![item.id],
                        |row| Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?, row.get(2)?)),
                    )
                    .optional()?
                {
                    outbox.push(OutboxSnapshot {
                        entry_id: item.id,
                        revision,
                        available_at,
                        server,
                    });
                }
            }

            delete_entries_by_ids(&tx, &ids)?;

            let unique_images: BTreeSet<_> = entries.iter()
                .filter_map(|item| item.image_path.clone())
                .collect();

            tx.commit()?;
            (entries, tags, outbox, unique_images)
        };

        let root = std::fs::canonicalize(image_cache_dir(&guard.db_path)).ok();
        let images = unique_images.into_iter().filter_map(|raw| {
            let path = std::fs::canonicalize(raw).ok()?;
            if path.parent() != root.as_deref() || !is_cache_png(&path) { return None; }
            let digest = image_digest(&path)?;
            Some((path, digest))
        }).collect();
        let expires_at_millis = now_millis().saturating_add(UNDO_TTL_MILLIS);
        guard.undo_batches.insert(
            token.clone(),
            UndoBatch {
                expires_at_millis,
                entries,
                tags,
                outbox,
                server,
                images,
            },
        );
        Ok(token)
    }

    pub fn undo_delete(&self, token: &str) -> Result<(), HistoryUndoError> {
        let token = token.trim();
        if token.is_empty() {
            return Err(HistoryUndoError::InvalidToken);
        }
        let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        let Some(batch) = guard.undo_batches.remove(token) else {
            purge_expired_undo(&mut guard);
            return Err(HistoryUndoError::InvalidToken);
        };
        if now_millis() >= batch.expires_at_millis {
            let cache_dir = image_cache_dir(&guard.db_path);
            cleanup_image_cache_paths(&guard, &cache_dir, batch.unchanged_image_paths());
            return Err(HistoryUndoError::Expired);
        }
        match restore_undo_batch(&mut guard.conn, &batch) {
            Ok(()) => Ok(()),
            Err(error) => {
                guard.undo_batches.insert(token.to_string(), batch);
                Err(error)
            }
        }
    }

    /// 插入条目(server_id 去重:已存在则跳过)。返回新条目 id;跳过/重复返回 0。
    pub fn insert(&self, item: &HistoryItem) -> Result<i64, rusqlite::Error> {
        self.insert_impl(item, false)
    }

    /// Capture and its upload intent commit atomically; the queue contains IDs only.
    pub fn insert_local(&self, item: &HistoryItem) -> Result<i64, rusqlite::Error> {
        self.insert_impl(item, true)
    }

    fn insert_impl(&self, item: &HistoryItem, enqueue: bool) -> Result<i64, rusqlite::Error> {
        self.with_inner(|inner| {
            let inner = &mut *inner;
            let Inner { conn, max_entries, .. } = inner;
            let tx = conn.transaction()?;

            // 文件条目必须保持 image_path 为 NULL:该列的语义是"本应用生成的图片缓存",
            // 所有清理路径都会删除它指向的文件,写入用户真实文件路径会导致文件被误删。
            let image_path = if item.is_file() { None } else { item.image_path.clone() };
            let file_paths = if item.is_file() { item.file_paths_json.clone() } else { None };

            // 拼音检索串在写入时预计算一次,查询阶段只做 LIKE 匹配。
            // 写入空串而非 NULL:NULL 被用作"尚未回填"的标记,供回填逻辑识别存量行。
            let (pinyin_blob, initials_blob) = build_search_blobs(&build_pinyin_source(item));

            let content_hash = resolve_content_hash(item);
            tx.execute(
                "INSERT OR IGNORE INTO entries
                    (server_id, type, text, image_path, image_ref, device_id, device_name, created_at, origin, starred, content_hash, source_app_name, source_app_path, source_app_icon, remark, html, file_paths, pinyin_blob, initials_blob, oversized)
                 VALUES
                    (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20)",
                params![
                    item.server_id,
                    item.entry_type,
                    item.text,
                    image_path,
                    item.image_ref,
                    item.device_id,
                    item.device_name,
                    item.created_at_ticks,
                    item.origin,
                    item.starred as i64,
                    content_hash,
                    item.source_app_name,
                    item.source_app_path,
                    item.source_app_icon,
                    item.remark,
                    item.html,
                    file_paths,
                    pinyin_blob,
                    initials_blob,
                    item.oversized as i64,
                ],
            )?;
            let id = if tx.changes() > 0 { tx.last_insert_rowid() } else { 0 };
            let cleanup = if id > 0 {
                if enqueue && item.should_sync_capture() {
                    queue_capture(&tx, id)?;
                }
                Some(trim_to_limit_tx(&tx, *max_entries)?)
            } else {
                None
            };
            tx.commit()?;
            if let Some(cleanup) = cleanup {
                cleanup_image_cache_paths(
                    inner,
                    &image_cache_dir(&inner.db_path),
                    cleanup.image_paths,
                );
            }
            Ok(id)
        })
    }

    /// Only match A → B → A while the captured B is still first and A directly precedes it.
    pub(crate) fn copy_before_replay(
        &self,
        captured_id: i64,
        captured_ticks: i64,
        captured_hash: &str,
        incoming: &HistoryItem,
    ) -> rusqlite::Result<Option<HistoryItem>> {
        let Some(hash) = incoming.content_hash.as_deref() else { return Ok(None) };
        if incoming.is_file() || hash == captured_hash {
            return Ok(None);
        }
        self.with_inner(|inner| {
            inner.conn.query_row(
                "SELECT id, server_id, type, text, image_path, image_ref, device_id, device_name,
                        created_at, origin, starred, content_hash, source_app_name, source_app_path,
                        source_app_icon, remark, html, file_paths, oversized FROM entries
                 WHERE id = ?1 AND created_at = ?2 AND content_hash = ?3 AND origin = 0
                   AND type IN ('Text', 'Image')
                   AND id = (SELECT id FROM entries ORDER BY created_at DESC, id DESC LIMIT 1)
                   AND EXISTS (
                     SELECT 1 FROM entries AS prev
                     WHERE prev.id = (SELECT id FROM entries ORDER BY created_at DESC, id DESC LIMIT 1 OFFSET 1)
                       AND prev.type = ?4
                       AND (prev.content_hash = ?5 OR (prev.type = 'Text' AND prev.text = ?6))
                   )",
                params![captured_id, captured_ticks, captured_hash, incoming.entry_type, hash, incoming.text],
                read_item,
            ).optional()
        })
    }

    /// Compatibility helper for callers that only need to know whether the row existed.
    pub fn touch_by_hash(&self, item: &HistoryItem) -> Result<bool, rusqlite::Error> {
        Ok(self.touch_for_capture(item, true, true)? != TouchResult::Missing)
    }

    /// 本机外部复制和远端推送都可置顶，只有前者重新入队。历史回写由监听层过滤。
    pub(crate) fn record_capture(&self, item: &HistoryItem, enqueue: bool) -> rusqlite::Result<(bool, i64)> {
        match self.touch_for_capture(item, enqueue, true)? {
            TouchResult::Updated(id) => Ok((true, id)),
            TouchResult::Older => Ok((true, 0)),
            TouchResult::Missing => Ok((false, self.insert_impl(item, enqueue)?)),
        }
    }

    pub(crate) fn touch_remote(&self, item: &HistoryItem, has_timestamp: bool) -> rusqlite::Result<TouchResult> {
        self.touch_for_capture(item, false, has_timestamp)
    }

    fn touch_for_capture(&self, item: &HistoryItem, enqueue: bool, has_timestamp: bool) -> rusqlite::Result<TouchResult> {
        if item.is_manual() {
            return Ok(TouchResult::Missing);
        }
        let Some(content_hash) = item.content_hash.as_deref().filter(|hash| !hash.is_empty()) else {
            return Ok(TouchResult::Missing);
        };
        self.with_inner(|inner| {
            let conn = &mut inner.conn;
            let tx = conn.transaction()?;

            let row: Option<(i64, i64, Option<String>, i32)> = tx
                .query_row(
                    "SELECT id, created_at, html, origin FROM entries WHERE content_hash = ?1
                     AND origin != 2 AND COALESCE(source_app_name, '') NOT IN ('即时互传', '手动推送')
                     ORDER BY created_at DESC LIMIT 1",
                    params![content_hash],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
                )
                .optional()?;
            // 旧版文本哈希包含 HTML;新身份只含文本,按同文本回退匹配旧行。
            let row = match row {
                Some(v) => Some(v),
                None if item.entry_type == TYPE_TEXT => {
                    let Some(text) = item.text.as_deref() else {
                        return Ok(TouchResult::Missing);
                    };
                    tx.query_row(
                        "SELECT id, created_at, html, origin FROM entries WHERE type = 'Text'
                         AND text = ?1
                         AND origin != 2 AND COALESCE(source_app_name, '') NOT IN ('即时互传', '手动推送')
                         ORDER BY created_at DESC LIMIT 1",
                        params![text],
                        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
                    )
                    .optional()?
                }
                None => None,
            };
            let (id, old_created_at, existing_html, old_origin) = match row {
                Some(v) => v,
                None => return Ok(TouchResult::Missing),
            };
            // 补齐旧历史和迟到的捕获结果不能覆盖更新的来源或倒退排序。
            // 旧版推送可能没有时间戳，接收时间不能证明它比本机复制更新。
            if item.created_at_ticks < old_created_at || (!has_timestamp && old_origin == ORIGIN_LOCAL) {
                // 同一段内容可能对应多个远端编号。补齐遇到更早的副本时只记编号。
                if let Some(sid) = item.server_id {
                    tx.execute("INSERT OR IGNORE INTO remote_links VALUES
                        ((SELECT server FROM sync_context), ?1, ?2, ?3, 0)", params![sid, id, item.image_ref])?;
                    tx.commit()?;
                }
                return Ok(TouchResult::Older);
            }

            let incoming_html = item.html.as_deref().filter(|html| !html.is_empty());
            let merged_html = incoming_html
                .or_else(|| existing_html.as_deref().filter(|html| !html.is_empty()))
                .or(existing_html.as_deref());
            tx.execute(
                "UPDATE entries SET
                    created_at = ?1, device_id = ?2, device_name = ?3,
                    source_app_name = ?4, source_app_path = ?5, source_app_icon = ?6,
                    origin = ?8, content_hash = ?9, html = ?10,
                    image_ref = COALESCE(?11, image_ref)
                 WHERE id = ?7",
                params![
                    item.created_at_ticks,
                    item.device_id,
                    item.device_name,
                    item.source_app_name,
                    item.source_app_path,
                    item.source_app_icon,
                    id,
                    item.origin,
                    content_hash,
                    merged_html,
                    item.image_ref,
                ],
            )?;

            if item.origin == ORIGIN_LOCAL && item.entry_type == TYPE_IMAGE {
                tx.execute(
                    "UPDATE entries SET image_path = COALESCE(?1, image_path), oversized = ?2 WHERE id = ?3",
                    params![item.image_path, item.oversized, id],
                )?;
            }
            if enqueue && item.should_sync_capture() {
                queue_capture(&tx, id)?;
            } else {
                // 行已被另外一次复制替换，旧请求不能读取替换后的内容。
                tx.execute("DELETE FROM upload_outbox WHERE entry_id=?1", [id])?;
            }
            // server_id 单独更新:若与其它行 UNIQUE 冲突(极端情况)则保留原值
            if let Some(sid) = item.server_id {
                if tx
                    .execute("UPDATE entries SET server_id = ?1 WHERE id = ?2", params![sid, id])
                    .is_err()
                {
                    log::debug!("TouchByHash 更新 server_id 冲突,保留原值");
                }
            }
            refresh_search_blobs(&tx, id)?;
            tx.commit()?;
            Ok(TouchResult::Updated(id))
        })
    }

    /// 按内容哈希读取最新本地条目,用于离线捕获与重复内容置顶后的 UI 更新。
    pub fn find_by_hash(&self, content_hash: &str) -> Result<Option<HistoryItem>, rusqlite::Error> {
        if content_hash.is_empty() {
            return Ok(None);
        }
        self.with_inner(|inner| {
            let mut stmt = inner.conn.prepare(
                "SELECT id, server_id, type, text, image_path, image_ref, device_id, device_name, \
                 created_at, origin, starred, content_hash, source_app_name, source_app_path, \
                 source_app_icon, remark, html, file_paths, oversized FROM entries \
                 WHERE content_hash = ?1 ORDER BY created_at DESC LIMIT 1",
            )?;
            stmt.query_row(params![content_hash], read_item).optional()
        })
    }

    /// 按服务端 ID 查询本地条目(远端推送/补齐去重)。
    pub fn find_by_id(&self, id: i64) -> Result<Option<HistoryItem>, rusqlite::Error> {
        self.with_inner(|inner| {
            inner.conn.query_row(
                "SELECT id, server_id, type, text, image_path, image_ref, device_id, device_name,
                 created_at, origin, starred, content_hash, source_app_name, source_app_path,
                 source_app_icon, remark, html, file_paths, oversized FROM entries WHERE id = ?1",
                params![id], read_item,
            ).optional()
        })
    }

    /// A nonzero retry time is set only after the immediate retry budget was exhausted.
    pub fn upload_counts(&self) -> Result<(i64, i64), rusqlite::Error> {
        self.with_inner(|inner| inner.conn.query_row(
            "SELECT COUNT(*), COUNT(*) FILTER (WHERE available_at > 0) FROM upload_outbox
             WHERE server=(SELECT server FROM sync_context)",
            [], |row| Ok((row.get(0)?, row.get(1)?)),
        ))
    }

    pub fn pending_uploads(&self, limit: i64) -> Result<Vec<(i64, i64)>, rusqlite::Error> {
        self.with_inner(|inner| {
            inner.conn.execute("DELETE FROM upload_outbox WHERE entry_id NOT IN (SELECT id FROM entries)", [])?;
            let mut stmt = inner.conn.prepare("SELECT entry_id, revision FROM upload_outbox
                WHERE server=(SELECT server FROM sync_context) AND available_at <= ?1 ORDER BY entry_id LIMIT ?2")?;
            let rows = stmt.query_map(params![now_ticks(), limit], |row| Ok((row.get(0)?, row.get(1)?)))?;
            rows.collect()
        })
    }

    pub(crate) fn upload_pending(&self, id: i64, revision: i64) -> rusqlite::Result<bool> {
        self.with_inner(|inner| inner.conn.query_row("SELECT EXISTS(SELECT 1 FROM upload_outbox
            WHERE entry_id=?1 AND revision=?2 AND server=(SELECT server FROM sync_context))",
            [id, revision], |r| r.get(0)))
    }

    pub fn complete_upload(&self, id: i64, revision: i64) -> Result<(), rusqlite::Error> {
        self.with_inner(|inner| {
            inner.conn.execute("DELETE FROM upload_outbox WHERE entry_id = ?1 AND revision = ?2
                AND server=(SELECT server FROM sync_context)", params![id, revision])?;
            Ok(())
        })
    }

    pub fn defer_upload(&self, id: i64, revision: i64) -> Result<(), rusqlite::Error> {
        self.with_inner(|inner| {
            inner.conn.execute("UPDATE upload_outbox SET available_at = ?3 WHERE entry_id = ?1 AND revision = ?2
                AND server=(SELECT server FROM sync_context)",
                params![id, revision, now_ticks() + 60 * 10_000_000])?;
            Ok(())
        })
    }

    pub fn resume_uploads(&self) -> Result<(), rusqlite::Error> {
        self.with_inner(|inner| {
            inner.conn.execute("UPDATE upload_outbox SET available_at = 0 WHERE server=(SELECT server FROM sync_context)", [])?;
            Ok(())
        })
    }

    /// 按服务端 ID 查询本地条目(远端推送/补齐去重)。
    pub fn find_by_server_id(&self, server_id: i64) -> Result<Option<HistoryItem>, rusqlite::Error> {
        self.with_inner(|inner| {
            let mut stmt = inner.conn.prepare(
                "SELECT id, server_id, type, text, image_path, image_ref, device_id, device_name, \
                 created_at, origin, starred, content_hash, source_app_name, source_app_path, \
                 source_app_icon, remark, html, file_paths, oversized FROM entries \
                 WHERE server_id = ?1 LIMIT 1",
            )?;
            stmt.query_row(params![server_id], read_item).optional()
        })
    }

    /// 用服务端记录恢复消息的真实发送方(仅限互传/手动推送条目)。
    ///
    /// 历史遗留:本机复制到与远端互传相同的内容时,旧的 `touch_by_hash`
    /// 会把 device_id/device_name 改成本机,导致互传页把对方消息标成本机名字。
    /// 连接服务器后按 server_id 对账,以服务端为准修正。
    pub fn set_device_by_server_id(
        &self,
        server_id: i64,
        device_id: &str,
        device_name: Option<&str>,
    ) -> Result<(), rusqlite::Error> {
        if device_id.trim().is_empty() {
            return Ok(());
        }
        self.with_inner(|inner| {
            let conn = &mut inner.conn;
            let tx = conn.transaction()?;
            let id: Option<i64> = tx
                .query_row(
                    "SELECT id FROM entries WHERE server_id = ?1
                       AND (origin = 2 OR source_app_name IN ('即时互传', '手动推送'))
                       AND device_id <> ?2 LIMIT 1",
                    params![server_id, device_id],
                    |r| r.get(0),
                )
                .optional()?;
            let Some(id) = id else { return Ok(()) };
            tx.execute(
                "UPDATE entries SET device_id = ?1, device_name = ?2 WHERE id = ?3",
                params![device_id, device_name, id],
            )?;
            refresh_search_blobs(&tx, id)?;
            tx.commit()?;
            Ok(())
        })
    }

    /// 互传聊天消息(文本/图片,本端主动发送或远端推送),新→旧。
    ///
    /// 直接在 SQL 层筛选,避免先取最近 N 条全部历史再内存过滤时,
    /// 聊天消息被大量普通剪贴板记录挤出窗口。
    pub fn query_chat(
        &self,
        limit: i64,
    ) -> Result<Vec<HistoryItem>, rusqlite::Error> {
        self.with_inner(|inner| {
            let mut stmt = inner.conn.prepare(
                "SELECT id, server_id, type, text, image_path, image_ref, device_id, device_name, \
                 created_at, origin, starred, content_hash, source_app_name, source_app_path, \
                 source_app_icon, remark, html, file_paths, oversized FROM entries \
                 WHERE type IN ('Text', 'Image') \
                   AND (origin = 2 OR source_app_name IN ('即时互传', '手动推送')) \
                 ORDER BY created_at DESC LIMIT ?1",
            )?;
            let rows = stmt.query_map(params![limit], read_item)?;
            rows.collect()
        })
    }

    /// 按条目数上限清理(设置变更时立即执行)。返回删除条数。
    pub fn prune_to_limit(&self, max: i64) -> Result<usize, rusqlite::Error> {
        if max <= 0 {
            return Ok(0);
        }
        self.with_inner(|inner| {
            let tx = inner.conn.transaction()?;
            let cleanup = trim_to_limit_tx(&tx, max)?;
            tx.commit()?;
            cleanup_image_cache_paths(
                inner,
                &image_cache_dir(&inner.db_path),
                cleanup.image_paths,
            );
            Ok(cleanup.removed)
        })
    }

    /// 按时间上限清理(超过 days 天的条目删除,0=不清理)。返回删除条数。
    pub fn prune_older_than(&self, days: i64) -> Result<usize, rusqlite::Error> {
        if days <= 0 {
            return Ok(0);
        }
        self.with_inner(|inner| {
            let tx = inner.conn.transaction()?;
            let cutoff = {
                let now = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .expect("系统时间早于 1970");
                let millis = now.as_secs_f64() * 1000.0 - (days as f64) * 86_400_000.0;
                millis_to_ticks(millis as i64)
            };
            let doomed_paths: Vec<String> = {
                let mut stmt = tx.prepare(
                    "SELECT image_path FROM entries
                     WHERE starred = 0 AND created_at < ?1 AND image_path IS NOT NULL",
                )?;
                let rows = stmt.query_map(params![cutoff], |r| r.get::<_, String>(0))?;
                rows.collect::<Result<Vec<_>, _>>()?
            };
            let removed = tx.execute(
                "DELETE FROM entries WHERE starred = 0 AND created_at < ?1",
                params![cutoff],
            )?;
            tx.commit()?;
            cleanup_image_cache_paths(
                inner,
                &image_cache_dir(&inner.db_path),
                doomed_paths,
            );
            Ok(removed)
        })
    }

    /// 同一程序的历史共用一个图标。缺图标或存在多个版本时，返回 NULL 以便统一回填。
    pub fn source_icons_by_path(&self) -> Result<Vec<(String, Option<String>)>, rusqlite::Error> {
        self.with_inner(|inner| {
            let mut stmt = inner.conn.prepare(
                "SELECT source_app_path,
                        CASE WHEN COUNT(source_app_icon) = COUNT(*)
                              AND MIN(source_app_icon) = MAX(source_app_icon)
                             THEN MIN(source_app_icon) END
                 FROM entries WHERE source_app_path IS NOT NULL
                 GROUP BY source_app_path ORDER BY MAX(created_at) DESC",
            )?;
            let mapped = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?;
            mapped.collect::<Result<Vec<_>, _>>()
        })
    }

    /// 图标提取完成时只更新仍来自该应用的条目,避免旧任务覆盖新来源。
    pub fn set_source_icon_for_path(&self, path: &str, icon: &str) -> Result<usize, rusqlite::Error> {
        self.with_inner(|inner| inner.conn.execute(
            "UPDATE entries SET source_app_icon = ?1 WHERE source_app_path = ?2 AND source_app_icon IS NOT ?1",
            params![icon, path],
        ))
    }

    /// 本地已同步条目的最大 server_id(增量补齐远端历史的起点)。
    pub fn max_server_id(&self) -> i64 {
        self.with_inner(|inner| {
            inner.conn.query_row(
                "SELECT COALESCE(MAX(server_id), 0) FROM entries",
                [],
                |r| r.get(0),
            )
        })
        .unwrap_or(0)
    }

    pub fn delete(&self, id: i64) -> Result<(), rusqlite::Error> {
        self.with_inner(|inner| {
            let tx = inner.conn.transaction()?;
            let image_path = tx
                .query_row(
                    "SELECT image_path FROM entries WHERE id = ?1",
                    params![id],
                    |row| row.get::<_, Option<String>>(0),
                )
                .optional()?
                .flatten();
            tx.execute("DELETE FROM entries WHERE id = ?1", params![id])?;
            tx.commit()?;
            if let Some(path) = image_path {
                cleanup_image_cache_paths(
                    inner,
                    &image_cache_dir(&inner.db_path),
                    vec![path],
                );
            }
            Ok(())
        })
    }

    pub fn repair_image_cache(&self, content_hash: &str, path: &str, oversized: bool) -> Result<(), rusqlite::Error> {
        self.with_inner(|inner| {
            inner.conn.execute("UPDATE entries SET image_path = ?1, oversized = ?2
                WHERE content_hash = ?3 AND type = 'Image'", params![path, oversized, content_hash])?;
            Ok(())
        })
    }

    pub fn restore_remote_image_cache(&self, server_id: i64, content_hash: &str, path: &str) -> Result<(), rusqlite::Error> {
        self.with_inner(|inner| {
            inner.conn.execute("UPDATE entries SET image_path = ?1, content_hash = ?2
                WHERE server_id = ?3 AND type = 'Image'", params![path, content_hash, server_id])?;
            Ok(())
        })
    }

    pub fn is_chat_deleted(&self, server_id: i64) -> Result<bool, rusqlite::Error> {
        self.with_inner(|inner| inner.conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM remote_links r WHERE server=(SELECT server FROM sync_context)
             AND server_id=?1 AND manual=1 AND NOT EXISTS(SELECT 1 FROM entries WHERE id=r.entry_id))",
            params![server_id], |row| row.get(0),
        ))
    }

    /// File transfers have their own cache and never become clipboard entries.
    pub fn cache_transfer_file(&self, id: &str, payload: &serde_json::Value) -> Result<(), rusqlite::Error> {
        if id.is_empty() { return Ok(()); }
        self.with_inner(|inner| {
            let tx = inner.conn.transaction()?;
            tx.execute(
                "INSERT INTO transfer_files (file_id, payload, received_at) VALUES (?1, ?2, ?3)
                 ON CONFLICT(file_id) DO UPDATE SET payload = excluded.payload",
                params![id, payload.to_string(), now_ticks()],
            )?;
            tx.execute("DELETE FROM transfer_files WHERE file_id IN
                (SELECT file_id FROM transfer_files ORDER BY received_at DESC LIMIT -1 OFFSET 200)", [])?;
            tx.commit()
        })
    }

    pub fn query_transfer_files(&self) -> Result<Vec<serde_json::Value>, rusqlite::Error> {
        self.with_inner(|inner| {
            let mut stmt = inner.conn.prepare("SELECT payload, received_at FROM transfer_files ORDER BY received_at")?;
            let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))?;
            let mut files = Vec::new();
            for row in rows {
                let (payload, received_at) = row?;
                if let Ok(mut file) = serde_json::from_str::<serde_json::Value>(&payload) {
                    file["receivedAt"] = ticks_to_millis(received_at).into();
                    files.push(file);
                }
            }
            Ok(files)
        })
    }

    pub fn delete_transfer_file(&self, id: &str) -> Result<(), rusqlite::Error> {
        self.with_inner(|inner| { inner.conn.execute("DELETE FROM transfer_files WHERE file_id = ?1", params![id])?; Ok(()) })
    }

    pub fn clear_transfer_files(&self) -> Result<usize, rusqlite::Error> {
        self.with_inner(|inner| inner.conn.execute("DELETE FROM transfer_files", []))
    }

    /// 清空互传会话记录(仅本机):删除「即时互传/手动推送」的文本与图片条目。
    /// 返回删除条数。仍被其它条目引用的图片文件会被保留。
    pub fn clear_chat(&self) -> Result<usize, rusqlite::Error> {
        self.with_inner(|inner| {
            let conn = &mut inner.conn;
            let tx = conn.transaction()?;
            const CHAT_WHERE: &str =
                "type IN ('Text', 'Image') AND (origin = 2 OR source_app_name IN ('即时互传', '手动推送'))";
            tx.execute(&format!("INSERT INTO chat_waves(server,wave)
                SELECT (SELECT server FROM sync_context), COALESCE(MAX(server_id),0) FROM entries WHERE {CHAT_WHERE}
                ON CONFLICT(server) DO UPDATE SET wave=MAX(wave,excluded.wave)"), [])?;

            let doomed_paths: Vec<String> = {
                let mut stmt = tx.prepare(&format!(
                    "SELECT image_path FROM entries WHERE image_path IS NOT NULL AND {CHAT_WHERE}"
                ))?;
                let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
                rows.collect::<Result<Vec<_>, _>>()?
            };

            let removed = tx.execute(&format!("DELETE FROM entries WHERE {CHAT_WHERE}"), [])?;
            tx.commit()?;
            cleanup_image_cache_paths(
                inner,
                &image_cache_dir(&inner.db_path),
                doomed_paths,
            );
            Ok(removed)
        })
    }

    /// 互传会话里已同步条目的最大 server_id(清空时记录水位,避免再次补齐)。
    pub fn max_chat_server_id(&self) -> Result<Option<i64>, rusqlite::Error> {
        self.with_inner(|inner| {
            let v = inner.conn.query_row(
                "SELECT MAX(server_id) FROM entries
                 WHERE server_id IS NOT NULL
                   AND type IN ('Text', 'Image')
                   AND (origin = 2 OR source_app_name IN ('即时互传', '手动推送'))",
                [],
                |r| r.get::<_, Option<i64>>(0),
            )?;
            Ok(v)
        })
    }

    pub fn toggle_star(&self, id: i64, starred: bool) -> Result<(), rusqlite::Error> {
        self.with_inner(|inner| {
            inner.conn.execute(
                "UPDATE entries SET starred = ?1 WHERE id = ?2",
                params![starred as i64, id],
            )?;
            Ok(())
        })
    }

    /// 编辑条目文本(仅更新本地记录)。
    pub fn update_text(&self, id: i64, text: &str) -> Result<(), rusqlite::Error> {
        self.with_inner(|inner| {
            let tx = inner.conn.transaction()?;
            if tx.execute("UPDATE entries SET text = ?1, html = NULL, content_hash = ?3
                WHERE id = ?2 AND type = 'Text' AND text IS NOT ?1", params![text, id, hash::hash_text(text, None)])? == 0 {
                return Ok(());
            }
            tx.execute("DELETE FROM upload_outbox WHERE entry_id=?1 AND server IS NOT (SELECT server FROM sync_context)", [id])?;
            // An edit during an in-flight upload invalidates that upload's acknowledgement.
            tx.execute("UPDATE upload_outbox SET revision = revision + 1, available_at = 0 WHERE entry_id = ?1", params![id])?;
            // 文本是拼音检索的主要来源,改完必须重算检索串,否则新内容用拼音搜不到
            refresh_search_blobs(&tx, id)?;
            tx.commit()
        })
    }

    /// 更新条目自定义备注。若 remark 为空或纯空白则存为 NULL。
    pub fn update_remark(&self, id: i64, remark: Option<&str>) -> Result<(), rusqlite::Error> {
        self.with_inner(|inner| {
            let trimmed = remark.map(str::trim).filter(|s| !s.is_empty());
            let tx = inner.conn.transaction()?;
            tx.execute(
                "UPDATE entries SET remark = ?1, starred = CASE WHEN ?1 IS NULL THEN starred ELSE 1 END WHERE id = ?2",
                params![trimmed, id],
            )?;
            refresh_search_blobs(&tx, id)?;
            tx.commit()
        })
    }

    /// 清空历史(含图片缓存,不可恢复;始终保留收藏项,除非 keep_starred=false)。
    pub fn clear(&self, keep_starred: bool) -> Result<(), rusqlite::Error> {
        self.with_inner(|inner| {
            let tx = inner.conn.transaction()?;
            let sql = if keep_starred {
                "SELECT image_path FROM entries WHERE image_path IS NOT NULL AND starred = 0"
            } else {
                "SELECT image_path FROM entries WHERE image_path IS NOT NULL"
            };
            let paths: Vec<String> = {
                let mut stmt = tx.prepare(sql)?;
                let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
                rows.collect::<Result<Vec<_>, _>>()?
            };
            let del = if keep_starred {
                "DELETE FROM entries WHERE starred = 0"
            } else {
                "DELETE FROM entries"
            };
            tx.execute(del, [])?;
            tx.commit()?;
            cleanup_image_cache_paths(
                inner,
                &image_cache_dir(&inner.db_path),
                paths,
            );
            Ok(())
        })
    }

    fn with_inner<T>(&self, f: impl FnOnce(&mut Inner) -> Result<T, rusqlite::Error>) -> Result<T, rusqlite::Error> {
        let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        purge_expired_undo(&mut guard);
        f(&mut guard)
    }
}

fn normalize_tags(tags: &[String]) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut normalized = Vec::new();
    for tag in tags {
        let tag = tag.trim();
        if !tag.is_empty() && seen.insert(tag.to_string()) {
            normalized.push(tag.to_string());
        }
    }
    normalized
}

fn load_entry_tags(conn: &Connection, id: i64) -> Result<Vec<String>, rusqlite::Error> {
    let mut stmt = conn.prepare(
        "SELECT tag FROM entry_tags WHERE entry_id = ?1 ORDER BY position ASC, tag ASC",
    )?;
    let rows = stmt.query_map(params![id], |row| row.get::<_, String>(0))?;
    rows.collect()
}

fn load_items_by_ids(conn: &Connection, ids: &[i64]) -> Result<Vec<HistoryItem>, rusqlite::Error> {
    let mut items = Vec::new();
    for chunk in ids.chunks(400) {
        let placeholders = vec!["?"; chunk.len()].join(",");
        let sql = format!(
            "SELECT id, server_id, type, text, image_path, image_ref, device_id, device_name, \
             created_at, origin, starred, content_hash, source_app_name, source_app_path, \
             source_app_icon, remark, html, file_paths, oversized \
             FROM entries WHERE id IN ({placeholders})"
        );
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map(rusqlite::params_from_iter(chunk.iter()), read_item)?;
        items.extend(rows.collect::<Result<Vec<_>, _>>()?);
    }
    items.sort_by_key(|item| item.id);
    Ok(items)
}

fn delete_entries_by_ids(conn: &Connection, ids: &[i64]) -> Result<usize, rusqlite::Error> {
    let mut removed = 0;
    for chunk in ids.chunks(400) {
        let placeholders = vec!["?"; chunk.len()].join(",");
        removed += conn.execute(
            &format!("DELETE FROM entries WHERE id IN ({placeholders})"),
            rusqlite::params_from_iter(chunk.iter()),
        )?;
    }
    Ok(removed)
}

fn purge_expired_undo(inner: &mut Inner) {
    let now = now_millis();
    let expired: Vec<String> = inner
        .undo_batches
        .iter()
        .filter(|(_, batch)| now >= batch.expires_at_millis)
        .map(|(token, _)| token.clone())
        .collect();
    let mut image_paths = Vec::new();
    for token in expired {
        if let Some(batch) = inner.undo_batches.remove(&token) {
            image_paths.extend(batch.unchanged_image_paths());
        }
    }
    if !image_paths.is_empty() {
        let cache_dir = image_cache_dir(&inner.db_path);
        cleanup_image_cache_paths(inner, &cache_dir, image_paths);
    }
}

fn image_cache_dir(db_path: &Path) -> PathBuf {
    db_path
        .parent()
        .unwrap_or_else(|| Path::new(""))
        .join("images")
}

fn is_cache_png(path: &Path) -> bool {
    path.extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| extension.eq_ignore_ascii_case("png"))
}


fn referenced_image_paths(conn: &Connection) -> Result<HashSet<PathBuf>, rusqlite::Error> {
    let mut stmt = conn.prepare(
        "SELECT DISTINCT image_path FROM entries WHERE image_path IS NOT NULL AND image_path <> ''",
    )?;
    let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
    let mut referenced = HashSet::new();
    for raw in rows {
        let raw = raw?;
        if let Ok(canonical) = std::fs::canonicalize(raw) {
            referenced.insert(canonical);
        }
    }
    Ok(referenced)
}

/// 提交后再物理清理候选图片。只处理缓存 images 目录内、仍存在且无引用的普通 PNG。
fn cleanup_image_cache_paths(
    inner: &Inner,
    cache_dir: &Path,
    candidates: Vec<String>,
) {
    let candidates: HashSet<String> = candidates
        .into_iter()
        .filter(|path| !path.is_empty())
        .collect();
    if candidates.is_empty() {
        return;
    }
    let Ok(cache_root) = std::fs::canonicalize(cache_dir) else {
        return;
    };
    if !cache_root.is_dir() {
        return;
    }
    let referenced = match referenced_image_paths(&inner.conn) {
        Ok(referenced) => referenced,
        Err(error) => {
            log::warn!("读取图片引用失败，跳过缓存清理: {error}");
            return;
        }
    };
    for path in candidates {
        let path = Path::new(&path);
        if !is_cache_png(path) {
            continue;
        }
        let Ok(metadata) = std::fs::symlink_metadata(path) else {
            continue;
        };
        if !metadata.file_type().is_file() {
            continue;
        }
        let Ok(canonical) = std::fs::canonicalize(path) else {
            continue;
        };
        if canonical.parent() != Some(cache_root.as_path()) || referenced.contains(&canonical)
            || inner.undo_batches.values().any(|batch| batch.images.contains_key(&canonical)) {
            continue;
        }
        if let Err(error) = std::fs::remove_file(&canonical) {
            log::warn!("清理图片缓存失败({}): {error}", canonical.display());
        }
    }
}


fn insert_restored_entry(
    tx: &rusqlite::Transaction<'_>,
    item: &HistoryItem,
) -> Result<(), rusqlite::Error> {
    let (pinyin_blob, initials_blob) = build_search_blobs(&build_pinyin_source(item));
    tx.execute(
        "INSERT INTO entries
            (id, server_id, type, text, image_path, image_ref, device_id, device_name, created_at,
             origin, starred, content_hash, source_app_name, source_app_path, source_app_icon,
             remark, html, file_paths, pinyin_blob, initials_blob, oversized)
         VALUES
            (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21)",
        params![
            item.id,
            item.server_id,
            item.entry_type,
            item.text,
            item.image_path,
            item.image_ref,
            item.device_id,
            item.device_name,
            item.created_at_ticks,
            item.origin,
            item.starred as i64,
            item.content_hash,
            item.source_app_name,
            item.source_app_path,
            item.source_app_icon,
            item.remark,
            item.html,
            item.file_paths_json,
            pinyin_blob,
            initials_blob,
            item.oversized as i64,
        ],
    )?;
    Ok(())
}

fn restore_undo_batch(
    conn: &mut Connection,
    batch: &UndoBatch,
) -> Result<(), HistoryUndoError> {
    let tx = conn.transaction()?;
    if current_server(&tx)? != batch.server {
        return Err(HistoryUndoError::Conflict("同步服务器已切换".into()));
    }
    for item in &batch.entries {
        let same_id: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM entries WHERE id = ?1)",
            params![item.id],
            |row| row.get(0),
        )?;
        if same_id {
            return Err(HistoryUndoError::Conflict(format!(
                "记录 #{} 已重新出现",
                item.id
            )));
        }
        if let Some(server_id) = item.server_id {
            let same_server_id: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM entries WHERE server_id = ?1)",
                params![server_id],
                |row| row.get(0),
            )?;
            if same_server_id {
                return Err(HistoryUndoError::Conflict(format!(
                    "记录 #{} 已被远端同步更新",
                    item.id
                )));
            }
        }
    }

    for (path, original) in &batch.images {
        if image_digest(path).as_ref() != Some(original) {
            return Err(HistoryUndoError::Conflict("图片缓存已变化".into()));
        }
    }
    {
        for item in &batch.entries {
            insert_restored_entry(&tx, item)?;
        }
        for snapshot in &batch.tags {
            for (position, tag) in snapshot.tags.iter().enumerate() {
                tx.execute(
                    "INSERT OR REPLACE INTO entry_tags (entry_id, tag, position) VALUES (?1, ?2, ?3)",
                    params![snapshot.entry_id, tag, position as i64],
                )?;
            }
        }
        for snapshot in &batch.outbox {
            tx.execute(
                "INSERT OR REPLACE INTO upload_outbox (entry_id, revision, available_at, server)
                 VALUES (?1, ?2, ?3, ?4)",
                params![
                    snapshot.entry_id,
                    snapshot.revision,
                    snapshot.available_at,
                    snapshot.server
                ],
            )?;
        }
    }
    tx.commit()?;
    Ok(())
}

/// 建储存目录,io 错误统一映射为 SQLITE_CANTOPEN(目录在只读盘/权限不足等)。
fn storage_dir_creation(dir: &Path) -> Result<(), std::io::Error> {
    std::fs::create_dir_all(dir)
}

fn map_io<T>(r: Result<T, std::io::Error>) -> Result<T, rusqlite::Error> {
    r.map_err(|e| {
        rusqlite::Error::SqliteFailure(
            rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_CANTOPEN),
            Some(e.to_string()),
        )
    })
}

/// 打开连接并应用性能相关 PRAGMA。
///
/// WAL 是关键:默认 DELETE 日志模式下每条自动提交写语句都要走一轮 journal 文件
/// fsync;实测(真实库副本)单条 UPDATE:DELETE 自动提交 3448us / WAL 自动提交 577us。
/// synchronous=NORMAL 是 WAL 下的推荐配置:仍保证数据库不会损坏,
/// 只是崩溃时可能丢掉最后一个事务(对剪贴板历史完全可以接受)。
fn open_connection(db_path: &Path) -> Result<Connection, rusqlite::Error> {
    let conn = Connection::open(db_path)?;
    conn.create_scalar_function(
        "is_web_link",
        1,
        FunctionFlags::SQLITE_UTF8 | FunctionFlags::SQLITE_DETERMINISTIC,
        |ctx| {
            let text = ctx.get_raw(0).as_str().ok();
            Ok(text.and_then(crate::smart::parse_web_link).is_some())
        },
    )?;
    if let Err(e) = conn.pragma_update(None, "journal_mode", "WAL") {
        // 储存目录在只读/网络盘等场景可能不支持 WAL:退回默认模式也要能用
        log::warn!("启用 WAL 失败,继续使用默认日志模式: {e}");
    }
    conn.pragma_update(None, "synchronous", "NORMAL")?;
    Ok(conn)
}

fn current_server(conn: &Connection) -> rusqlite::Result<String> {
    conn.query_row("SELECT server FROM sync_context", [], |row| row.get(0))
}

// 保留旧库的 UNIQUE(server_id)。entries 只展示当前服务器的编号，切换时恢复对应的关联。
fn bind_server(conn: &mut Connection, server: &str, dir: &Path) -> rusqlite::Result<()> {
    let server = crate::sync::route::canonical(server);
    let server = if server.is_empty() { ":unconfigured" } else { server };
    let tx = conn.transaction()?;
    let previous = current_server(&tx)?;
    if previous == server { return Ok(()); }
    tx.execute("UPDATE sync_context SET server=?1", [server])?;
    if previous.is_empty() {
        // 升级时只接管已有历史。旧队列没有目标信息，server 为 NULL，禁止自动补发。
        tx.execute("UPDATE remote_links SET server=?1 WHERE server=''", [server])?;
        if let Some(wave) = std::fs::read_to_string(dir.join("chat-cleared.wave")).ok()
            .and_then(|s| s.trim().parse::<i64>().ok()) {
            tx.execute("INSERT OR IGNORE INTO chat_waves VALUES (?1,?2)", params![server, wave])?;
        }
    } else {
        tx.execute("UPDATE entries SET server_id=NULL, image_ref=NULL WHERE server_id IS NOT NULL", [])?;
        tx.execute("UPDATE entries AS e SET server_id=r.server_id, image_ref=r.image_ref
            FROM remote_links r WHERE r.server=?1 AND r.entry_id=e.id
            AND r.server_id=(SELECT MAX(server_id) FROM remote_links WHERE server=?1 AND entry_id=e.id)", [server])?;
    }
    tx.commit()
}

fn ensure_sync_schema(conn: &Connection) -> rusqlite::Result<()> {
    let tx = conn.unchecked_transaction()?;
    if !tx.query_row("SELECT EXISTS(SELECT 1 FROM pragma_table_info('upload_outbox') WHERE name='server')",
        [], |row| row.get::<_, bool>(0))? {
        tx.execute_batch("ALTER TABLE upload_outbox ADD COLUMN server TEXT;")?;
    }
    tx.execute_batch("CREATE TABLE IF NOT EXISTS sync_context (server TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS chat_waves (server TEXT PRIMARY KEY, wave INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS remote_links (
            server TEXT NOT NULL, server_id INTEGER NOT NULL, entry_id INTEGER NOT NULL,
            image_ref TEXT, manual INTEGER NOT NULL, PRIMARY KEY(server,server_id)
        );
        CREATE INDEX IF NOT EXISTS remote_links_entry ON remote_links(server,entry_id,server_id);")?;
    if tx.execute("INSERT INTO sync_context SELECT '' WHERE NOT EXISTS(SELECT 1 FROM sync_context)", [])? > 0 {
        tx.execute_batch("INSERT INTO remote_links
            SELECT '',server_id,id,image_ref,origin=2 OR COALESCE(source_app_name,'') IN ('即时互传','手动推送')
            FROM entries WHERE server_id IS NOT NULL;
            INSERT OR IGNORE INTO remote_links SELECT '', server_id, 0, NULL, 1 FROM chat_deleted_entries;")?;
    }
    for (name, event) in [("insert","INSERT"), ("update","UPDATE OF server_id")] {
        tx.execute_batch(&format!("CREATE TRIGGER IF NOT EXISTS link_remote_{name} AFTER {event} ON entries
            WHEN NEW.server_id IS NOT NULL BEGIN
                INSERT OR IGNORE INTO remote_links VALUES (
                    (SELECT server FROM sync_context), NEW.server_id, NEW.id, NEW.image_ref,
                    NEW.origin=2 OR COALESCE(NEW.source_app_name,'') IN ('即时互传','手动推送')
                );
            END;"))?;
    }
    tx.commit()
}

/// 建表 + 兼容迁移。
fn ensure_schema(conn: &Connection) -> Result<(), rusqlite::Error> {
    conn.execute_batch("CREATE TABLE IF NOT EXISTS transfer_files (
        file_id TEXT PRIMARY KEY, payload TEXT NOT NULL, received_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS chat_deleted_entries (server_id INTEGER PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS upload_outbox (
        entry_id INTEGER PRIMARY KEY, revision INTEGER NOT NULL, available_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS entry_tags (
        entry_id INTEGER NOT NULL,
        tag TEXT NOT NULL,
        position INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (entry_id, tag)
    );")?;
    conn.execute_batch(
        "CREATE INDEX IF NOT EXISTS idx_entry_tags_entry ON entry_tags(entry_id);
         CREATE INDEX IF NOT EXISTS idx_entry_tags_tag ON entry_tags(tag);",
    )?;
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS entries (
            id          INTEGER PRIMARY KEY AUTOINCREMENT,
            server_id   INTEGER UNIQUE,
            type        TEXT NOT NULL,
            text        TEXT,
            image_path  TEXT,
            image_ref   TEXT,
            device_id   TEXT NOT NULL,
            device_name TEXT,
            created_at  INTEGER NOT NULL,
            origin      INTEGER NOT NULL DEFAULT 0,
            starred     INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS idx_entries_created ON entries(created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_entries_type ON entries(type);",
    )?;
    conn.execute_batch("CREATE TRIGGER IF NOT EXISTS entries_delete_upload AFTER DELETE ON entries
        BEGIN DELETE FROM upload_outbox WHERE entry_id = OLD.id; END;")?;
    conn.execute_batch("CREATE TRIGGER IF NOT EXISTS entries_delete_tags AFTER DELETE ON entries
        BEGIN DELETE FROM entry_tags WHERE entry_id = OLD.id; END;")?;
    ensure_column(conn, "content_hash", "TEXT")?;
    conn.execute_batch("CREATE INDEX IF NOT EXISTS idx_entries_hash ON entries(content_hash);")?;
    ensure_column(conn, "source_app_name", "TEXT")?;
    ensure_column(conn, "source_app_path", "TEXT")?;
    ensure_column(conn, "source_app_icon", "TEXT")?;
    ensure_column(conn, "remark", "TEXT")?;
    ensure_column(conn, "html", "TEXT")?;
    // 该列与 image_path 语义严格分离:文件条目不得写入 image_path
    ensure_column(conn, "file_paths", "TEXT")?;
    ensure_column(conn, "pinyin_blob", "TEXT")?;
    ensure_column(conn, "initials_blob", "TEXT")?;
    ensure_column(conn, "oversized", "INTEGER NOT NULL DEFAULT 0")?;
    ensure_sync_schema(conn)?;
    backfill_content_hashes(conn)?;
    backfill_search_blobs(conn)?;
    ensure_search_index(conn)?;
    Ok(())
}

fn search_phrase(s: &str) -> Option<String> {
    if s.contains('\0') || s.trim() != s || s.chars().nth(2).is_none() {
        return None;
    }
    Some(format!("\"{}\"", s.replace('"', "\"\"")))
}

/// Build once on upgrade. Keep the index and its triggers in the same transaction so
/// an interrupted migration cannot leave a partially indexed history.
fn ensure_search_index(conn: &Connection) -> Result<(), rusqlite::Error> {
    if conn.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE name='history_fts')", [], |r| r.get::<_, bool>(0))? {
        return Ok(());
    }
    let tx = conn.unchecked_transaction()?;
    let columns = "text,remark,source_app_name,device_name,file_paths,pinyin_blob,initials_blob";
    let projection = |prefix: &str| columns.split(',').map(|col| {
        if col == "file_paths" {
            format!("replace({prefix}file_paths,char(92)||char(92),char(92))")
        } else {
            format!("{prefix}{col}")
        }
    }).collect::<Vec<_>>().join(",");
    let insert = format!("INSERT INTO history_fts(rowid,{columns}) VALUES(new.id,{});", projection("new."));
    let changed = columns.split(',').map(|col| format!("old.{col} IS NOT new.{col}"))
        .collect::<Vec<_>>().join(" OR ");
    tx.execute_batch(&format!(
        "CREATE VIRTUAL TABLE history_fts USING fts5({columns},content='',contentless_delete=1,tokenize='trigram');
         INSERT INTO history_fts(rowid,{columns}) SELECT id,{} FROM entries;
         CREATE TRIGGER history_fts_insert AFTER INSERT ON entries BEGIN {insert} END;
         CREATE TRIGGER history_fts_delete AFTER DELETE ON entries BEGIN
             DELETE FROM history_fts WHERE rowid=old.id;
         END;
         CREATE TRIGGER history_fts_update AFTER UPDATE OF {columns} ON entries WHEN {changed} BEGIN
             DELETE FROM history_fts WHERE rowid=old.id;
             {insert}
         END;", projection("")
    ))?;
    tx.commit()
}

/// 兼容旧库:按需新增列(PRAGMA table_info 逐列检查)。
fn ensure_column(conn: &Connection, name: &str, decl: &str) -> Result<(), rusqlite::Error> {
    let exists: bool = conn
        .prepare("PRAGMA table_info(entries)")?
        .query_map([], |r| r.get::<_, String>(1))?
        .filter_map(Result::ok)
        .any(|col| col == name);
    if !exists {
        conn.execute_batch(&format!("ALTER TABLE entries ADD COLUMN {name} {decl};"))?;
    }
    Ok(())
}

/// 为存量条目回填内容哈希(文本取文本哈希,图片取缓存文件字节哈希,文件取路径元数据哈希)。
fn backfill_content_hashes(conn: &Connection) -> Result<(), rusqlite::Error> {
    let rows: Vec<(i64, String, Option<String>, Option<String>, Option<String>, Option<String>)> = {
        let mut stmt = conn.prepare(
            "SELECT id, type, text, image_path, html, file_paths FROM entries WHERE content_hash IS NULL",
        )?;
        let mapped = stmt.query_map([], |r| {
            Ok((
                r.get(0)?,
                r.get(1)?,
                r.get(2)?,
                r.get(3)?,
                r.get(4)?,
                r.get(5)?,
            ))
        })?;
        mapped.collect::<Result<Vec<_>, _>>()?
    };
    for (id, entry_type, text, image_path, html, file_paths) in rows {
        let hash_value: Option<String> = if entry_type == TYPE_TEXT {
            text.filter(|t| !t.is_empty())
                .map(|t| hash::hash_text(&t, html.as_deref()))
        } else if entry_type == TYPE_IMAGE {
            image_path
                .filter(|p| Path::new(p).is_file())
                .and_then(|p| std::fs::read(p).ok())
                .map(|b| hash::hash_bytes(&b))
        } else if entry_type == TYPE_FILE {
            file_paths
                .filter(|j| !j.is_empty())
                .map(|j| file_meta::compute_hash(&file_meta::parse(Some(&j))))
                .filter(|h| !h.is_empty())
        } else {
            None
        };
        if let Some(h) = hash_value {
            conn.execute(
                "UPDATE entries SET content_hash = ?1 WHERE id = ?2",
                params![h, id],
            )?;
        }
    }
    Ok(())
}

/// 拼出用于拼音检索的源文本。字段与字面检索保持一致,并额外纳入文件名与完整路径。
fn build_pinyin_source(item: &HistoryItem) -> String {
    let mut parts: Vec<&str> = Vec::new();
    for v in [
        item.text.as_deref(),
        item.remark.as_deref(),
        item.source_app_name.as_deref(),
        item.device_name.as_deref(),
    ] {
        if let Some(v) = v {
            if !v.trim().is_empty() {
                parts.push(v);
            }
        }
    }
    let mut source = parts.join(" ");
    if item.entry_type == TYPE_FILE {
        if let Some(json) = item.file_paths_json.as_deref().filter(|j| !j.is_empty()) {
            // 收集为 owned 字符串再拼接,避免借用临时 Vec 的元素
            let mut extra: Vec<String> = Vec::new();
            for f in file_meta::parse(Some(json)) {
                if !f.name.trim().is_empty() {
                    extra.push(f.name);
                }
                if !f.path.trim().is_empty() {
                    extra.push(f.path);
                }
            }
            let joined = extra.join(" ");
            if !source.is_empty() && !joined.is_empty() {
                source.push(' ');
            }
            source.push_str(&joined);
        }
    }
    source
}

/// 由源文本算出「全拼」与「首字母」检索串。
///
/// 多音字的备选读音以分段符追加在同一个字段内:既能让「重庆」同时被
/// zhongqing 与 chongqing 命中,又不破坏两个变体各自内部的音节连续性。
/// 文本不含多音字时只存主读音串,避免存储无谓翻倍。
fn build_search_blobs(source: &str) -> (String, String) {
    if source.is_empty() {
        return (String::new(), String::new());
    }
    // 超长文本只索引前一段:拼音检索是"找哪条记录"的辅助手段,
    // 不截断的话一段 5 万字的复制会生成约 15 万字符的拼音串并长期占库。
    let source: String = if source.chars().count() > MAX_PINYIN_SOURCE_CHARS {
        source.chars().take(MAX_PINYIN_SOURCE_CHARS).collect()
    } else {
        source.to_string()
    };

    let py = pinyin::full_pinyin(&source);
    let py_alt = pinyin::full_pinyin_variant(&source);
    let ini = pinyin::initials(&source);
    let ini_alt = pinyin::initials_variant(&source);

    let pinyin_blob = if !py_alt.is_empty() && py_alt != py {
        format!("{py}{VARIANT_SEPARATOR}{py_alt}")
    } else {
        py
    };
    let initials_blob = if !ini_alt.is_empty() && ini_alt != ini {
        format!("{ini}{VARIANT_SEPARATOR}{ini_alt}")
    } else {
        ini
    };
    (pinyin_blob, initials_blob)
}

/// 转义 LIKE 通配符(配合 SQL 里的 ESCAPE '\')。
/// 用户输入的下划线/百分号必须按字面处理:旧实现把输入直接拼进 '%...%',
/// 导致"搜一个下划线"会命中整库。
fn escape_like(value: &str) -> String {
    value.replace('\\', "\\\\").replace('%', "\\%").replace('_', "\\_")
}

/// 查询串是否为纯 ASCII。拼音检索串只由 a-z0-9 组成,
/// 含中文/全角/emoji 的查询不可能命中它,可以整列跳过以省掉一次全表扫描。
fn is_ascii_only(value: &str) -> bool {
    !value.is_empty() && value.chars().all(|c| (c as u32) < 128)
}

/// 为存量条目回填拼音/首字母检索串。
/// 以 IS NULL 作为"尚未计算"的标记:新写入的条目即使无可检索内容也会写入空串。
fn backfill_search_blobs(conn: &Connection) -> Result<(), rusqlite::Error> {
    let rows: Vec<(i64, Option<String>, Option<String>, Option<String>, Option<String>, Option<String>, Option<String>)> = {
        let mut stmt = conn.prepare(
            "SELECT id, text, remark, source_app_name, device_name, type, file_paths \
             FROM entries WHERE pinyin_blob IS NULL",
        )?;
        let mapped = stmt.query_map([], |r| {
            Ok((
                r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?,
            ))
        })?;
        mapped.collect::<Result<Vec<_>, _>>()?
    };
    if rows.is_empty() {
        return Ok(());
    }
    let row_count = rows.len();
    for (id, text, remark, app, device, entry_type, file_paths) in rows {
        let source = build_pinyin_source(&HistoryItem {
            id,
            server_id: None,
            entry_type: entry_type.unwrap_or_default(),
            text,
            html: None,
            image_path: None,
            image_ref: None,
            file_paths_json: file_paths,
            content_hash: None,
            device_id: String::new(),
            device_name: device,
            source_app_name: app,
            source_app_path: None,
            source_app_icon: None,
            created_at_ticks: 0,
            origin: 0,
            starred: false,
            remark,
            oversized: false,
        });
        let (py, ini) = build_search_blobs(&source);
        conn.execute(
            "UPDATE entries SET pinyin_blob = ?1, initials_blob = ?2 WHERE id = ?3",
            params![py, ini, id],
        )?;
    }
    log::info!("已为 {} 条存量历史回填拼音检索串", row_count);
    Ok(())
}

/// 文本或备注变更后重算该条目的拼音检索串。传入事务时复用调用方事务。
fn refresh_search_blobs(conn: &Connection, id: i64) -> Result<(), rusqlite::Error> {
    let row: Option<(Option<String>, Option<String>, Option<String>, Option<String>, Option<String>, Option<String>)> = conn
        .query_row(
            "SELECT text, remark, source_app_name, device_name, type, file_paths FROM entries WHERE id = ?1",
            params![id],
            |r| {
                Ok((
                    r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?,
                ))
            },
        )
        .optional()?;
    let (text, remark, app, device, entry_type, file_paths) = match row {
        Some(v) => v,
        None => return Ok(()),
    };
    let source = build_pinyin_source(&HistoryItem {
        id,
        server_id: None,
        entry_type: entry_type.unwrap_or_default(),
        text,
        html: None,
        image_path: None,
        image_ref: None,
        file_paths_json: file_paths,
        content_hash: None,
        device_id: String::new(),
        device_name: device,
        source_app_name: app,
        source_app_path: None,
        source_app_icon: None,
        created_at_ticks: 0,
        origin: 0,
        starred: false,
        remark,
        oversized: false,
    });
    let (py, ini) = build_search_blobs(&source);
    conn.execute(
        "UPDATE entries SET pinyin_blob = ?1, initials_blob = ?2 WHERE id = ?3",
        params![py, ini, id],
    )?;
    Ok(())
}

/// 调用方未显式提供时计算内容哈希(文本/图片字节/文件路径元数据)。图片文件缺失则留空。
fn resolve_content_hash(item: &HistoryItem) -> Option<String> {
    if let Some(h) = item.content_hash.as_deref().filter(|h| !h.is_empty()) {
        return Some(h.to_string());
    }
    match item.entry_type.as_str() {
        TYPE_TEXT => item
            .text
            .as_deref()
            .filter(|t| !t.is_empty())
            .map(|t| hash::hash_text(t, item.html.as_deref())),
        TYPE_IMAGE => item
            .image_path
            .as_deref()
            .filter(|p| Path::new(p).is_file())
            .and_then(|p| std::fs::read(p).ok())
            .map(|b| hash::hash_bytes(&b)),
        TYPE_FILE => item
            .file_paths_json
            .as_deref()
            .filter(|j| !j.is_empty())
            .map(|j| file_meta::compute_hash(&file_meta::parse(Some(j))))
            .filter(|h| !h.is_empty()),
        _ => None,
    }
}

struct TrimResult {
    removed: usize,
    image_paths: Vec<String>,
}

fn trim_to_limit_tx(tx: &rusqlite::Transaction, limit: i64) -> Result<TrimResult, rusqlite::Error> {
    let oldest = "SELECT id FROM entries WHERE starred = 0 ORDER BY created_at DESC, id DESC LIMIT -1 OFFSET ?1";
    let image_paths = {
        let mut stmt = tx.prepare(&format!("SELECT image_path FROM entries WHERE image_path IS NOT NULL AND id IN ({oldest})"))?;
        let rows = stmt.query_map([limit], |row| row.get::<_, String>(0))?;
        rows.collect::<Result<Vec<_>, _>>()?
    };
    let removed = tx.execute(&format!("DELETE FROM entries WHERE id IN ({oldest})"), [limit])?;
    Ok(TrimResult { removed, image_paths })
}

fn read_items(rows: &mut rusqlite::Rows<'_>) -> Result<Vec<HistoryItem>, rusqlite::Error> {
    let mut out = Vec::new();
    while let Some(item) = rows.next()? {
        out.push(read_item(&item)?);
    }
    Ok(out)
}

fn read_item(r: &rusqlite::Row<'_>) -> Result<HistoryItem, rusqlite::Error> {
    Ok(HistoryItem {
        id: r.get(0)?,
        server_id: r.get(1)?,
        entry_type: r.get(2)?,
        text: r.get(3)?,
        image_path: r.get(4)?,
        image_ref: r.get(5)?,
        device_id: r.get(6)?,
        device_name: r.get(7)?,
        created_at_ticks: r.get(8)?,
        origin: r.get(9)?,
        starred: r.get::<_, i64>(10)? != 0,
        content_hash: r.get(11)?,
        source_app_name: r.get(12)?,
        source_app_path: r.get(13)?,
        source_app_icon: r.get(14)?,
        remark: r.get(15)?,
        html: r.get(16)?,
        file_paths_json: r.get(17)?,
        oversized: r.get::<_, i64>(18)? != 0,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "nexclip-test-{tag}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn item(type_: &str, text: Option<&str>, device: &str) -> HistoryItem {
        HistoryItem {
            id: 0,
            server_id: None,
            entry_type: type_.to_string(),
            text: text.map(String::from),
            html: None,
            image_path: None,
            image_ref: None,
            file_paths_json: None,
            content_hash: None,
            device_id: "dev-1".into(),
            device_name: Some(device.into()),
            source_app_name: None,
            source_app_path: None,
            source_app_icon: None,
            created_at_ticks: now_ticks(),
            origin: ORIGIN_LOCAL,
            starred: false,
            remark: None,
            oversized: false,
        }
    }

    fn temp_image(dir: &Path, name: &str, bytes: &[u8]) -> String {
        std::fs::create_dir_all(dir.join("images")).unwrap();
        let path = dir.join("images").join(name);
        std::fs::write(&path, bytes).unwrap();
        path.to_string_lossy().into_owned()
    }

    #[test]
    fn insert_and_query_roundtrip() {
        let dir = temp_dir("roundtrip");
        let store = HistoryStore::open(&dir).unwrap();
        assert_eq!(store.count(), 0);

        let mut a = item(TYPE_TEXT, Some("hello world"), "PC-A");
        a.source_app_name = Some("Visual Studio Code".into());
        let id = store.insert(&a).unwrap();
        assert!(id > 0);

        // server_id 去重:相同 server_id 跳过
        let mut b = item(TYPE_TEXT, Some("other"), "PC-B");
        b.server_id = Some(42);
        assert!(store.insert(&b).unwrap() > 0);
        let mut c = item(TYPE_TEXT, Some("dup"), "PC-B");
        c.server_id = Some(42);
        assert_eq!(store.insert(&c).unwrap(), 0);
        // 按 server_id 精确查找:补齐远端历史时用来跳过已存在条目
        assert_eq!(
            store.find_by_server_id(42).unwrap().and_then(|r| r.server_id),
            Some(42)
        );
        assert_eq!(store.max_server_id(), 42);
        assert!(store.find_by_server_id(999).unwrap().is_none());

        let rows = store.query(None, None, false, false, 500, 0).unwrap();
        assert_eq!(rows.len(), 2);
        // 按内容断言(同毫秒插入时 created_at 相同,排序不保证先后)
        let a_row = rows.iter().find(|r| r.id == id).unwrap();
        assert_eq!(a_row.entry_type, TYPE_TEXT);
        assert_eq!(a_row.source_app_name.as_deref(), Some("Visual Studio Code"));

        // created_at 毫秒换算合理(非负且接近当前)
        let now_ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as i64;
        assert!((rows[0].created_at_millis() - now_ms).abs() < 5_000);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn transfer_files_survive_reopen_without_becoming_clipboard_history() {
        let dir = temp_dir("transfer-cache");
        let file = serde_json::json!({"fileId":"file-a", "fileName":"report.bin"});
        {
            let store = HistoryStore::open(&dir).unwrap();
            store.cache_transfer_file("file-a", &file).unwrap();
            store.cache_transfer_file("file-a", &file).unwrap();
            assert_eq!(store.count(), 0);
            assert_eq!(store.query_transfer_files().unwrap().len(), 1);
        }
        let store = HistoryStore::open(&dir).unwrap();
        let files = store.query_transfer_files().unwrap();
        assert_eq!(files[0]["fileId"], file["fileId"]);
        assert!(files[0]["receivedAt"].as_i64().unwrap() > 0);
        store.delete_transfer_file("file-a").unwrap();
        assert!(store.query_transfer_files().unwrap().is_empty());
        store.cache_transfer_file("file-b", &serde_json::json!({"fileId":"file-b"})).unwrap();
        assert_eq!(store.clear_transfer_files().unwrap(), 1);
    }

    #[test]
    fn id_lookup_works_beyond_the_query_page_and_preserves_oversized() {
        let dir = temp_dir("id-lookup");
        let store = HistoryStore::open(&dir).unwrap();
        store.set_max_entries(1000);
        let mut first = item(TYPE_IMAGE, None, "PC");
        first.oversized = true;
        let id = store.insert(&first).unwrap();
        for n in 0..505 {
            let row = item(TYPE_TEXT, Some(&format!("row-{n}")), "PC");
            store.insert(&row).unwrap();
        }
        assert!(store.find_by_id(id).unwrap().unwrap().oversized);
    }

    #[test]
    fn query_chat_includes_remote_text_and_excludes_local_capture() {
        let dir = temp_dir("chat-query");
        let store = HistoryStore::open(&dir).unwrap();

        // 本机普通剪贴板捕获:不应进入互传页
        store
            .insert(&item(TYPE_TEXT, Some("local clipboard"), "PC-A"))
            .unwrap();

        // 普通剪贴板同步的远端文本:不是互传消息,不应进入互传页
        let mut remote = item(TYPE_TEXT, Some("remote message"), "PC-B");
        remote.origin = ORIGIN_REMOTE;
        remote.server_id = Some(9001);
        store.insert(&remote).unwrap();

        // 本机主动互传:应进入互传页
        let mut manual = item(TYPE_TEXT, Some("manual message"), "PC-A");
        manual.origin = ORIGIN_MANUAL;
        store.insert(&manual).unwrap();

        let rows = store.query_chat(50).unwrap();
        let texts: Vec<_> = rows.iter().filter_map(|r| r.text.as_deref()).collect();
        assert!(texts.contains(&"manual message"));
        assert!(!texts.contains(&"remote message"));
        assert!(!texts.contains(&"local clipboard"));

        // 互传图片(isManual=true → source_app_name=即时互传)也必须出现在会话里
        let mut image = item(TYPE_IMAGE, Some("clipboard.png"), "PC-B");
        image.origin = ORIGIN_REMOTE;
        image.server_id = Some(9002);
        image.source_app_name = Some("即时互传".into());
        image.image_path = Some("C:\\cache\\peer.png".into());
        store.insert(&image).unwrap();
        let rows = store.query_chat(50).unwrap();
        assert!(rows.iter().any(|r| r.entry_type == TYPE_IMAGE));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn stale_text_echo_preserves_the_new_copy_and_its_upload() {
        let dir = tempfile::tempdir().unwrap();
        let store = HistoryStore::open(dir.path()).unwrap();
        let mut old = item(TYPE_TEXT, Some("old link"), "Phone");
        old.origin = ORIGIN_REMOTE;
        old.server_id = Some(42);
        old.content_hash = Some(hash::hash_text("old link", None));
        let old_id = store.insert(&old).unwrap();
        let mut fresh = item(TYPE_TEXT, Some("new text"), "PC");
        fresh.created_at_ticks = old.created_at_ticks + 10_000;
        fresh.source_app_name = Some("Antigravity".into());
        fresh.html = Some("<b>new text</b>".into());
        fresh.content_hash = Some(hash::hash_text("new text", None));
        let fresh_id = store.insert_local(&fresh).unwrap();

        let mut echo = item(TYPE_TEXT, Some("old link"), "PC");
        echo.created_at_ticks = fresh.created_at_ticks + 5_000_000;
        echo.content_hash = old.content_hash.clone();
        let replay = |incoming, ticks| store.copy_before_replay(
            fresh_id, ticks, fresh.content_hash.as_deref().unwrap(), incoming,
        ).unwrap();
        let restore = replay(&echo, fresh.created_at_ticks).unwrap();
        assert_eq!((restore.text, restore.html), (Some("new text".into()), fresh.html.clone()));
        let mut other = item(TYPE_TEXT, Some("unseen"), "PC");
        other.content_hash = Some(hash::hash_text("unseen", None));
        assert_eq!(replay(&other, fresh.created_at_ticks), None);
        assert_eq!(replay(&fresh, fresh.created_at_ticks), None);
        assert_eq!(replay(&echo, 0), None);
        assert_eq!(store.pending_uploads(10).unwrap(), vec![(fresh_id, 1)]);
        assert_eq!(store.find_by_id(old_id).unwrap().unwrap().origin, ORIGIN_REMOTE);

        // An explicit copy still goes through normal deduplication and upload.
        assert!(store.touch_by_hash(&echo).unwrap());
        assert_eq!(replay(&echo, fresh.created_at_ticks), None);
        assert_eq!(store.upload_counts().unwrap(), (2, 0));
    }

    #[test]
    fn stale_image_or_text_cannot_displace_a_new_screenshot() {
        for kind in [TYPE_IMAGE, TYPE_TEXT] {
            let dir = tempfile::tempdir().unwrap();
            let store = HistoryStore::open(dir.path()).unwrap();
            let mut old = item(kind, (kind == TYPE_TEXT).then_some("previous"), "PC");
            old.content_hash = Some(hash::hash_bytes(b"previous"));
            let old_id = store.insert(&old).unwrap();
            let mut shot = item(TYPE_IMAGE, None, "PC");
            shot.created_at_ticks = old.created_at_ticks + 10_000;
            shot.content_hash = Some(hash::hash_bytes(b"screenshot"));
            shot.image_path = Some(temp_image(dir.path(), "shot.png", b"screenshot"));
            let id = store.insert_local(&shot).unwrap();
            let lookup = |digest, incoming| store.copy_before_replay(
                id, shot.created_at_ticks, digest, incoming,
            ).unwrap();
            let digest = shot.content_hash.as_deref().unwrap();
            assert_eq!(lookup(digest, &old).unwrap().image_path, shot.image_path);
            assert_eq!(lookup("different", &old), None);
            assert_eq!(lookup(digest, &shot), None);
            let mut other = old.clone();
            other.entry_type = TYPE_FILE.into();
            assert_eq!(lookup(digest, &other), None);
            assert_eq!(store.pending_uploads(10).unwrap(), vec![(id, 1)]);
            assert_eq!(store.find_by_id(old_id).unwrap().unwrap().created_at_ticks, old.created_at_ticks);

            // A third copy invalidates the match, even with the same old payload.
            let mut next = item(TYPE_TEXT, Some("next"), "PC");
            next.created_at_ticks = shot.created_at_ticks + 10_000;
            store.insert(&next).unwrap();
            assert_eq!(lookup(digest, &old), None);
        }
    }

    #[test]
    fn queue_tracks_target_and_never_sends_unpaired_or_legacy_captures() {
        let dir = tempfile::tempdir().unwrap();
        let old = Connection::open(dir.path().join("history.db")).unwrap();
        old.execute_batch("CREATE TABLE upload_outbox (entry_id INTEGER PRIMARY KEY, revision INTEGER NOT NULL, available_at INTEGER NOT NULL);
            INSERT INTO upload_outbox VALUES(1,1,0);").unwrap();
        drop(old);
        let db = HistoryStore::open(dir.path()).unwrap();
        let a = "https://a.invalid";
        let b = "https://b.invalid";
        db.bind_server(a).unwrap();
        let mut local = item(TYPE_TEXT, Some("unpaired"), "pc");
        local.content_hash = Some(hash::hash_text("unpaired", None));
        assert_eq!(db.record_capture(&local, false).unwrap(), (false, 1));
        assert!(db.pending_uploads(10).unwrap().is_empty());
        assert_eq!(db.record_capture(&local, false).unwrap(), (true, 1));
        assert!(db.pending_uploads(10).unwrap().is_empty());
        let (_, id) = db.record_capture(&item(TYPE_TEXT, Some("A"), "pc"), true).unwrap();
        db.bind_server(b).unwrap();
        assert_eq!(db.upload_counts().unwrap(), (0, 0));
        assert!(!db.upload_pending(id, 1).unwrap());
        db.complete_upload(id, 1).unwrap();
        let (_, b_id) = db.record_capture(&item(TYPE_TEXT, Some("B"), "pc"), true).unwrap();
        assert_eq!(db.pending_uploads(10).unwrap(), [(b_id, 1)]);
        drop(db);
        let db = HistoryStore::open(dir.path()).unwrap();
        db.bind_server(a).unwrap();
        assert_eq!(db.pending_uploads(10).unwrap(), [(id, 1)]);
        assert_eq!(db.count(), 3);
    }

    #[test]
    fn switching_servers_restores_image_links_and_chat_clear_boundary() {
        let dir = tempfile::tempdir().unwrap();
        let db = HistoryStore::open(dir.path()).unwrap();
        let mut image = item(TYPE_IMAGE, None, "phone");
        image.server_id = Some(42);
        image.origin = ORIGIN_REMOTE;
        for server in ["https://a.invalid", "https://b.invalid"] {
            db.bind_server(server).unwrap();
            assert!(!db.seen_remote(42).unwrap());
            image.image_ref = Some(format!("{server}/sample"));
            assert!(db.insert(&image).unwrap() > 0);
        }
        let mut chat = item(TYPE_TEXT, Some("manual"), "peer");
        chat.origin = ORIGIN_MANUAL;
        chat.server_id = Some(43);
        db.insert(&chat).unwrap();
        db.clear_chat().unwrap();
        assert_eq!(db.chat_wave().unwrap(), 43);
        db.bind_server("https://a.invalid/").unwrap();
        assert_eq!(db.chat_wave().unwrap(), 0);
        assert!(!db.seen_remote(43).unwrap());
        assert_eq!(db.find_by_server_id(42).unwrap().unwrap().image_ref.as_deref(), Some("https://a.invalid/sample"));
        db.bind_server("https://b.invalid").unwrap();
        assert_eq!(db.find_by_server_id(42).unwrap().unwrap().image_ref, image.image_ref);
        assert!(db.is_chat_deleted(43).unwrap());
        assert_eq!(db.chat_wave().unwrap(), 43);
    }

    #[test]
    fn recopy_requeues_one_row_and_protects_it_from_stale_uploads() {
        let store = HistoryStore::open(&temp_dir("recopy")).unwrap();
        let mut copy = item(TYPE_TEXT, Some("again"), "PC");
        copy.content_hash = Some(hash::hash_text("again", None));
        let id = store.insert_local(&copy).unwrap();
        store.complete_upload(id, 1).unwrap();
        let mut remote = copy.clone();
        remote.origin = ORIGIN_REMOTE;
        remote.server_id = Some(42);
        remote.created_at_ticks += 1;
        assert!(store.touch_by_hash(&remote).unwrap());
        assert!(store.touch_by_hash(&copy).unwrap()); // stale
        assert_eq!(store.upload_counts().unwrap(), (0, 0));

        copy.created_at_ticks += 2;
        assert!(store.touch_by_hash(&copy).unwrap());
        assert_eq!(store.pending_uploads(10).unwrap(), vec![(id, 1)]);
        store.defer_upload(id, 1).unwrap();
        copy.created_at_ticks += 1;
        assert!(store.touch_by_hash(&copy).unwrap());
        store.complete_upload(id, 1).unwrap();
        store.defer_upload(id, 1).unwrap();
        assert_eq!(store.pending_uploads(10).unwrap(), vec![(id, 2)]);
        assert_eq!(store.query(None, None, false, false, 10, 0).unwrap().len(), 1);
    }

    #[test]
    fn recopy_only_queues_eligible_images_and_never_files() {
        let store = HistoryStore::open(&temp_dir("recopy-image")).unwrap();
        for kind in [TYPE_FILE, TYPE_IMAGE] {
            let mut copy = item(kind, None, "PC");
            copy.content_hash = Some(kind.into());
            copy.oversized = kind == TYPE_IMAGE;
            let id = store.insert_local(&copy).unwrap();
            copy.created_at_ticks += 1;
            assert!(store.touch_by_hash(&copy).unwrap());
            assert_eq!(store.upload_counts().unwrap(), (0, 0));
            if kind == TYPE_IMAGE {
                copy.image_path = Some("restored.png".into());
                copy.oversized = false;
                copy.created_at_ticks += 1;
                assert!(store.touch_by_hash(&copy).unwrap());
                assert_eq!(store.pending_uploads(10).unwrap(), vec![(id, 1)]);
                let row = store.find_by_id(id).unwrap().unwrap();
                assert!(!row.oversized);
                assert_eq!(row.image_path, copy.image_path);
            }
        }
    }

    #[test]
    fn touch_by_hash_dedupes() {
        let dir = temp_dir("touch");
        let store = HistoryStore::open(&dir).unwrap();
        let mut a = item(TYPE_TEXT, Some("same text"), "PC-A");
        a.content_hash = Some(hash::hash_text("same text", None));
        let id = store.insert(&a).unwrap();

        let ticks_before = a.created_at_ticks;
        std::thread::sleep(std::time::Duration::from_millis(20));

        let mut incoming = a.clone();
        incoming.server_id = Some(7);
        incoming.device_id = "PC-B".into();
        incoming.device_name = Some("手机".into());
        incoming.origin = ORIGIN_REMOTE;
        incoming.created_at_ticks = now_ticks();
        let touched = store.touch_by_hash(&incoming).unwrap();
        assert!(touched);

        let rows = store.query(None, None, false, false, 500, 0).unwrap();
        assert_eq!(rows.len(), 1, "重复内容不新增条目");
        assert_eq!(rows[0].device_name.as_deref(), Some("手机"));
        assert!(rows[0].created_at_ticks > ticks_before, "置顶更新时间");

        // server_id 已同步
        let found = store.find_by_hash(&hash::hash_text("same text", None)).unwrap().unwrap();
        assert_eq!(found.id, id);
        assert_eq!(found.server_id, Some(7));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn touch_by_hash_merges_plain_and_rich_text_and_keeps_html() {
        let dir = temp_dir("touch-rich-text");
        let store = HistoryStore::open(&dir).unwrap();
        let text = "same visible text";
        let plain_hash = hash::hash_text(text, None);

        let mut original = item(TYPE_TEXT, Some(text), "本机");
        original.source_app_name = Some("本机".into());
        let id = store.insert(&original).unwrap();
        assert_eq!(
            store.find_by_id(id).unwrap().unwrap().content_hash.as_deref(),
            Some(plain_hash.as_str())
        );

        let html = "<b>same visible text</b>";
        let mut rich = item(TYPE_TEXT, Some(text), "PC-B");
        rich.html = Some(html.into());
        rich.content_hash = Some(hash::hash_text(text, rich.html.as_deref()));
        rich.source_app_name = Some("ChatGPT".into());
        rich.created_at_ticks = original.created_at_ticks + 10;
        assert!(store.touch_by_hash(&rich).unwrap());

        let rows = store.query(None, None, false, false, 50, 0).unwrap();
        assert_eq!(rows.len(), 1, "相同可见文本应合并为一条");
        assert_eq!(rows[0].id, id);
        assert_eq!(rows[0].html.as_deref(), Some(html));
        assert_eq!(rows[0].content_hash.as_deref(), Some(plain_hash.as_str()));
        assert_eq!(rows[0].source_app_name.as_deref(), Some("ChatGPT"));
        assert_eq!(rows[0].created_at_ticks, rich.created_at_ticks);

        let mut plain = item(TYPE_TEXT, Some(text), "本机");
        plain.content_hash = Some(plain_hash.clone());
        plain.source_app_name = Some("本机".into());
        plain.created_at_ticks = rich.created_at_ticks + 10;
        assert!(store.touch_by_hash(&plain).unwrap());

        let rows = store.query(None, None, false, false, 50, 0).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].id, id);
        assert_eq!(rows[0].html.as_deref(), Some(html), "纯文本回写应保留已有 HTML");
        assert_eq!(rows[0].source_app_name.as_deref(), Some("本机"));
        assert_eq!(rows[0].created_at_ticks, plain.created_at_ticks);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn touch_by_hash_matches_legacy_html_hash_by_text_and_upgrades_it() {
        let dir = temp_dir("touch-legacy-html");
        let store = HistoryStore::open(&dir).unwrap();
        let text = "legacy rich text";
        let html = "<em>legacy rich text</em>";
        let mut legacy_payload = String::from(text);
        legacy_payload.push('\u{0001}');
        legacy_payload.push_str(html);
        let legacy_hash = hash::hash_bytes(legacy_payload.as_bytes());
        let plain_hash = hash::hash_text(text, None);

        let mut old = item(TYPE_TEXT, Some(text), "旧设备");
        old.html = Some(html.into());
        old.content_hash = Some(legacy_hash.clone());
        old.source_app_name = Some("旧来源".into());
        old.device_id = "old-device".into();
        let id = store.insert(&old).unwrap();

        let mut stale = item(TYPE_TEXT, Some(text), "迟到设备");
        stale.content_hash = Some(plain_hash.clone());
        stale.source_app_name = Some("迟到来源".into());
        stale.created_at_ticks = old.created_at_ticks - 100;
        assert!(store.touch_by_hash(&stale).unwrap());
        let unchanged = store.find_by_id(id).unwrap().unwrap();
        assert_eq!(unchanged.content_hash.as_deref(), Some(legacy_hash.as_str()));
        assert_eq!(unchanged.source_app_name.as_deref(), Some("旧来源"));
        assert_eq!(unchanged.created_at_ticks, old.created_at_ticks);

        let mut incoming = item(TYPE_TEXT, Some(text), "新设备");
        incoming.content_hash = Some(plain_hash.clone());
        incoming.source_app_name = Some("ChatGPT".into());
        incoming.source_app_path = Some("C:\\chatgpt.exe".into());
        incoming.device_id = "new-device".into();
        incoming.created_at_ticks = old.created_at_ticks + 100;
        assert!(store.touch_by_hash(&incoming).unwrap());

        let rows = store.query(None, None, false, false, 50, 0).unwrap();
        assert_eq!(rows.len(), 1);
        let row = &rows[0];
        assert_eq!(row.id, id);
        assert_eq!(row.content_hash.as_deref(), Some(plain_hash.as_str()));
        assert_eq!(row.html.as_deref(), Some(html), "旧富文本条目匹配后应保留 HTML");
        assert_eq!(row.source_app_name.as_deref(), Some("ChatGPT"));
        assert_eq!(row.source_app_path.as_deref(), Some("C:\\chatgpt.exe"));
        assert_eq!(row.device_id, "new-device");
        assert_eq!(row.created_at_ticks, incoming.created_at_ticks);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn touch_by_hash_text_fallback_skips_manual_and_transfer_entries() {
        let dir = temp_dir("touch-legacy-exclusions");
        let store = HistoryStore::open(&dir).unwrap();
        let text = "chat only";
        let html = "<i>chat only</i>";
        let mut legacy_payload = String::from(text);
        legacy_payload.push('\u{0001}');
        legacy_payload.push_str(html);
        let legacy_hash = hash::hash_bytes(legacy_payload.as_bytes());

        let mut manual = item(TYPE_TEXT, Some(text), "手机");
        manual.origin = ORIGIN_MANUAL;
        manual.html = Some(html.into());
        manual.content_hash = Some(legacy_hash.clone());
        manual.source_app_name = Some("手动推送".into());
        let manual_id = store.insert(&manual).unwrap();

        let mut transfer = item(TYPE_TEXT, Some(text), "手机");
        transfer.html = Some(html.into());
        transfer.content_hash = Some(legacy_hash.clone());
        transfer.source_app_name = Some("即时互传".into());
        transfer.created_at_ticks = manual.created_at_ticks + 10;
        let transfer_id = store.insert(&transfer).unwrap();

        let mut incoming = item(TYPE_TEXT, Some(text), "本机");
        incoming.content_hash = Some(hash::hash_text(text, None));
        incoming.created_at_ticks = transfer.created_at_ticks + 10;
        assert!(!store.touch_by_hash(&incoming).unwrap());

        let manual_row = store.find_by_id(manual_id).unwrap().unwrap();
        assert_eq!(manual_row.source_app_name.as_deref(), Some("手动推送"));
        assert_eq!(manual_row.created_at_ticks, manual.created_at_ticks);
        assert_eq!(manual_row.content_hash.as_deref(), Some(legacy_hash.as_str()));
        let transfer_row = store.find_by_id(transfer_id).unwrap().unwrap();
        assert_eq!(transfer_row.source_app_name.as_deref(), Some("即时互传"));
        assert_eq!(transfer_row.created_at_ticks, transfer.created_at_ticks);
        assert_eq!(transfer_row.content_hash.as_deref(), Some(legacy_hash.as_str()));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn touch_by_hash_preserves_remote_sender() {
        let dir = temp_dir("touch-remote");
        let store = HistoryStore::open(&dir).unwrap();

        // 远端互传图片:发送方是手机
        let mut remote = item(TYPE_IMAGE, Some("clipboard.png"), "手机");
        remote.device_id = "phone-id".into();
        remote.origin = ORIGIN_REMOTE;
        remote.source_app_name = Some("即时互传".into());
        remote.image_path = Some("C:\\cache\\peer.png".into());
        remote.content_hash = Some("h-remote".into());
        remote.server_id = Some(12355);
        store.insert(&remote).unwrap();

        // 外部复制同内容时新建普通剪贴板记录,不能改写互传消息。
        let mut copied = remote.clone();
        copied.server_id = None;
        copied.device_id = "self-id".into();
        copied.device_name = Some("GIGA-XXCCBB".into());
        copied.origin = ORIGIN_LOCAL;
        copied.source_app_name = Some("ChatGPT".into());
        copied.created_at_ticks = remote.created_at_ticks + 100;
        assert!(!store.touch_by_hash(&copied).unwrap());

        let rows = store.query(None, None, false, false, 500, 0).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].device_id, "phone-id", "发送设备不能被本机覆盖");
        assert_eq!(rows[0].device_name.as_deref(), Some("手机"));
        assert_eq!(rows[0].source_app_name.as_deref(), Some("即时互传"));
        assert_eq!(rows[0].created_at_ticks, remote.created_at_ticks, "复制互传消息不改写发送时间");
        let copied_id = store.insert(&copied).unwrap();
        let rows = store.query(None, None, false, false, 500, 0).unwrap();
        assert_eq!(rows[0].id, copied_id, "外部复制的记录应在顶部");
        assert_eq!(rows[0].source_app_name.as_deref(), Some("ChatGPT"));
        let messages = store.query_chat(50).unwrap();
        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0].device_id, "phone-id");
        store.repair_image_cache("h-remote", "C:\\cache\\restored.png", true).unwrap();
        let repaired = store.find_by_server_id(12355).unwrap().unwrap();
        assert_eq!(repaired.image_path.as_deref(), Some("C:\\cache\\restored.png"));
        assert!(repaired.oversized);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn external_copy_updates_source_and_moves_the_existing_entry_to_top() {
        let dir = temp_dir("external-copy-source");
        let store = HistoryStore::open(&dir).unwrap();
        let mut original = item(TYPE_TEXT, Some("repeat"), "Desktop");
        original.content_hash = Some(hash::hash_text("repeat", None));
        original.source_app_name = Some("记事本".into());
        original.source_app_path = Some("C:\\notepad.exe".into());
        original.source_app_icon = Some("old-icon.png".into());
        original.starred = true;
        original.remark = Some("keep this note".into());
        let id = store.insert(&original).unwrap();
        let mut other = item(TYPE_TEXT, Some("newer"), "Desktop");
        other.created_at_ticks = original.created_at_ticks + 10;
        store.insert(&other).unwrap();
        let mut copied = original.clone();
        copied.created_at_ticks += 20;
        copied.source_app_name = Some("浏览器".into());
        copied.source_app_path = Some("C:\\browser.exe".into());
        copied.source_app_icon = None;
        copied.starred = false;
        copied.remark = None;
        assert!(store.touch_by_hash(&copied).unwrap());
        let rows = store.query(None, None, false, false, 50, 0).unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].id, id);
        assert_eq!(rows[0].source_app_name.as_deref(), Some("浏览器"));
        assert_eq!(rows[0].source_app_path.as_deref(), Some("C:\\browser.exe"));
        assert_eq!(rows[0].source_app_icon, None);
        assert!(rows[0].starred);
        assert_eq!(rows[0].remark.as_deref(), Some("keep this note"));
        assert!(store.query(Some("jishiben"), None, false, false, 50, 0).unwrap().is_empty());
        assert_eq!(store.query(Some("liulanqi"), None, false, false, 50, 0).unwrap().len(), 1);
        assert_eq!(store.set_source_icon_for_path("C:\\notepad.exe", "late-old.png").unwrap(), 0);
        assert_eq!(store.set_source_icon_for_path("C:\\browser.exe", "new.png").unwrap(), 1);
        assert_eq!(store.find_by_id(id).unwrap().unwrap().source_app_icon.as_deref(), Some("new.png"));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn source_icon_upgrade_updates_old_and_missing_icons_without_reordering() {
        let dir = temp_dir("source-icon-upgrade");
        let store = HistoryStore::open(&dir).unwrap();
        let path = "C:\\browser.exe";
        let mut old = item(TYPE_TEXT, Some("older"), "Desktop");
        old.source_app_path = Some(path.into());
        old.source_app_icon = Some("legacy.png".into());
        let first = store.insert(&old).unwrap();
        let mut recent = item(TYPE_TEXT, Some("recent"), "Desktop");
        recent.source_app_path = Some(path.into());
        recent.created_at_ticks = old.created_at_ticks + 100;
        let last = store.insert(&recent).unwrap();

        assert_eq!(store.source_icons_by_path().unwrap(), vec![(path.into(), None)]);
        assert_eq!(store.set_source_icon_for_path(path, "v2.png").unwrap(), 2);
        assert_eq!(store.set_source_icon_for_path(path, "v2.png").unwrap(), 0);
        assert_eq!(store.source_icons_by_path().unwrap(), vec![(path.into(), Some("v2.png".into()))]);
        let rows = store.query(None, None, false, false, 50, 0).unwrap();
        assert_eq!((rows[0].id, rows[1].id), (last, first));
        assert_eq!(rows[1].created_at_ticks, old.created_at_ticks);
        drop(store);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn repeated_content_tracks_the_latest_local_or_remote_source() {
        let dir = temp_dir("latest-source");
        let store = HistoryStore::open(&dir).unwrap();
        let mut local = item(TYPE_TEXT, Some("repeat"), "Desktop");
        local.content_hash = Some(hash::hash_text("repeat", None));
        local.source_app_name = Some("Browser".into());
        local.source_app_path = Some("C:\\browser.exe".into());
        let id = store.insert(&local).unwrap();
        let mut remote = local.clone();
        remote.origin = ORIGIN_REMOTE;
        remote.device_id = "phone-id".into();
        remote.device_name = Some("Phone".into());
        remote.server_id = Some(100);
        remote.created_at_ticks += 10;
        remote.source_app_name = None;
        remote.source_app_path = None;
        assert!(store.touch_by_hash(&remote).unwrap());
        let row = store.find_by_id(id).unwrap().unwrap();
        assert_eq!(row.origin, ORIGIN_REMOTE);
        assert_eq!(row.device_id, "phone-id");
        assert_eq!(row.source_app_name, None);
        assert_eq!(row.source_app_path, None);
        local.created_at_ticks += 20;
        assert!(store.touch_by_hash(&local).unwrap());
        let row = store.find_by_id(id).unwrap().unwrap();
        assert_eq!(row.origin, ORIGIN_LOCAL);
        assert_eq!(row.device_name.as_deref(), Some("Desktop"));
        assert_eq!(row.source_app_name.as_deref(), Some("Browser"));
        assert!(store.touch_by_hash(&remote).unwrap());
        assert_eq!(store.find_by_id(id).unwrap().unwrap(), row, "旧历史不能覆盖最新复制");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn set_device_by_server_id_repairs_manual_sender() {
        let dir = temp_dir("repair-sender");
        let store = HistoryStore::open(&dir).unwrap();
        let mut remote = item(TYPE_IMAGE, Some("clipboard.png"), "GIGA-XXCCBB");
        remote.device_id = "self-id".into();
        remote.origin = ORIGIN_REMOTE;
        remote.source_app_name = Some("即时互传".into());
        remote.server_id = Some(12507);
        store.insert(&remote).unwrap();

        store
            .set_device_by_server_id(12507, "phone-id", Some("小米 14"))
            .unwrap();
        let fixed = store.find_by_server_id(12507).unwrap().unwrap();
        assert_eq!(fixed.device_id, "phone-id");
        assert_eq!(fixed.device_name.as_deref(), Some("小米 14"));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn clear_chat_keeps_normal_clipboard() {
        let dir = temp_dir("clear-chat");
        let store = HistoryStore::open(&dir).unwrap();

        // 普通剪贴板记录:清空互传不受影响
        store
            .insert(&item(TYPE_TEXT, Some("local clipboard"), "PC-A"))
            .unwrap();

        // 互传文本
        let mut manual = item(TYPE_TEXT, Some("manual message"), "PC-A");
        manual.origin = ORIGIN_MANUAL;
        store.insert(&manual).unwrap();

        // 互传图片
        let mut image = item(TYPE_IMAGE, Some("clipboard.png"), "手机");
        image.origin = ORIGIN_REMOTE;
        image.source_app_name = Some("即时互传".into());
        image.server_id = Some(12355);
        store.insert(&image).unwrap();

        let removed = store.clear_chat().unwrap();
        assert_eq!(removed, 2);
        assert!(store.is_chat_deleted(12355).unwrap());
        let rows = store.query(None, None, false, false, 500, 0).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].text.as_deref(), Some("local clipboard"));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn deleted_chat_server_ids_survive_reopen_without_hiding_clipboard_entries() {
        let dir = temp_dir("deleted-chat");
        {
            let store = HistoryStore::open(&dir).unwrap();
            let mut manual = item(TYPE_TEXT, Some("chat"), "phone");
            manual.origin = ORIGIN_REMOTE;
            manual.source_app_name = Some("即时互传".into());
            manual.server_id = Some(42);
            let id = store.insert(&manual).unwrap();
            store.delete(id).unwrap();
            assert!(store.find_by_server_id(42).unwrap().is_none());
            let mut clipboard = item(TYPE_TEXT, Some("clipboard"), "phone");
            clipboard.origin = ORIGIN_REMOTE;
            clipboard.server_id = Some(43);
            let id = store.insert(&clipboard).unwrap();
            store.delete(id).unwrap();
        }
        let store = HistoryStore::open(&dir).unwrap();
        assert!(store.is_chat_deleted(42).unwrap());
        assert!(!store.is_chat_deleted(43).unwrap());
    }

    #[test]
    fn indexed_search_migrates_and_tracks_edits_deletes_and_undo() {
        let dir = temp_dir("fts");
        let db = HistoryStore::open(&dir).unwrap();
        let mut row = item(TYPE_TEXT, Some("测试剪贴板 xyz%_\"end"), "PC");
        row.remark = Some("项目记录".into());
        let id = db.insert(&row).unwrap();
        db.with_inner(|inner| inner.conn.execute_batch(
            "DROP TRIGGER history_fts_insert; DROP TRIGGER history_fts_update;
             DROP TRIGGER history_fts_delete; DROP TABLE history_fts;"
        )).unwrap();
        drop(db);
        let db = HistoryStore::open(&dir).unwrap();
        let count = |q: &str| db.query(Some(q), Some(TYPE_TEXT), false, false, 20, 0).unwrap().len();
        for q in ["剪贴板", "项目记", "贴板", "贴", "XYZ%_\"", "jiantieban"] {
            assert_eq!(count(q), 1, "{q}");
        }
        assert_eq!(count("xyzabc"), 0);
        db.update_text(id, "更新后的文本").unwrap();
        assert_eq!(count("剪贴板"), 0);
        assert_eq!(count("更新后"), 1);
        let token = db.delete_batch(&[id]).unwrap();
        assert_eq!(count("更新后"), 0);
        db.undo_delete(&token).unwrap();
        assert_eq!(count("更新后"), 1);
        db.clear(false).unwrap();
        assert_eq!(count("更新后"), 0);
    }

    #[test]
    fn upload_counts_track_retry_completion_and_removal() {
        let db = HistoryStore::open(&temp_dir("queue-counts")).unwrap();
        let a = db.insert_local(&item(TYPE_TEXT, Some("A"), "PC")).unwrap();
        let b = db.insert_local(&item(TYPE_TEXT, Some("B"), "PC")).unwrap();
        assert_eq!(db.upload_counts().unwrap(), (2, 0));
        db.defer_upload(a, 1).unwrap();
        assert_eq!(db.upload_counts().unwrap(), (2, 1));
        db.complete_upload(a, 1).unwrap();
        db.delete(b).unwrap();
        assert_eq!(db.upload_counts().unwrap(), (0, 0));
    }

    #[test]
    fn search_literal_and_pinyin() {
        let dir = temp_dir("search");
        let store = HistoryStore::open(&dir).unwrap();
        let mut a = item(TYPE_TEXT, Some("我的文件 v2"), "PC-A");
        a.remark = Some("项目笔记".into());
        store.insert(&a).unwrap();
        let mut b = item(TYPE_TEXT, Some("git push origin"), "PC-B");
        b.device_name = Some("重庆的笔记本".into());
        store.insert(&b).unwrap();

        // 字面
        assert_eq!(store.query(Some("v2"), None, false, false, 500, 0).unwrap().len(), 1);
        assert_eq!(store.query(Some("项目"), None, false, false, 500, 0).unwrap().len(), 1);
        // 拼音全拼
        assert_eq!(store.query(Some("wenjian"), None, false, false, 500, 0).unwrap().len(), 1);
        // 拼音首字母
        assert_eq!(store.query(Some("wdwj"), None, false, false, 500, 0).unwrap().len(), 1);
        // 备选读音:重庆的 chongqing 也能命中
        assert_eq!(store.query(Some("chongqing"), None, false, false, 500, 0).unwrap().len(), 1);
        // LIKE 通配符按字面处理
        assert_eq!(store.query(Some("_"), None, false, false, 500, 0).unwrap().len(), 0);
        assert_eq!(store.query(Some("%"), None, false, false, 500, 0).unwrap().len(), 0);
        // 非命中
        assert_eq!(store.query(Some("不存在的检索"), None, false, false, 500, 0).unwrap().len(), 0);

        // 类型过滤与收藏过滤
        store.insert(&item(TYPE_IMAGE, None, "PC-A")).unwrap();
        assert_eq!(store.query(Some(""), Some(TYPE_IMAGE), false, false, 500, 0).unwrap().len(), 1);
        store.toggle_star(1, true).unwrap();
        assert_eq!(store.query(None, None, true, false, 500, 0).unwrap().len(), 1);
        assert_eq!(store.count_starred(), 1);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn update_text_refreshes_pinyin_blob() {
        let dir = temp_dir("update-text");
        let store = HistoryStore::open(&dir).unwrap();
        store.insert(&item(TYPE_TEXT, Some("hello"), "PC-A")).unwrap();
        assert_eq!(store.query(Some("wendang"), None, false, false, 500, 0).unwrap().len(), 0);
        store.update_text(1, "我的文档").unwrap();
        // "我的文档" 更新后按拼音可搜到
        assert_eq!(store.query(Some("wendang"), None, false, false, 500, 0).unwrap().len(), 1);
        store.update_remark(1, Some(" 重要资料 ")).unwrap();
        let starred = store.query(Some("zhongyao"), None, true, false, 500, 0).unwrap();
        assert_eq!(starred.len(), 1);
        assert_eq!(starred[0].remark.as_deref(), Some("重要资料"));
        assert_eq!(starred[0].text.as_deref(), Some("我的文档"));
        store.update_remark(1, Some("   ")).unwrap();
        let updated = store.find_by_id(1).unwrap().unwrap();
        assert_eq!(updated.remark, None);
        assert!(updated.starred);
        assert!(store.query(Some("zhongyao"), None, false, false, 500, 0).unwrap().is_empty());
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn prune_keeps_starred() {
        let dir = temp_dir("prune");
        let store = HistoryStore::open(&dir).unwrap();
        store.set_max_entries(3);
        // 显式递增时间戳:真实场景插入间隔大于 1ms,但同毫秒批量插入会让
        // created_at 并列,淘汰顺序在并列时不确定
        for i in 0..5 {
            let mut it = item(TYPE_TEXT, Some(&format!("entry-{i}")), "PC");
            it.created_at_ticks = now_ticks() + i * 10_000; // 每条错开 1ms
            store.insert(&it).unwrap();
        }
        assert_eq!(store.count(), 3, "超限淘汰最旧");

        // 收藏项不参与淘汰
        store.toggle_star(4, true).unwrap();
        store.set_max_entries(1);
        assert_eq!(store.count(), 2, "收藏项保留");

        store.clear(true).unwrap();
        assert_eq!(store.count(), 1);
        store.clear(false).unwrap();
        assert_eq!(store.count(), 0);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn reopens_existing_database() {
        let dir = temp_dir("reopen");
        {
            let store = HistoryStore::open(&dir).unwrap();
            store.insert(&item(TYPE_TEXT, Some("persist me"), "PC")).unwrap();
            store.checkpoint();
        }
        let store = HistoryStore::open(&dir).unwrap();
        assert_eq!(store.count(), 1);
        assert_eq!(store.query(Some("persist"), None, false, false, 500, 0).unwrap().len(), 1);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn file_entries_never_touch_image_path() {
        let dir = temp_dir("file-entry");
        let store = HistoryStore::open(&dir).unwrap();
        let files = vec![file_meta::ClipboardFileInfo {
            path: r"C:\Users\test\report.pdf".into(),
            name: "report.pdf".into(),
            is_directory: false,
            size_bytes: 1024,
        }];
        let mut f = item(TYPE_FILE, None, "PC");
        f.file_paths_json = Some(file_meta::serialize(&files));
        store.insert(&f).unwrap();
        let rows = store.query(None, Some(TYPE_FILE), false, false, 500, 0).unwrap();
        assert_eq!(rows.len(), 1);
        assert!(rows[0].image_path.is_none(), "文件条目 image_path 必须为 NULL");
        assert_eq!(rows[0].files().len(), 1);
        // 按文件名可搜到
        assert_eq!(store.query(Some("report"), None, false, false, 500, 0).unwrap().len(), 1);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn url_only_filter() {
        let dir = temp_dir("url");
        let store = HistoryStore::open(&dir).unwrap();
        let entries = [
            "https://github.com",
            " HTTP://example.com/x ",
            "example.com",
            "192.0.2.1:8080",
            "2001:db8::1",
            "plain text",
            "https://",
        ];
        for (index, text) in entries.into_iter().enumerate() {
            let mut row = item(TYPE_TEXT, Some(text), "PC");
            row.created_at_ticks += index as i64 * 10_000;
            store.insert(&row).unwrap();
        }
        let rows = store.query(None, None, false, true, 10, 0).unwrap();
        assert_eq!(
            rows.iter().map(|row| row.text.as_deref().unwrap()).collect::<Vec<_>>(),
            entries[..5].iter().rev().copied().collect::<Vec<_>>()
        );
        let rows = store.query(Some("example.com"), None, false, true, 1, 1).unwrap();
        assert_eq!(rows[0].text.as_deref(), Some(" HTTP://example.com/x "));
        store.update_text(rows[0].id, "plain text").unwrap();
        assert_eq!(store.query(Some("example.com"), None, false, true, 10, 0).unwrap().len(), 1);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn tag_editor_lists_distinct_tags() {
        let dir = temp_dir("known-tags");
        let store = HistoryStore::open(&dir).unwrap();
        let old_id = store.insert(&item(TYPE_TEXT, Some("a"), "PC")).unwrap();
        let newer = store.insert(&item(TYPE_TEXT, Some("b"), "PC")).unwrap();
        store.set_tags(old_id, &["work".into(), "chat".into()]).unwrap();
        store.set_tags(newer, &["work".into()]).unwrap();
        assert_eq!(store.known_tags().unwrap(), vec!["chat", "work"]);
        store.set_tags(old_id, &[]).unwrap();
        assert!(store.entry_tags(old_id).unwrap().is_empty());
        store.set_tags(999_999, &["orphan".into()]).unwrap();
        assert!(store.entry_tags(999_999).unwrap().is_empty());
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn batch_delete_undo_restores_metadata_tags_outbox_tombstones_and_images() {
        let dir = temp_dir("batch-undo");
        let store = HistoryStore::open(&dir).unwrap();
        let now = now_ticks();
        let shared_path = temp_image(&dir, "shared.png", b"shared-image");
        let unique_path = temp_image(&dir, "unique.png", b"unique-image");

        let mut first = item(TYPE_IMAGE, Some("shared"), "Phone");
        first.image_path = Some(shared_path.clone());
        first.origin = ORIGIN_LOCAL;
        first.source_app_name = Some("即时互传".into());
        first.server_id = Some(101);
        first.created_at_ticks = now - 300;
        let first_id = store.insert_local(&first).unwrap();

        let mut second = item(TYPE_IMAGE, Some("shared"), "Phone");
        second.image_path = Some(shared_path.clone());
        second.created_at_ticks = now - 200;
        let second_id = store.insert(&second).unwrap();

        let mut third = item(TYPE_IMAGE, Some("unique"), "PC");
        third.image_path = Some(unique_path.clone());
        third.created_at_ticks = now - 100;
        let third_id = store.insert_local(&third).unwrap();
        store
            .set_tags(first_id, &["alpha".into(), "beta".into()])
            .unwrap();
        store.set_tags(third_id, &["unique".into()]).unwrap();
        assert!(Path::new(&unique_path).is_file());
        assert_eq!(store.pending_uploads(100).unwrap().iter().filter(|(id, _)| *id == first_id).count(), 1);

        let empty = store.delete_batch(&[]).unwrap();
        assert!(empty.is_empty());

        let token = store.delete_batch(&[first_id, third_id, first_id]).unwrap();
        assert!(!token.is_empty());
        assert!(store.find_by_id(first_id).unwrap().is_none());
        assert!(store.find_by_id(third_id).unwrap().is_none());
        assert!(store.find_by_id(second_id).unwrap().is_some());
        assert!(Path::new(&shared_path).is_file(), "仍有条目引用共享图片");
        assert!(Path::new(&unique_path).is_file(), "撤销期限内保留缓存");
        assert!(store.entry_tags(first_id).unwrap().is_empty());
        assert!(store.is_chat_deleted(101).unwrap());
        {
            let guard = store.inner.lock().unwrap();
            let outbox_count: i64 = guard
                .conn
                .query_row(
                    "SELECT COUNT(*) FROM upload_outbox WHERE entry_id = ?1",
                    params![first_id],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(outbox_count, 0);
        }

        store.undo_delete(&token).unwrap();
        assert!(store.find_by_id(first_id).unwrap().is_some());
        assert!(store.find_by_id(third_id).unwrap().is_some());
        assert_eq!(store.entry_tags(first_id).unwrap(), vec!["alpha", "beta"]);
        assert_eq!(store.entry_tags(third_id).unwrap(), vec!["unique"]);
        assert!(!store.is_chat_deleted(101).unwrap());
        assert!(Path::new(&unique_path).is_file(), "撤销后恢复独占图片");
        {
            let guard = store.inner.lock().unwrap();
            let outbox: (i64, i64) = guard
                .conn
                .query_row(
                    "SELECT revision, available_at FROM upload_outbox WHERE entry_id = ?1",
                    params![first_id],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .unwrap();
            assert_eq!(outbox, (1, 0));
        }
        assert!(matches!(
            store.undo_delete(&token),
            Err(HistoryUndoError::InvalidToken)
        ));

        let shared_token = store.delete_batch(&[first_id, second_id]).unwrap();
        assert!(Path::new(&shared_path).is_file());
        store.undo_delete(&shared_token).unwrap();
        assert!(Path::new(&shared_path).is_file());
        assert!(store.find_by_id(first_id).unwrap().is_some());
        assert!(store.find_by_id(second_id).unwrap().is_some());
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn image_cleanup_respects_undo_batches_database_commits_and_cache_boundaries() {
        let dir = temp_dir("cache-boundaries");
        let store = HistoryStore::open(&dir).unwrap();
        let shared = temp_image(&dir, "shared.png", b"shared");
        let unrelated = temp_image(&dir, "personal.png", b"unrelated");
        let outside = dir.join("original.png");
        std::fs::write(&outside, b"original").unwrap();
        let insert_image = |path: &str| {
            let mut entry = item(TYPE_IMAGE, None, "PC");
            entry.image_path = Some(path.to_owned());
            store.insert(&entry).unwrap()
        };
        let first = insert_image(&shared);
        let second = insert_image(&shared);
        let first_token = store.delete_batch(&[first]).unwrap();
        let second_token = store.delete_batch(&[second]).unwrap();
        {
            let mut guard = store.inner.lock().unwrap();
            guard.undo_batches.get_mut(&first_token).unwrap().expires_at_millis = 0;
            purge_expired_undo(&mut guard);
        }
        assert!(Path::new(&shared).is_file());
        store.undo_delete(&second_token).unwrap();
        let original_id = insert_image(outside.to_str().unwrap());
        store.delete(original_id).unwrap();
        assert!(outside.is_file());
        {
            let guard = store.inner.lock().unwrap();
            guard.conn.execute_batch("CREATE TEMP TRIGGER prevent_delete BEFORE DELETE ON entries BEGIN SELECT RAISE(ABORT, 'fixture'); END;").unwrap();
        }
        assert!(store.delete(second).is_err());
        assert!(Path::new(&shared).is_file());
        store.inner.lock().unwrap().conn.execute_batch("DROP TRIGGER prevent_delete").unwrap();
        let token = store.delete_batch(&[second]).unwrap();
        store.inner.lock().unwrap().undo_batches.get_mut(&token).unwrap().expires_at_millis = 0;
        assert!(matches!(store.undo_delete(&token), Err(HistoryUndoError::Expired)));
        assert!(!Path::new(&shared).exists());
        assert!(Path::new(&unrelated).is_file());
        assert!(outside.is_file());
        drop(store);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn undo_rejects_expired_modified_and_cross_directory_tokens() {
        let dir_a = temp_dir("undo-a");
        let dir_b = temp_dir("undo-b");
        let store = HistoryStore::open(&dir_a).unwrap();

        let expired_id = store
            .insert(&item(TYPE_TEXT, Some("expired token"), "PC"))
            .unwrap();
        let expired_token = store.delete_batch(&[expired_id]).unwrap();
        {
            let mut guard = store.inner.lock().unwrap();
            guard
                .undo_batches
                .get_mut(&expired_token)
                .unwrap()
                .expires_at_millis = now_millis() - 1;
        }
        assert!(matches!(
            store.undo_delete(&expired_token),
            Err(HistoryUndoError::Expired)
        ));

        let mut synced = item(TYPE_TEXT, Some("synced row"), "手机");
        synced.server_id = Some(202);
        let synced_id = store.insert(&synced).unwrap();
        let synced_token = store.delete_batch(&[synced_id]).unwrap();
        let mut replacement = item(TYPE_TEXT, Some("remote replacement"), "手机");
        replacement.server_id = Some(202);
        store.insert(&replacement).unwrap();
        assert!(matches!(
            store.undo_delete(&synced_token),
            Err(HistoryUndoError::Conflict(_))
        ));

        let image_path = temp_image(&dir_a, "conflict.png", b"old-bytes");
        let mut image = item(TYPE_IMAGE, Some("conflict"), "PC");
        image.image_path = Some(image_path.clone());
        let image_id = store.insert(&image).unwrap();
        let image_token = store.delete_batch(&[image_id]).unwrap();
        std::fs::write(&image_path, b"new-bytes").unwrap();
        assert!(matches!(
            store.undo_delete(&image_token),
            Err(HistoryUndoError::Conflict(_))
        ));
        assert_eq!(std::fs::read(&image_path).unwrap(), b"new-bytes");

        let cross_id = store
            .insert(&item(TYPE_TEXT, Some("cross directory"), "PC"))
            .unwrap();
        let cross_token = store.delete_batch(&[cross_id]).unwrap();
        store.reopen(&dir_b).unwrap();
        assert_eq!(store.count(), 0);
        assert!(matches!(
            store.undo_delete(&cross_token),
            Err(HistoryUndoError::InvalidToken)
        ));
        assert_eq!(store.count(), 0);
        std::fs::remove_dir_all(&dir_a).ok();
        std::fs::remove_dir_all(&dir_b).ok();
    }
}
