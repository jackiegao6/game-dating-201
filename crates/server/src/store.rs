//! 持久化存储：用户与积分（SQLite）、战绩（JSONL）。
//!
//! - `data/party.db`：`users` 表。昵称全局唯一（大小写不敏感），每个用户有一个登录 token
//!   与一份**所有游戏共用**的累计积分。
//! - `data/matches.jsonl`：每局结束追加一行 `MatchRecord`（时间、游戏、房间、玩家、胜者、积分）。
//!   主文件写满 `MAX_MATCH_FILE_LINES` 行后轮转为 `matches.jsonl.1`（只保留一份归档），新战绩写进新主文件；
//!   启动时把归档与主文件一起读回内存（保留最近若干条）。
//!
//! 数据目录默认 `data/`（可用 `DATA_DIR` 覆盖）。SQLite 用同步 `Mutex<Connection>` 串行化：
//! 每次只做一条短 SQL，在 async 里直接调用（不跨 await 持锁）。

use std::collections::{HashMap, VecDeque};
use std::fs::{self, OpenOptions};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use protocol::{LeaderboardEntry, MatchRecord, UserProfile};
use rusqlite::{params, Connection, OptionalExtension};

/// 内存里保留并能查询的最近战绩条数（首页只展示前 20 条）。
const MAX_RECENT_MATCHES: usize = 200;
/// 单个战绩文件的最大行数；超过后轮转成 `matches.jsonl.1`。
const MAX_MATCH_FILE_LINES: usize = 5000;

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

/// 读一个 JSONL 文件里的全部有效记录（跳过空行与坏行，例如进程被杀时写了一半的最后一行）。
fn read_records(path: &Path) -> Vec<MatchRecord> {
    let mut out = Vec::new();
    let Ok(file) = fs::File::open(path) else { return out };
    for line in BufReader::new(file).lines() {
        let Ok(line) = line else { continue };
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        if let Ok(rec) = serde_json::from_str::<MatchRecord>(line) {
            out.push(rec);
        }
    }
    out
}

fn archive_path(matches_path: &Path) -> PathBuf {
    PathBuf::from(format!("{}.1", matches_path.display()))
}

/// 启动加载：先读归档（较旧），再读主文件（较新）；返回合并后的记录与主文件有效行数。
fn load_matches(matches_path: &Path) -> (VecDeque<MatchRecord>, usize) {
    let mut out: VecDeque<MatchRecord> = read_records(&archive_path(matches_path)).into();
    let main = read_records(matches_path);
    let main_lines = main.len();
    for rec in main {
        out.push_back(rec);
    }
    (out, main_lines)
}

struct MatchState {
    recent: VecDeque<MatchRecord>,
    /// 当前主文件里的有效行数（用于判断何时轮转）。
    file_lines: usize,
}

pub struct Store {
    db: Mutex<Connection>,
    matches: Mutex<MatchState>,
    matches_path: PathBuf,
    max_recent: usize,
    max_file_lines: usize,
}

impl Store {
    /// 打开（或初始化）数据目录里的 SQLite 与战绩文件，并加载最近战绩到内存。
    pub fn open(data_dir: &Path) -> Result<Self, String> {
        Self::open_with_limits(data_dir, MAX_RECENT_MATCHES, MAX_MATCH_FILE_LINES)
    }

    /// 同 `open`，可指定内存保留条数与单文件行数上限（测试用）。
    pub fn open_with_limits(data_dir: &Path, max_recent: usize, max_file_lines: usize) -> Result<Self, String> {
        fs::create_dir_all(data_dir).map_err(|e| format!("创建数据目录 {} 失败: {e}", data_dir.display()))?;
        let db_path = data_dir.join("party.db");
        let conn = Connection::open(&db_path).map_err(|e| format!("打开 {} 失败: {e}", db_path.display()))?;
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA synchronous = NORMAL;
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
        let (mut recent, file_lines) = load_matches(&matches_path);
        while recent.len() > max_recent {
            recent.pop_front();
        }
        Ok(Self {
            db: Mutex::new(conn),
            matches: Mutex::new(MatchState { recent, file_lines }),
            matches_path,
            max_recent,
            max_file_lines,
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
        self.add_points_batch(&[(user_id.to_string(), delta)]).get(user_id).copied()
    }

    /// 一次事务里给多个用户累加积分，返回 user_id → 最新积分。
    /// 一局结算涉及 2–4 个玩家，合并成单次提交（WAL + synchronous=NORMAL，不逐条 fsync），
    /// 避免在最坏情况下持着房间锁做多次磁盘同步。出错返回空表（调用方回退到内存累加）。
    pub fn add_points_batch(&self, updates: &[(String, i64)]) -> HashMap<String, i64> {
        let mut out = HashMap::new();
        if updates.is_empty() {
            return out;
        }
        let mut db = self.db.lock().unwrap_or_else(|e| e.into_inner());
        let Ok(tx) = db.transaction() else {
            tracing::error!("开启积分事务失败");
            return out;
        };
        {
            let Ok(mut stmt) = tx.prepare("UPDATE users SET points = points + ?1 WHERE id = ?2") else {
                tracing::error!("准备积分更新失败");
                return out;
            };
            for (uid, delta) in updates {
                if let Err(e) = stmt.execute(params![delta, uid]) {
                    tracing::error!("更新积分失败: {e}");
                }
            }
        }
        for (uid, _) in updates {
            if let Ok(points) = tx.query_row("SELECT points FROM users WHERE id = ?1", params![uid], |r| r.get::<_, i64>(0)) {
                out.insert(uid.clone(), points);
            }
        }
        if let Err(e) = tx.commit() {
            tracing::error!("提交积分事务失败: {e}");
            out.clear();
        }
        out
    }

    /// 积分榜：累计积分 > 0 的用户按积分降序（同分按昵称），最多 `limit` 条。
    pub fn leaderboard(&self, limit: usize) -> Vec<LeaderboardEntry> {
        let db = self.db.lock().unwrap_or_else(|e| e.into_inner());
        let Ok(mut stmt) =
            db.prepare("SELECT nickname, points FROM users WHERE points > 0 ORDER BY points DESC, nickname ASC LIMIT ?1")
        else {
            return Vec::new();
        };
        let rows = stmt.query_map(params![limit as i64], |r| {
            Ok(LeaderboardEntry { nickname: r.get(0)?, points: r.get(1)? })
        });
        match rows {
            Ok(iter) => iter.filter_map(|r| r.ok()).collect(),
            Err(e) => {
                tracing::warn!("查询积分榜失败: {e}");
                Vec::new()
            }
        }
    }

    /// 追加一条战绩：更新内存环形缓冲 + 追加到 `matches.jsonl`（每行一条 JSON）。
    /// 内存队列、文件写入与轮转都在同一把锁内完成：多个房间同时结算时行不会交错。
    pub fn append_match(&self, rec: &MatchRecord) {
        let Ok(line) = serde_json::to_string(rec) else {
            tracing::warn!("序列化战绩失败");
            return;
        };
        let mut st = self.matches.lock().unwrap_or_else(|e| e.into_inner());
        st.recent.push_back(rec.clone());
        while st.recent.len() > self.max_recent {
            st.recent.pop_front();
        }
        if self.max_file_lines > 0 && st.file_lines >= self.max_file_lines {
            self.rotate();
            st.file_lines = 0;
        }
        let mut buf = line.into_bytes();
        buf.push(b'\n');
        // 单次 write_all 写入整行，避免与其他线程/进程的片段交错
        let res = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&self.matches_path)
            .and_then(|mut f| f.write_all(&buf));
        match res {
            Ok(()) => st.file_lines += 1,
            Err(e) => tracing::warn!("写入战绩文件失败: {e}"),
        }
    }

    /// 把当前主文件改名为 `.1` 归档（覆盖旧归档），之后的新战绩写进新的主文件。
    fn rotate(&self) {
        let archive = archive_path(&self.matches_path);
        let _ = fs::remove_file(&archive);
        if let Err(e) = fs::rename(&self.matches_path, &archive) {
            tracing::warn!("轮转战绩文件失败: {e}");
        }
    }

    /// 最近战绩（最新的在前），最多 `limit` 条。
    pub fn recent_matches(&self, limit: usize) -> Vec<MatchRecord> {
        let st = self.matches.lock().unwrap_or_else(|e| e.into_inner());
        st.recent.iter().rev().take(limit).cloned().collect()
    }

    /// 某个昵称参与过的最近战绩（最新的在前），最多 `limit` 条；昵称比较忽略 ASCII 大小写。
    pub fn matches_for(&self, nickname: &str, limit: usize) -> Vec<MatchRecord> {
        let st = self.matches.lock().unwrap_or_else(|e| e.into_inner());
        st.recent
            .iter()
            .rev()
            .filter(|m| m.players.iter().any(|p| p.eq_ignore_ascii_case(nickname)))
            .take(limit)
            .cloned()
            .collect()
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

    fn rec(ts: u64, winner: &str, game: GameKind, players: &[&str]) -> MatchRecord {
        MatchRecord {
            ts,
            game,
            room: "ABC234".to_string(),
            players: players.iter().map(|s| s.to_string()).collect(),
            winner: Some(winner.to_string()),
            winner_label: None,
            points: players.iter().map(|p| MatchPoint { name: p.to_string(), points: 10 }).collect(),
            detail: Some("测试".to_string()),
        }
    }

    fn file_lines(path: &Path) -> usize {
        fs::read_to_string(path).map(|s| s.lines().filter(|l| !l.trim().is_empty()).count()).unwrap_or(0)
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

        // 积分榜：只含有积分的用户，按积分降序
        store.add_points(&alice.id, 15).unwrap();
        let board = store.leaderboard(10);
        assert_eq!(
            board,
            vec![
                LeaderboardEntry { nickname: "小明".to_string(), points: 40 },
                LeaderboardEntry { nickname: "Alice".to_string(), points: 15 },
            ],
            "积分榜按积分降序且不含 0 分用户"
        );
        assert_eq!(store.leaderboard(1).len(), 1, "limit 生效");
        assert_eq!(store.leaderboard(1)[0].nickname, "小明");

        // 重新打开（模拟服务重启）→ 用户与积分仍在
        drop(store);
        let store2 = Store::open(&dir).unwrap();
        let again = store2.user_by_token(&u1.token).unwrap();
        assert_eq!(again.nickname, "小明");
        assert_eq!(again.points, 40);
        let by_name = store2.login_nickname("小明", 9_000).unwrap();
        assert_eq!(by_name.id, u1.id);
        assert_eq!(by_name.points, 40);
        assert_eq!(store2.leaderboard(10).len(), 2, "积分榜重启后仍在");
        drop(store2);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn matches_append_reload_and_newest_first() {
        let dir = temp_dir("matches");
        let store = Store::open(&dir).unwrap();
        assert!(store.recent_matches(10).is_empty());

        store.append_match(&rec(1_000, "甲", GameKind::Gomoku, &["甲", "乙"]));
        store.append_match(&rec(2_000, "乙", GameKind::Tank, &["甲", "乙"]));
        store.append_match(&rec(3_000, "甲", GameKind::DrawGuess, &["甲", "丙"]));

        let latest = store.recent_matches(2);
        assert_eq!(latest.len(), 2);
        assert_eq!(latest[0].ts, 3_000, "最新的在前");
        assert_eq!(latest[0].game, GameKind::DrawGuess);
        assert_eq!(latest[1].ts, 2_000);
        assert_eq!(latest[1].winner.as_deref(), Some("乙"));

        // 个人战绩：只返回该昵称参与过的对局，最新在前
        let of_jia = store.matches_for("甲", 10);
        assert_eq!(of_jia.iter().map(|m| m.ts).collect::<Vec<_>>(), vec![3_000, 2_000, 1_000]);
        let of_yi = store.matches_for("乙", 10);
        assert_eq!(of_yi.iter().map(|m| m.ts).collect::<Vec<_>>(), vec![2_000, 1_000]);
        let of_bing = store.matches_for("丙", 10);
        assert_eq!(of_bing.iter().map(|m| m.ts).collect::<Vec<_>>(), vec![3_000]);
        assert!(store.matches_for("不存在", 10).is_empty());
        assert_eq!(store.matches_for("甲", 1).len(), 1, "limit 生效");
        // 英文昵称大小写不敏感
        store.append_match(&rec(4_000, "Alice", GameKind::Gomoku, &["Alice", "Bob"]));
        assert_eq!(store.matches_for("alice", 10).len(), 1);

        // 模拟重启：从 JSONL 读回
        drop(store);
        let store2 = Store::open(&dir).unwrap();
        let all = store2.recent_matches(10);
        assert_eq!(all.len(), 4);
        assert_eq!(all[3].ts, 1_000);
        assert_eq!(all[3].players, vec!["甲".to_string(), "乙".to_string()]);
        assert_eq!(all[3].points[0].points, 10);
        assert_eq!(all[3].detail.as_deref(), Some("测试"));
        drop(store2);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn matches_file_rotates_and_keeps_archive() {
        let dir = temp_dir("rotate");
        // 单文件上限设为 3 行：写 5 条 → 主文件 2 条，归档 3 条
        let store = Store::open_with_limits(&dir, 200, 3).unwrap();
        for i in 1..=5u64 {
            store.append_match(&rec(i * 1_000, "甲", GameKind::Gomoku, &["甲", "乙"]));
        }
        let main = dir.join("matches.jsonl");
        let archive = dir.join("matches.jsonl.1");
        assert_eq!(file_lines(&main), 2, "轮转后主文件只剩最后 2 条");
        assert_eq!(file_lines(&archive), 3, "前 3 条归档到 matches.jsonl.1");
        assert_eq!(store.recent_matches(10).len(), 5, "内存仍保留全部 5 条");

        let archived = read_records(&archive);
        assert_eq!(archived.iter().map(|m| m.ts).collect::<Vec<_>>(), vec![1_000, 2_000, 3_000]);
        let in_main = read_records(&main);
        assert_eq!(in_main.iter().map(|m| m.ts).collect::<Vec<_>>(), vec![4_000, 5_000]);

        // 重启：归档 + 主文件一起读回，顺序正确
        drop(store);
        let store2 = Store::open_with_limits(&dir, 200, 3).unwrap();
        let all = store2.recent_matches(10);
        assert_eq!(all.iter().map(|m| m.ts).collect::<Vec<_>>(), vec![5_000, 4_000, 3_000, 2_000, 1_000]);
        // 继续写：主文件到 3 条后，下一次写入前触发轮转
        store2.append_match(&rec(6_000, "甲", GameKind::Gomoku, &["甲", "乙"]));
        assert_eq!(file_lines(&main), 3, "主文件到达上限 3 条");
        store2.append_match(&rec(7_000, "甲", GameKind::Gomoku, &["甲", "乙"]));
        assert_eq!(file_lines(&main), 1, "第 7 条写入前触发轮转，主文件只留 1 条");
        assert_eq!(file_lines(&archive), 3, "新归档是上一批的 3 条");
        assert_eq!(read_records(&archive).iter().map(|m| m.ts).collect::<Vec<_>>(), vec![4_000, 5_000, 6_000]);
        assert_eq!(read_records(&main).iter().map(|m| m.ts).collect::<Vec<_>>(), vec![7_000]);
        drop(store2);
        let _ = fs::remove_dir_all(&dir);
    }
}
