//! 持久化存储：用户与积分（SQLite）、战绩（JSONL）。
//!
//! - `data/party.db`：`users` 表。昵称全局唯一（大小写不敏感），每个用户有一个登录 token
//!   与一份**所有游戏共用**的累计积分。
//! - `data/matches.jsonl`：每局结束追加一行 `MatchRecord`（时间、游戏、房间、玩家、胜者、积分）。
//!
//! 数据目录默认 `data/`（可用 `DATA_DIR` 覆盖）。SQLite 用同步 `Mutex<Connection>` 串行化：
//! 每次只做一条短 SQL，在 async 里直接调用（不跨 await 持锁）。

use std::collections::VecDeque;
use std::fs::{self, OpenOptions};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use protocol::{MatchRecord, UserProfile};
use rusqlite::{params, Connection, OptionalExtension};

/// 内存里保留并能查询的最近战绩条数（首页只展示前 20 条）。
const MAX_RECENT_MATCHES: usize = 200;

/// 用户表中的一行。
#[derive(Debug, Clone)]
pub struct UserRow {
    pub id: String,
    pub nickname: String,
    pub token: String,
    pub points: i64,
}

impl UserRow {
    pub fn profile(&self) -> UserProfile {
        UserProfile { id: self.id.clone(), nickname: self.nickname.clone(), points: self.points }
    }
}

fn row_to_user(row: &rusqlite::Row<'_>) -> rusqlite::Result<UserRow> {
    Ok(UserRow {
        id: row.get(0)?,
        nickname: row.get(1)?,
        token: row.get(2)?,
        points: row.get(3)?,
    })
}

fn find_by_nickname(db: &Connection, nickname: &str) -> Result<Option<UserRow>, String> {
    db.query_row(
        "SELECT id, nickname, token, points FROM users WHERE nickname = ?1",
        params![nickname],
        row_to_user,
    )
    .optional()
    .map_err(|e| format!("查询用户失败: {e}"))
}

fn load_matches(path: &Path) -> VecDeque<MatchRecord> {
    let mut out = VecDeque::new();
    let Ok(file) = fs::File::open(path) else { return out };
    for line in BufReader::new(file).lines() {
        let Ok(line) = line else { continue };
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        // 忽略坏行（例如进程被杀时写了一半的最后一行）
        match serde_json::from_str::<MatchRecord>(line) {
            Ok(rec) => {
                out.push_back(rec);
                while out.len() > MAX_RECENT_MATCHES {
                    out.pop_front();
                }
            }
            Err(_) => continue,
        }
    }
    out
}

pub struct Store {
    db: Mutex<Connection>,
    matches: Mutex<VecDeque<MatchRecord>>,
    matches_path: PathBuf,
}

impl Store {
    /// 打开（或初始化）数据目录里的 SQLite 与战绩文件，并加载最近战绩到内存。
    pub fn open(data_dir: &Path) -> Result<Self, String> {
        fs::create_dir_all(data_dir).map_err(|e| format!("创建数据目录 {} 失败: {e}", data_dir.display()))?;
        let db_path = data_dir.join("party.db");
        let conn = Connection::open(&db_path).map_err(|e| format!("打开 {} 失败: {e}", db_path.display()))?;
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA busy_timeout = 3000;
             CREATE TABLE IF NOT EXISTS users (
                 id TEXT PRIMARY KEY,
                 nickname TEXT NOT NULL UNIQUE COLLATE NOCASE,
                 token TEXT NOT NULL UNIQUE,
                 points INTEGER NOT NULL DEFAULT 0,
                 created_at INTEGER NOT NULL
             );",
        )
        .map_err(|e| format!("初始化用户表失败: {e}"))?;
        let matches_path = data_dir.join("matches.jsonl");
        let recent = load_matches(&matches_path);
        Ok(Self {
            db: Mutex::new(conn),
            matches: Mutex::new(recent),
            matches_path,
        })
    }

    /// 按登录 token 找用户。
    pub fn user_by_token(&self, token: &str) -> Option<UserRow> {
        let db = self.db.lock().unwrap_or_else(|e| e.into_inner());
        db.query_row(
            "SELECT id, nickname, token, points FROM users WHERE token = ?1",
            params![token],
            row_to_user,
        )
        .optional()
        .ok()
        .flatten()
    }

    /// 按 id 找用户。
    pub fn user_by_id(&self, id: &str) -> Option<UserRow> {
        let db = self.db.lock().unwrap_or_else(|e| e.into_inner());
        db.query_row(
            "SELECT id, nickname, token, points FROM users WHERE id = ?1",
            params![id],
            row_to_user,
        )
        .optional()
        .ok()
        .flatten()
    }

    /// 按昵称查找或创建用户（昵称唯一：已存在则返回原用户及其累计积分；不存在则新建并给 0 分）。
    /// `now_ms` 仅用于 `created_at`。
    pub fn login_nickname(&self, nickname: &str, now_ms: u64) -> Result<UserRow, String> {
        let db = self.db.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(u) = find_by_nickname(&db, nickname)? {
            return Ok(u);
        }
        // 新用户：随机生成登录 token 与用户 id（id 取 token 前 16 位）；极小概率冲突时重试
        for _ in 0..8 {
            let token = crate::state::gen_token();
            let id = format!("u{}", &token[..token.len().min(16)]);
            db.execute(
                "INSERT OR IGNORE INTO users (id, nickname, token, points, created_at) VALUES (?1, ?2, ?3, 0, ?4)",
                params![id, nickname, token, now_ms as i64],
            )
            .map_err(|e| format!("写入用户失败: {e}"))?;
            if let Some(u) = find_by_nickname(&db, nickname)? {
                return Ok(u);
            }
        }
        Err("无法生成唯一的用户凭证".to_string())
    }

    /// 给用户累加积分并返回最新累计值；用户不存在或写库失败返回 None。
    pub fn add_points(&self, user_id: &str, delta: i64) -> Option<i64> {
        let db = self.db.lock().unwrap_or_else(|e| e.into_inner());
        if let Err(e) = db.execute(
            "UPDATE users SET points = points + ?1 WHERE id = ?2",
            params![delta, user_id],
        ) {
            tracing::error!("更新积分失败: {e}");
            return None;
        }
        db.query_row("SELECT points FROM users WHERE id = ?1", params![user_id], |r| r.get::<_, i64>(0))
            .optional()
            .ok()
            .flatten()
    }

    /// 追加一条战绩：写内存环形缓冲 + 追加到 `matches.jsonl`（每行一条 JSON）。
    pub fn append_match(&self, rec: &MatchRecord) {
        {
            let mut q = self.matches.lock().unwrap_or_else(|e| e.into_inner());
            q.push_back(rec.clone());
            while q.len() > MAX_RECENT_MATCHES {
                q.pop_front();
            }
        }
        match serde_json::to_string(rec) {
            Ok(line) => {
                let res = OpenOptions::new()
                    .create(true)
                    .append(true)
                    .open(&self.matches_path)
                    .and_then(|mut f| {
                        writeln!(f, "{line}")?;
                        f.flush()
                    });
                if let Err(e) = res {
                    tracing::warn!("写入战绩文件失败: {e}");
                }
            }
            Err(e) => tracing::warn!("序列化战绩失败: {e}"),
        }
    }

    /// 最近战绩（最新的在前），最多 `limit` 条。
    pub fn recent_matches(&self, limit: usize) -> Vec<MatchRecord> {
        let q = self.matches.lock().unwrap_or_else(|e| e.into_inner());
        q.iter().rev().take(limit).cloned().collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use protocol::{GameKind, MatchPoint};
    use std::sync::atomic::{AtomicU64, Ordering};

    static SEQ: AtomicU64 = AtomicU64::new(1);

    fn temp_dir(tag: &str) -> PathBuf {
        let n = SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!("party-store-test-{}-{tag}-{n}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        dir
    }

    #[test]
    fn nickname_is_unique_and_points_persist_across_reopen() {
        let dir = temp_dir("users");
        let store = Store::open(&dir).unwrap();
        let u1 = store.login_nickname("小明", 1_000).unwrap();
        assert_eq!(u1.points, 0);
        assert!(u1.id.starts_with('u') && u1.token.len() == 32, "新建用户带 id 与 32 位 token");

        // 同名（含大小写差异的英文昵称）再登录 → 同一个用户，不会重复创建
        let u2 = store.login_nickname("小明", 2_000).unwrap();
        assert_eq!(u2.id, u1.id);
        assert_eq!(u2.token, u1.token);
        let alice = store.login_nickname("Alice", 3_000).unwrap();
        let alice2 = store.login_nickname("alice", 3_100).unwrap();
        assert_eq!(alice2.id, alice.id, "英文昵称大小写不敏感，视为同一用户");
        assert_ne!(alice.id, u1.id);

        assert_eq!(store.add_points(&u1.id, 30), Some(30));
        assert_eq!(store.add_points(&u1.id, 10), Some(40));
        assert_eq!(store.user_by_token(&u1.token).unwrap().points, 40);
        assert_eq!(store.user_by_id(&u1.id).unwrap().points, 40);
        assert!(store.user_by_token("no-such-token").is_none());
        assert_eq!(store.add_points("no-such-id", 5), None);

        // 重新打开（模拟服务重启）→ 用户与积分仍在
        drop(store);
        let store2 = Store::open(&dir).unwrap();
        let again = store2.user_by_token(&u1.token).unwrap();
        assert_eq!(again.nickname, "小明");
        assert_eq!(again.points, 40);
        let by_name = store2.login_nickname("小明", 9_000).unwrap();
        assert_eq!(by_name.id, u1.id);
        assert_eq!(by_name.points, 40);
        drop(store2);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn matches_append_reload_and_newest_first() {
        let dir = temp_dir("matches");
        let store = Store::open(&dir).unwrap();
        assert!(store.recent_matches(10).is_empty());

        let rec = |ts: u64, winner: &str, game: GameKind| MatchRecord {
            ts,
            game,
            room: "ABC234".to_string(),
            players: vec!["甲".to_string(), "乙".to_string()],
            winner: Some(winner.to_string()),
            points: vec![
                MatchPoint { name: "甲".to_string(), points: 30 },
                MatchPoint { name: "乙".to_string(), points: 10 },
            ],
            detail: Some("五连".to_string()),
        };
        store.append_match(&rec(1_000, "甲", GameKind::Gomoku));
        store.append_match(&rec(2_000, "乙", GameKind::Tank));
        store.append_match(&rec(3_000, "甲", GameKind::DrawGuess));

        let latest = store.recent_matches(2);
        assert_eq!(latest.len(), 2);
        assert_eq!(latest[0].ts, 3_000, "最新的在前");
        assert_eq!(latest[0].game, GameKind::DrawGuess);
        assert_eq!(latest[1].ts, 2_000);
        assert_eq!(latest[1].winner.as_deref(), Some("乙"));

        // 模拟重启：从 JSONL 读回
        drop(store);
        let store2 = Store::open(&dir).unwrap();
        let all = store2.recent_matches(10);
        assert_eq!(all.len(), 3);
        assert_eq!(all[2].ts, 1_000);
        assert_eq!(all[2].players, vec!["甲".to_string(), "乙".to_string()]);
        assert_eq!(all[2].points[0].points, 30);
        assert_eq!(all[2].detail.as_deref(), Some("五连"));
        drop(store2);
        let _ = fs::remove_dir_all(&dir);
    }
}
