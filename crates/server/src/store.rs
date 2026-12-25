//! SQLite 是用户积分与对局战绩的唯一事实来源。每局写入、参战者关联、积分
//! 更新使用同一个事务；旧 JSONL 仅首次迁移且原文件保留、不重新发放历史积分。
use std::collections::HashMap;
use std::fs;
use std::io::{self, BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::sync::{Mutex,RwLock};
use crate::auth::{self,AuthError};

use protocol::{GameKind, LeaderboardEntry, MatchRecord, UserProfile};
use rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};

const MIGRATION: &str = "matches-jsonl-v1";
const LEGACY_FILES: [&str; 2] = ["matches.jsonl.1", "matches.jsonl"];
const MATCH_SCHEMA: &str = "
    CREATE TABLE IF NOT EXISTS matches (
        seq INTEGER PRIMARY KEY,
        match_id TEXT NOT NULL UNIQUE,
        ended_at INTEGER NOT NULL,
        game TEXT NOT NULL,
        record_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS matches_by_time ON matches(ended_at DESC, seq DESC);
    CREATE INDEX IF NOT EXISTS matches_by_game ON matches(game, ended_at DESC, seq DESC);
    CREATE TABLE IF NOT EXISTS match_players (
        match_seq INTEGER NOT NULL REFERENCES matches(seq) ON DELETE CASCADE,
        position INTEGER NOT NULL,
        user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
        nickname TEXT NOT NULL COLLATE NOCASE,
        points_delta INTEGER,
        PRIMARY KEY(match_seq, position)
    );
    CREATE INDEX IF NOT EXISTS match_players_by_user ON match_players(user_id, match_seq);
    CREATE INDEX IF NOT EXISTS match_players_by_nickname ON match_players(nickname, match_seq);
    CREATE TABLE IF NOT EXISTS schema_migrations (
        name TEXT PRIMARY KEY,
        applied_at INTEGER NOT NULL,
        imported_rows INTEGER NOT NULL,
        skipped_rows INTEGER NOT NULL
    );";

/// 用户表中的一行。
#[derive(Debug, Clone)]
pub struct UserRow {
    pub id: String,
    pub nickname: String,
    pub token: String,
    pub points: i64,
    pub pin_enabled: bool,
    pub auth_epoch: u64,
}

impl UserRow {
    pub fn profile(&self) -> UserProfile {
        UserProfile { id: self.id.clone(), nickname: self.nickname.clone(), points: self.points, pin_enabled:self.pin_enabled }
    }
}

fn row_to_user(row: &rusqlite::Row<'_>) -> rusqlite::Result<UserRow> {
    Ok(UserRow {
        id: row.get(0)?,
        nickname: row.get(1)?,
        token: row.get(2)?,
        points: row.get(3)?,
        pin_enabled: row.get(4)?,
        auth_epoch: row.get(5)?,
    })
}

const USER_SELECT: &str = "SELECT u.id, u.nickname, u.token, u.points,
    s.pin_hash IS NOT NULL, COALESCE(s.auth_epoch,0)
    FROM users u LEFT JOIN account_security s ON u.id=s.user_id";
const AUTH_SCHEMA: &str = "CREATE TABLE IF NOT EXISTS account_security (
    user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    pin_hash TEXT,
    auth_epoch INTEGER NOT NULL DEFAULT 0,
    failed_attempts INTEGER NOT NULL DEFAULT 0,
    locked_until_ms INTEGER NOT NULL DEFAULT 0
);";

fn find_user(db:&Connection, column:&str, value:&str)->rusqlite::Result<Option<UserRow>>{
    assert!(matches!(column,"nickname"|"token"|"id"));
    db.query_row(&format!("{USER_SELECT} WHERE u.{column}=?1"),[value],row_to_user).optional()
}

fn find_by_nickname(db:&Connection, nickname:&str)->Result<Option<UserRow>,String>{
    find_user(db,"nickname",nickname).map_err(|e|format!("查询用户失败: {e}"))
}

#[derive(Default)]
struct SecurityRow { hash:Option<String>, failed:u32, locked_until:u64 }
fn security(db:&Connection, uid:&str)->rusqlite::Result<SecurityRow>{
    Ok(db.query_row("SELECT pin_hash,failed_attempts,locked_until_ms FROM account_security WHERE user_id=?1",[uid],|r|Ok(SecurityRow{
        hash:r.get(0)?,failed:r.get(1)?,locked_until:r.get(2)?,
    })).optional()?.unwrap_or_default())
}

fn game_key(game: GameKind) -> &'static str {
    match game {
        GameKind::Gomoku => "gomoku",
        GameKind::DrawGuess => "draw_guess",
        GameKind::Tank => "tank",
        GameKind::Undercover => "undercover",
        GameKind::Fighter => "fighter",
    }
}

fn json(record: &MatchRecord) -> Result<String, String> {
    serde_json::to_string(record).map_err(|e| format!("序列化战绩失败: {e}"))
}

fn insert_match(tx: &Transaction<'_>, id: &str, record: &MatchRecord, payload: &str) -> Result<i64, String> {
    let ended_at = i64::try_from(record.ts).map_err(|_| "战绩时间戳超出范围".to_string())?;
    tx.execute(
        "INSERT INTO matches(match_id, ended_at, game, record_json) VALUES (?1, ?2, ?3, ?4)",
        params![id, ended_at, game_key(record.game), payload],
    ).map_err(|e| format!("写入战绩失败: {e}"))?;
    Ok(tx.last_insert_rowid())
}

fn insert_player(tx: &Transaction<'_>, seq: i64, pos: usize, uid: Option<&str>, name: &str, delta: Option<i64>) -> Result<(), String> {
    tx.execute(
        "INSERT INTO match_players(match_seq, position, user_id, nickname, points_delta) VALUES (?1, ?2, ?3, ?4, ?5)",
        params![seq, pos as i64, uid, name, delta],
    ).map_err(|e| format!("写入战绩参战者失败: {e}"))?;
    Ok(())
}

fn migration_done(db: &Connection) -> Result<bool, String> {
    let exists: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='schema_migrations')", [], |r| r.get(0)
    ).map_err(|e| format!("检查迁移状态失败: {e}"))?;
    if !exists { return Ok(false); }
    db.query_row("SELECT EXISTS(SELECT 1 FROM schema_migrations WHERE name=?1)", [MIGRATION], |r| r.get(0))
        .map_err(|e| format!("读取迁移状态失败: {e}"))
}

/// 旧版本必须已停止。VACUUM INTO 是 SQLite 一致性快照（含 WAL 已提交数据），
/// 不直接复制打开的 DB 主文件；旧 JSONL 原样复制。失败不进行迁移。
fn migration_backup(conn: &Connection, data_dir: &Path) -> Result<PathBuf, String> {
    let backup = data_dir.join(format!("backup-before-matches-{}", crate::state::gen_token()));
    fs::create_dir(&backup).map_err(|e| format!("创建迁移备份目录失败: {e}"))?;
    let db_path = backup.join("party.db");
    conn.execute("VACUUM INTO ?1", [db_path.to_string_lossy().as_ref()])
        .map_err(|e| format!("创建 SQLite 备份失败: {e}"))?;
    for filename in LEGACY_FILES {
        let mut source = match fs::File::open(data_dir.join(filename)) {
            Ok(f) => f,
            Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
            Err(e) => return Err(format!("打开旧战绩 {filename} 失败: {e}")),
        };
        let mut target = fs::File::create(backup.join(filename)).map_err(|e| format!("创建旧战绩备份失败: {e}"))?;
        io::copy(&mut source, &mut target).map_err(|e| format!("备份旧战绩失败: {e}"))?;
        target.sync_all().map_err(|e| format!("同步旧战绩备份失败: {e}"))?;
    }
    tracing::info!("旧数据备份已保存: {}", backup.display());
    Ok(backup)
}

/// 归档先于主文件；用来源文件名 + 物理行号作为旧记录的稳定标识，
/// 两局即使时间、玩家和内容完全相同也分别保留。所有导入与迁移标记一起提交。
fn migrate_matches(conn: &mut Connection, data_dir: &Path, had_data: bool) -> Result<(), String> {
    if migration_done(conn)? { return Ok(()); }
    let backup = if had_data { Some(migration_backup(conn, data_dir)?) } else { None };
    let source_dir = backup.as_deref().unwrap_or(data_dir);
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate).map_err(|e| format!("开启迁移事务失败: {e}"))?;
    tx.execute_batch(MATCH_SCHEMA).map_err(|e| format!("初始化战绩表失败: {e}"))?;
    // 如果另一个新进程已完成迁移，不重复导入。禁止新旧版本并发写同一数据目录。
    if migration_done(&tx)? { return Ok(()); }
    let mut imported = 0i64;
    let mut skipped = 0i64;
    for filename in LEGACY_FILES {
        let file = match fs::File::open(source_dir.join(filename)) {
            Ok(f) => f,
            Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
            Err(e) => return Err(format!("读取旧战绩失败: {e}")),
        };
        for (line_no, bytes) in BufReader::new(file).split(b'\n').enumerate() {
            let bytes = bytes.map_err(|e| format!("读取旧战绩 {filename} 第 {} 行失败: {e}", line_no+1))?;
            if bytes.iter().all(|b| b.is_ascii_whitespace()) { continue; }
            let record: MatchRecord = match serde_json::from_slice(&bytes) {
                Ok(record) => record,
                Err(_) => {
                    skipped += 1;
                    tracing::warn!("旧战绩 {filename} 第 {} 行无法解析，原始文件保留", line_no+1);
                    continue;
                }
            };
            let id = format!("legacy:{filename}:{}", line_no+1);
            let seq = insert_match(&tx, &id, &record, &json(&record)?)?;
            for (pos, name) in record.players.iter().enumerate() {
                let uid: Option<String> = tx.query_row("SELECT id FROM users WHERE nickname=?1", [name], |r| r.get(0))
                    .optional().map_err(|e| format!("关联旧战绩用户失败: {e}"))?;
                let delta = record.points.iter().find(|p| p.name.eq_ignore_ascii_case(name)).map(|p| p.points);
                insert_player(&tx, seq, pos, uid.as_deref(), name, delta)?;
            }
            imported += 1;
        }
    }
    tx.execute("INSERT INTO schema_migrations(name, applied_at, imported_rows, skipped_rows) VALUES (?1, ?2, ?3, ?4)",
        params![MIGRATION, crate::state::now_ms() as i64, imported, skipped])
        .map_err(|e| format!("记录迁移状态失败: {e}"))?;
    tx.commit().map_err(|e| format!("提交战绩迁移失败: {e}"))?;
    tracing::info!("旧战绩迁移完成: {imported} 条，跳过损坏行 {skipped} 条，未重新发放历史积分");
    Ok(())
}

pub struct Store {
    db: Mutex<Connection>,
    /// Serializes PIN mutation and verification, but expensive hashing never holds the DB lock.
    auth_lock:Mutex<()>,
    /// In-process cache of persisted credential generations; used on every room action/frame.
    epochs:RwLock<HashMap<String,u64>>,
}

impl Store {
    pub fn open(data_dir: &Path) -> Result<Self, String> {
        fs::create_dir_all(data_dir).map_err(|e| format!("创建数据目录失败: {e}"))?;
        let db_path = data_dir.join("party.db");
        // 判断是否有旧数据，元数据错误不能当作文件不存在。
        let exists = |path: &Path| path.try_exists().map_err(|e| format!("检查数据文件失败: {e}"));
        let mut had_data = exists(&db_path)?;
        for file in LEGACY_FILES { had_data |= exists(&data_dir.join(file))?; }
        let mut conn = Connection::open(&db_path).map_err(|e| format!("打开 SQLite 失败: {e}"))?;
        conn.execute_batch(
            "PRAGMA busy_timeout = 3000;
             PRAGMA journal_mode = WAL;
             PRAGMA synchronous = FULL;
             PRAGMA foreign_keys = ON;
             CREATE TABLE IF NOT EXISTS users (
                 id TEXT PRIMARY KEY,
                 nickname TEXT NOT NULL UNIQUE COLLATE NOCASE,
                 token TEXT NOT NULL UNIQUE,
                 points INTEGER NOT NULL DEFAULT 0,
                 created_at INTEGER NOT NULL
             );",
        ).map_err(|e| format!("初始化用户表失败: {e}"))?;
        migrate_matches(&mut conn, data_dir, had_data)?;
        conn.execute_batch(AUTH_SCHEMA).map_err(|e|format!("初始化账号保护表失败: {e}"))?;
        let epochs = {
            let mut stmt=conn.prepare("SELECT user_id,auth_epoch FROM account_security").map_err(|e|e.to_string())?;
            stmt.query_map([],|r|Ok((r.get::<_,String>(0)?,r.get::<_,u64>(1)?))).map_err(|e|e.to_string())?
                .collect::<rusqlite::Result<HashMap<_,_>>>().map_err(|e|e.to_string())?
        };
        Ok(Self { db: Mutex::new(conn), auth_lock:Mutex::new(()), epochs:RwLock::new(epochs) })
    }

    /// Only a matching login token authenticates a protected user without PIN.
    pub fn user_by_token(&self, token: &str) -> Option<UserRow> {
        let db=self.db.lock().unwrap_or_else(|e|e.into_inner());
        find_user(&db,"token",token).ok().flatten()
    }
    pub fn user_by_id(&self,id:&str)->Option<UserRow>{
        let db=self.db.lock().unwrap_or_else(|e|e.into_inner());
        find_user(&db,"id",id).ok().flatten()
    }
    pub fn is_epoch_current(&self,uid:&str,epoch:u64)->bool{
        self.epochs.read().unwrap_or_else(|e|e.into_inner()).get(uid).copied().unwrap_or(0)==epoch
    }

    /// Backward-compatible nickname login, but MUST NOT return any protected user's token.
    pub fn login_nickname(&self,nickname:&str,now_ms:u64)->Result<UserRow,AuthError>{
        let db=self.db.lock().unwrap_or_else(|e|e.into_inner());
        if let Some(u)=find_by_nickname(&db,nickname)? {
            return if u.pin_enabled{Err(AuthError::PinRequired)}else{Ok(u)};
        }
        for _ in 0..8 {
            let token=crate::state::gen_token();
            let id=format!("u{}",&crate::state::gen_token()[..16]);
            db.execute("INSERT OR IGNORE INTO users(id,nickname,token,points,created_at) VALUES (?1,?2,?3,0,?4)",
                params![id,nickname,token,now_ms as i64])?;
            if let Some(u)=find_by_nickname(&db,nickname)?{
                return if u.pin_enabled{Err(AuthError::PinRequired)}else{Ok(u)};
            }
        }
        Err(AuthError::Store("无法生成唯一凭证".into()))
    }

    /// Called only by bounded blocking authentication workers. The auth lock
    /// serializes attempts across connections; the database lock is released before hashing.
    pub fn login_with_pin(&self,nickname:&str,pin:&str,now_ms:u64)->Result<UserRow,AuthError>{
        let _guard=self.auth_lock.lock().unwrap_or_else(|e|e.into_inner());
        let user={
            let db=self.db.lock().unwrap_or_else(|e|e.into_inner());
            find_by_nickname(&db,nickname)?.ok_or(AuthError::BadPin)?
        };
        if user.pin_enabled{self.verify_attempt(&user.id,Some(pin),now_ms)?;}
        // Read the current committed points/token after hashing.
        let db=self.db.lock().unwrap_or_else(|e|e.into_inner());
        find_user(&db,"id",&user.id)?.ok_or(AuthError::InvalidToken)
    }

    fn verify_attempt(&self,uid:&str,pin:Option<&str>,now_ms:u64)->Result<(),AuthError>{
        let pin=pin.ok_or(AuthError::PinRequired)?;
        let s={let db=self.db.lock().unwrap_or_else(|e|e.into_inner());security(&db,uid)?};
        let hash=s.hash.as_deref().ok_or(AuthError::PinNotSet)?;
        if s.locked_until>now_ms{return Err(AuthError::Locked)}
        let valid=auth::verify_pin(pin,hash)?;
        let db=self.db.lock().unwrap_or_else(|e|e.into_inner());
        if valid {
            if s.failed!=0||s.locked_until!=0{
                db.execute("UPDATE account_security SET failed_attempts=0,locked_until_ms=0 WHERE user_id=?1",[uid])?;
            }
            return Ok(());
        }
        let failed=if s.locked_until!=0{1}else{s.failed.saturating_add(1)};
        let locked=failed>=auth::MAX_FAILURES;
        let until=if locked{now_ms.saturating_add(auth::LOCK_MS)}else{0};
        db.execute("UPDATE account_security SET failed_attempts=?1,locked_until_ms=?2 WHERE user_id=?3",params![failed,until,uid])?;
        Err(if locked{AuthError::Locked}else{AuthError::BadPin})
    }

    /// Enable/change/remove PIN only with current account credentials; rotate the
    /// token and generation in the same transaction so pre-protection tokens cannot bypass PIN.
    pub fn set_account_pin(&self,token:&str,current:Option<&str>,new_pin:Option<&str>,disable:bool,now_ms:u64)->Result<UserRow,AuthError>{
        // A missing field must never accidentally disable protection.
        if disable==new_pin.is_some()||new_pin.is_some_and(|p|!auth::valid_pin(p)){return Err(AuthError::InvalidPin)}
        let _guard=self.auth_lock.lock().unwrap_or_else(|e|e.into_inner());
        let user={let db=self.db.lock().unwrap_or_else(|e|e.into_inner());find_user(&db,"token",token)?.ok_or(AuthError::InvalidToken)?};
        if user.pin_enabled{self.verify_attempt(&user.id,current,now_ms)?;}
        else if new_pin.is_none(){return Err(AuthError::PinNotSet)}
        let hash=new_pin.map(auth::hash_pin).transpose()?;
        let epoch=user.auth_epoch.checked_add(1).ok_or_else(||AuthError::Store("凭证代数超出范围".into()))?;
        let new_token=crate::state::gen_token();
        let mut db=self.db.lock().unwrap_or_else(|e|e.into_inner());
        let tx=db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if tx.execute("UPDATE users SET token=?1 WHERE id=?2 AND token=?3",params![new_token,user.id,token])?!=1{
            return Err(AuthError::InvalidToken);
        }
        tx.execute("INSERT INTO account_security(user_id,pin_hash,auth_epoch,failed_attempts,locked_until_ms)
            VALUES(?1,?2,?3,0,0) ON CONFLICT(user_id) DO UPDATE SET pin_hash=excluded.pin_hash,
            auth_epoch=excluded.auth_epoch,failed_attempts=0,locked_until_ms=0",params![user.id,hash,epoch])?;
        let updated=find_user(&tx,"id",&user.id)?.ok_or(AuthError::InvalidToken)?;
        tx.commit()?;
        self.epochs.write().unwrap_or_else(|e|e.into_inner()).insert(updated.id.clone(),epoch);
        Ok(updated)
    }

    /// 结算键由房间生成一次，重试时使用同一键和不可变记录。
    /// 同键同内容直接查询真实最新积分；同键不同内容拒绝，避免错误去重。
    /// 所有参战者必须存在，任意写入失败整个事务回滚。
    pub fn settle_match(&self, id: &str, record: &MatchRecord, user_ids: &[String]) -> Result<HashMap<String, i64>, String> {
        if !id.starts_with("match:") || user_ids.len() != record.players.len() || user_ids.len() != record.points.len()
            || user_ids.iter().any(|u| u.is_empty())
            || record.players.iter().zip(&record.points).any(|(n,p)| n != &p.name) {
            return Err("结算记录与参战者不匹配".to_string());
        }
        let payload = json(record)?;
        let mut db = self.db.lock().unwrap_or_else(|e| e.into_inner());
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate).map_err(|e| format!("开启结算事务失败: {e}"))?;
        let existing: Option<(i64,String)> = tx.query_row(
            "SELECT seq, record_json FROM matches WHERE match_id=?1", [id], |r| Ok((r.get(0)?,r.get(1)?))
        ).optional().map_err(|e| format!("检查结算键失败: {e}"))?;
        if let Some((seq, previous)) = existing {
            let mut stmt = tx.prepare("SELECT user_id FROM match_players WHERE match_seq=?1 ORDER BY position")
                .map_err(|e| format!("读取已有结算参战者失败: {e}"))?;
            let ids: Vec<String> = stmt.query_map([seq], |r| r.get(0))
                .map_err(|e| format!("读取已有结算失败: {e}"))?
                .collect::<rusqlite::Result<_>>().map_err(|e| format!("已有结算数据不完整: {e}"))?;
            if previous != payload || ids != user_ids { return Err("结算键冲突：记录内容不同".to_string()); }
        } else {
            let seq = insert_match(&tx, id, record, &payload)?;
            for (pos, (uid, point)) in user_ids.iter().zip(&record.points).enumerate() {
                insert_player(&tx, seq, pos, Some(uid), &point.name, Some(point.points))?;
                // checked_add 保证积分始终为 i64，不让 SQLite 溢出转成浮点。
                let points = tx.query_row("SELECT points FROM users WHERE id=?1", [uid], |r| r.get::<_, i64>(0))
                    .map_err(|e| format!("读取参战者积分失败: {e}"))?;
                let total = points.checked_add(point.points).ok_or_else(|| "积分超出范围".to_string())?;
                let n = tx.execute("UPDATE users SET points=?1 WHERE id=?2", params![total, uid])
                    .map_err(|e| format!("更新积分失败: {e}"))?;
                if n != 1 { return Err("参战用户不存在".to_string()); }
            }
        }
        let mut totals = HashMap::new();
        for uid in user_ids {
            let points = tx.query_row("SELECT points FROM users WHERE id=?1", [uid], |r| r.get::<_, i64>(0))
                .map_err(|e| format!("读取结算积分失败: {e}"))?;
            totals.insert(uid.clone(), points);
        }
        tx.commit().map_err(|e| format!("提交对局结算失败: {e}"))?;
        Ok(totals)
    }

    pub fn points_for(&self, user_ids: &[String]) -> Result<HashMap<String, i64>, String> {
        let db = self.db.lock().unwrap_or_else(|e| e.into_inner());
        let mut stmt = db.prepare("SELECT points FROM users WHERE id=?1")
            .map_err(|e| format!("准备积分查询失败: {e}"))?;
        let mut totals = HashMap::new();
        for uid in user_ids {
            let points = stmt.query_row([uid], |r| r.get::<_,i64>(0)).map_err(|e| format!("查询积分失败: {e}"))?;
            totals.insert(uid.clone(), points);
        }
        Ok(totals)
    }

    pub fn leaderboard(&self, limit: usize) -> Result<Vec<LeaderboardEntry>, String> {
        let db = self.db.lock().unwrap_or_else(|e| e.into_inner());
        let mut stmt = db.prepare("SELECT nickname, points FROM users WHERE points > 0 ORDER BY points DESC, nickname ASC LIMIT ?1")
            .map_err(|e| format!("准备积分榜查询失败: {e}"))?;
        let entries = stmt.query_map(params![limit as i64], |r| Ok(LeaderboardEntry { nickname: r.get(0)?, points: r.get(1)? }))
            .map_err(|e| format!("查询积分榜失败: {e}"))?
            .collect::<rusqlite::Result<Vec<_>>>().map_err(|e| format!("读取积分榜失败: {e}"))?;
        Ok(entries)
    }

    fn query_matches(&self, sql: &str, params: impl rusqlite::Params) -> Result<Vec<MatchRecord>, String> {
        let db = self.db.lock().unwrap_or_else(|e| e.into_inner());
        let mut stmt = db.prepare(sql).map_err(|e| format!("准备战绩查询失败: {e}"))?;
        let values = stmt.query_map(params, |r| r.get::<_, String>(0))
            .map_err(|e| format!("查询战绩失败: {e}"))?
            .collect::<rusqlite::Result<Vec<_>>>().map_err(|e| format!("读取战绩失败: {e}"))?;
        values.iter().map(|s| serde_json::from_str(s).map_err(|e| format!("解析战绩失败: {e}"))).collect()
    }

    /// 按实际结束时间、插入序号排序；不限内存最近 200 条。
    pub fn recent_matches(&self, limit: usize) -> Result<Vec<MatchRecord>, String> {
        self.query_matches("SELECT record_json FROM matches ORDER BY ended_at DESC,seq DESC LIMIT ?1", [limit as i64])
    }

    pub fn player_archive(&self, nickname: &str, game: Option<GameKind>, page: u32) -> Result<crate::profile::PlayerArchive,String> {
        let db = self.db.lock().unwrap_or_else(|e|e.into_inner());
        crate::profile::archive(&db,nickname,game,page)
    }

    /// 以稳定用户 id 为主，未关联旧用户的历史仍可通过昵称查询。
    #[cfg(test)]
    pub fn matches_for(&self, nickname: &str, limit: usize) -> Result<Vec<MatchRecord>, String> {
        self.query_matches(
            "SELECT m.record_json FROM matches m JOIN (
               SELECT DISTINCT match_seq FROM match_players
               WHERE user_id=(SELECT id FROM users WHERE nickname=?1)
                  OR (user_id IS NULL AND nickname=?1 COLLATE NOCASE)
             ) p ON m.seq=p.match_seq ORDER BY m.ended_at DESC,m.seq DESC LIMIT ?2",
            params![nickname, limit as i64],
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use protocol::MatchPoint;

    fn temp_dir(tag: &str) -> PathBuf {
        std::env::temp_dir().join(format!("party-store-{tag}-{}", crate::state::gen_token()))
    }

    fn rec(ts: u64, game: GameKind, names: &[&str], scores: &[i64]) -> MatchRecord {
        MatchRecord {
            ts, game, room: "ABC234".into(),
            players: names.iter().map(|n| n.to_string()).collect(),
            winner: names.first().map(|n| n.to_string()),
            winner_label: None,
            points: names.iter().zip(scores).map(|(name, points)| MatchPoint {name: name.to_string(), points:*points}).collect(),
            detail: Some("测试".into()),
        }
    }

    fn legacy_db(dir: &Path) {
        fs::create_dir_all(dir).unwrap();
        let db = Connection::open(dir.join("party.db")).unwrap();
        db.execute_batch("PRAGMA journal_mode=WAL;
            CREATE TABLE users (
               id TEXT PRIMARY KEY, nickname TEXT NOT NULL UNIQUE COLLATE NOCASE,
               token TEXT NOT NULL UNIQUE, points INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
            );
            INSERT INTO users VALUES ('alice-id','Alice','alice-token',80,100);
            INSERT INTO users VALUES ('bob-id','Bob','bob-token',40,100);").unwrap();
    }

    fn write_legacy(dir: &Path, filename: &str, records: &[MatchRecord], trailer: &str) -> Vec<u8> {
        let mut text = records.iter().map(|r| json(r).unwrap()).collect::<Vec<_>>().join("\n");
        text.push('\n');
        text.push_str(trailer);
        fs::write(dir.join(filename), text.as_bytes()).unwrap();
        text.into_bytes()
    }

    fn backups(dir: &Path) -> Vec<PathBuf> {
        fs::read_dir(dir).unwrap().filter_map(|entry| entry.ok())
            .filter(|e| e.file_name().to_string_lossy().starts_with("backup-before-matches-"))
            .map(|e| e.path()).collect()
    }

    #[test]
    fn legacy_import_is_idempotent_preserves_points_duplicate_games_and_backup() {
        let dir = temp_dir("legacy");
        legacy_db(&dir);
        let identical = rec(1000, GameKind::Gomoku, &["Alice","Bob"], &[30,10]);
        let newest = rec(2000, GameKind::Tank, &["Alice","Guest"], &[30,10]);
        let a = write_legacy(&dir, LEGACY_FILES[0], &[identical.clone()], "");
        let b = write_legacy(&dir, LEGACY_FILES[1], &[identical,newest], "{broken");
        let store = Store::open(&dir).unwrap();
        let alice = store.user_by_token("alice-token").unwrap();
        assert_eq!((alice.id.as_str(),alice.points),("alice-id",80));
        assert_eq!(store.user_by_token("bob-token").unwrap().points,40);
        assert_eq!(store.login_nickname("alice",3000).unwrap().id,alice.id);
        let recent = store.recent_matches(20).unwrap();
        assert_eq!(recent.iter().map(|r|r.ts).collect::<Vec<_>>(),[2000,1000,1000]);
        assert_eq!(store.matches_for("alice",20).unwrap().len(),3);
        assert_eq!(store.matches_for("Guest",20).unwrap().len(),1);
        assert!(store.matches_for("unknown",20).unwrap().is_empty());
        let db = store.db.lock().unwrap();
        assert_eq!(db.query_row("SELECT imported_rows FROM schema_migrations",[],|r|r.get::<_,i64>(0)).unwrap(),3);
        assert_eq!(db.query_row("SELECT skipped_rows FROM schema_migrations",[],|r|r.get::<_,i64>(0)).unwrap(),1);
        assert_eq!(db.query_row("SELECT COUNT(*) FROM match_players WHERE user_id='alice-id'",[],|r|r.get::<_,i64>(0)).unwrap(),3);
        drop(db);
        let copies = backups(&dir);
        assert_eq!(copies.len(),1);
        let backup_db = Connection::open(copies[0].join("party.db")).unwrap();
        assert_eq!(backup_db.query_row("SELECT points FROM users WHERE id='alice-id'",[],|r|r.get::<_,i64>(0)).unwrap(),80);
        assert_eq!(backup_db.query_row("SELECT COUNT(*) FROM sqlite_master WHERE name='matches'",[],|r|r.get::<_,i64>(0)).unwrap(),0);
        drop(backup_db);
        assert_eq!(fs::read(copies[0].join(LEGACY_FILES[0])).unwrap(),a);
        assert_eq!(fs::read(copies[0].join(LEGACY_FILES[1])).unwrap(),b);
        assert_eq!(fs::read(dir.join(LEGACY_FILES[0])).unwrap(),a);
        assert_eq!(fs::read(dir.join(LEGACY_FILES[1])).unwrap(),b);
        drop(store);
        let store = Store::open(&dir).unwrap();
        assert_eq!(store.recent_matches(20).unwrap().len(),3);
        assert_eq!(store.user_by_id("alice-id").unwrap().points,80);
        assert_eq!(backups(&dir).len(),1);
        drop(store);
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn migration_failure_rolls_back_schema_and_import_and_can_retry() {
        let dir = temp_dir("migration-fail");
        legacy_db(&dir);
        let good = rec(1000,GameKind::Gomoku,&["Alice","Bob"],&[30,10]);
        let impossible = rec(u64::MAX,GameKind::Gomoku,&["Alice","Bob"],&[30,10]);
        write_legacy(&dir,LEGACY_FILES[1],&[good.clone(),impossible],"");
        assert!(Store::open(&dir).is_err());
        let db = Connection::open(dir.join("party.db")).unwrap();
        assert_eq!(db.query_row("SELECT count(*) FROM sqlite_master WHERE name IN ('matches','match_players','schema_migrations')",[],|r|r.get::<_,i64>(0)).unwrap(),0);
        assert_eq!(db.query_row("SELECT points FROM users WHERE id='alice-id'",[],|r|r.get::<_,i64>(0)).unwrap(),80);
        drop(db);
        write_legacy(&dir,LEGACY_FILES[1],&[good],"");
        let store = Store::open(&dir).unwrap();
        assert_eq!(store.recent_matches(10).unwrap().len(),1);
        assert_eq!(store.user_by_id("alice-id").unwrap().points,80);
        drop(store);
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn settlement_atomic_failure_retry_duplicate_and_reopen() {
        let dir = temp_dir("atomic");
        let store = Store::open(&dir).unwrap();
        let a = store.login_nickname("Alice",1).unwrap();
        let b = store.login_nickname("Bob",2).unwrap();
        assert_eq!(store.login_nickname("alice",3).unwrap().id,a.id);
        let ids = vec![a.id.clone(),b.id.clone()];
        let record = rec(1000,GameKind::Gomoku,&["Alice","Bob"],&[30,10]);
        let db = store.db.lock().unwrap();
        db.execute_batch("CREATE TRIGGER injected_failure BEFORE UPDATE OF points ON users
            WHEN OLD.nickname='Bob' BEGIN SELECT RAISE(ABORT,'injected failure'); END;").unwrap();
        drop(db);
        assert!(store.settle_match("match:one",&record,&ids).is_err());
        assert!(store.recent_matches(10).unwrap().is_empty());
        assert_eq!(store.user_by_id(&a.id).unwrap().points,0);
        assert_eq!(store.user_by_id(&b.id).unwrap().points,0);
        let db = store.db.lock().unwrap();
        assert_eq!(db.query_row("SELECT count(*) FROM match_players",[],|r|r.get::<_,i64>(0)).unwrap(),0);
        db.execute_batch("DROP TRIGGER injected_failure;").unwrap();
        drop(db);
        let totals=store.settle_match("match:one",&record,&ids).unwrap();
        assert_eq!(totals[&a.id],30);
        assert_eq!(totals[&b.id],10);
        assert_eq!(store.settle_match("match:one",&record,&ids).unwrap(),totals);
        let conflict=rec(1000,GameKind::Tank,&["Alice","Bob"],&[30,10]);
        assert!(store.settle_match("match:one",&conflict,&ids).is_err());
        assert!(store.settle_match("match:one",&record,&[b.id.clone(),a.id.clone()]).is_err());
        assert!(store.settle_match("match:missing",&record,&[a.id.clone(),"missing".into()]).is_err());
        assert_eq!(store.user_by_id(&a.id).unwrap().points,30);
        assert_eq!(store.recent_matches(10).unwrap().len(),1);
        // 相同内容但不同结算键是不同对局，不能因内容相似而去重。
        store.settle_match("match:two",&record,&ids).unwrap();
        assert_eq!(store.settle_match("match:one",&record,&ids).unwrap()[&a.id],60);
        assert_eq!(store.leaderboard(10).unwrap()[0],LeaderboardEntry{nickname:"Alice".into(),points:60});
        assert!(!dir.join("matches.jsonl").exists(),"新战绩只写 SQLite");
        assert!(backups(&dir).is_empty(),"新数据目录不需要旧版备份");
        drop(store);
        let store=Store::open(&dir).unwrap();
        assert_eq!(store.user_by_token(&a.token).unwrap().points,60);
        assert_eq!(store.matches_for("alice",20).unwrap().len(),2);
        assert_eq!(store.settle_match("match:one",&record,&ids).unwrap()[&a.id],60);
        assert_eq!(store.recent_matches(20).unwrap().len(),2);
        drop(store);
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn optional_pin_protects_legacy_user_and_revokes_tokens_persistently(){
        let dir=temp_dir("pin-legacy");
        legacy_db(&dir);
        let store=Store::open(&dir).unwrap();
        let first=store.login_nickname("alice",1000).unwrap();
        assert_eq!(first.id,"alice-id");
        assert_eq!(first.points,80);
        assert!(!first.pin_enabled);
        assert!(matches!(store.set_account_pin("not-a-token",None,Some("48392175"),false,1000),Err(AuthError::InvalidToken)));
        let protected=store.set_account_pin(&first.token,None,Some("48392175"),false,1000).unwrap();
        assert!(protected.pin_enabled);
        assert_eq!(protected.id,first.id);
        assert_eq!(protected.points,80);
        assert_ne!(protected.token,first.token);
        assert!(!store.is_epoch_current(&first.id,first.auth_epoch));
        assert!(store.is_epoch_current(&first.id,protected.auth_epoch));
        assert!(store.user_by_token(&first.token).is_none());
        assert!(matches!(store.login_nickname("ALICE",1001),Err(AuthError::PinRequired)));
        assert_eq!(store.user_by_token(&protected.token).unwrap().points,80);
        let db=store.db.lock().unwrap();
        let hash:String=db.query_row("SELECT pin_hash FROM account_security WHERE user_id='alice-id'",[],|r|r.get(0)).unwrap();
        assert!(hash.starts_with("$argon2id$")&&!hash.contains("48392175"));
        drop(db);
        // Cannot disable by accidentally omitting the new PIN.
        assert!(matches!(store.set_account_pin(&protected.token,Some("48392175"),None,false,1002),Err(AuthError::InvalidPin)));
        assert!(matches!(store.set_account_pin(&protected.token,None,None,true,1002),Err(AuthError::PinRequired)));
        assert!(matches!(store.login_with_pin("Alice","48392176",1003),Err(AuthError::BadPin)));
        assert_eq!(store.login_with_pin("alice","48392175",1004).unwrap().token,protected.token);
        // Attempts are stored across processes/restarts and across connections.
        for i in 0..4{
            assert!(matches!(store.login_with_pin("Alice","48392176",2000+i),Err(AuthError::BadPin)));
        }
        drop(store);
        let store=Store::open(&dir).unwrap();
        assert!(matches!(store.login_with_pin("Alice","48392176",2004),Err(AuthError::Locked)));
        assert!(matches!(store.login_with_pin("Alice","48392175",2005),Err(AuthError::Locked)));
        assert!(store.user_by_token(&protected.token).is_some(),"已授权设备仍可正常游戏");
        let now=2004+auth::LOCK_MS+1;
        let changed=store.set_account_pin(&protected.token,Some("48392175"),Some("73928164"),false,now).unwrap();
        assert_ne!(changed.token,protected.token);
        assert!(store.user_by_token(&protected.token).is_none());
        assert!(matches!(store.login_with_pin("Alice","48392175",now+1),Err(AuthError::BadPin)));
        assert_eq!(store.login_with_pin("Alice","73928164",now+2).unwrap().token,changed.token);
        let removed=store.set_account_pin(&changed.token,Some("73928164"),None,true,now+3).unwrap();
        assert!(!removed.pin_enabled);
        assert_eq!(store.login_nickname("ALICE",now+4).unwrap().token,removed.token);
        assert_eq!(store.user_by_id("alice-id").unwrap().points,80);
        assert_eq!(store.user_by_id("bob-id").unwrap().points,40);
        drop(store);
        let reopened=Store::open(&dir).unwrap();
        assert!(!reopened.user_by_id("alice-id").unwrap().pin_enabled);
        assert!(reopened.is_epoch_current("alice-id",removed.auth_epoch));
        assert_eq!(reopened.login_nickname("Alice",now+5).unwrap().token,removed.token);
        drop(reopened);
        let _=fs::remove_dir_all(dir);
    }

    #[test]
    fn profile_counts_game_specific_results_and_missing_legacy_fields() {
        use protocol::PersonalOutcome::*;
        let dir=temp_dir("profile-legacy");
        legacy_db(&dir);
        let gm=rec(1,GameKind::Gomoku,&["Alice","Bob"],&[30,10]);
        let mut tk=rec(2,GameKind::Tank,&["Alice","Bob"],&[15,15]);
        tk.winner=None;
        let mut dg=rec(3,GameKind::DrawGuess,&["Alice","Bob"],&[30,30]);
        dg.winner=Some("Bob".into());
        let mut uc=rec(4,GameKind::Undercover,&["Alice","Bob"],&[30,10]);
        uc.winner=None;uc.winner_label=Some("平民阵营".into());
        let mut unknown=uc.clone(); unknown.ts=5; unknown.points.clear();
        write_legacy(&dir,LEGACY_FILES[0],&[gm,tk,dg], "");
        write_legacy(&dir,LEGACY_FILES[1],&[uc,unknown], "");
        let store=Store::open(&dir).unwrap();
        let a=store.player_archive("alice",None,0).unwrap();
        assert_eq!(a.profile.account_points,Some(80));
        assert_eq!(a.profile.games[0].wins,1);
        assert_eq!(a.profile.games[1].wins,1,"并列第一不能只看 winner");
        assert_eq!(a.profile.games[2].draws,1);
        assert_eq!(a.profile.games[3].wins,1);
        assert_eq!(a.profile.games[3].unknown,1);
        assert_eq!(a.profile.games[3].missing_points,1);
        assert_eq!(a.profile.games.iter().map(|g|g.recorded_points).sum::<i64>(),105);
        assert_eq!(a.results.iter().map(|s|s.outcome).collect::<Vec<_>>(),[Unknown,Win,Win,Draw,Win]);
        let b=store.player_archive("Bob",Some(GameKind::Undercover),0).unwrap();
        assert_eq!(b.results.iter().map(|s|s.outcome).collect::<Vec<_>>(),[Unknown,Loss]);
        let anon=store.player_archive("不存在",None,0).unwrap();
        assert_eq!(anon.profile.account_points,None);
        assert!(anon.profile.games.iter().all(|g|g.played==0));
        let payload=serde_json::to_string(&a.profile).unwrap();
        assert!(!payload.contains("alice-token")&&!payload.contains("alice-id"));
        drop(store);
        let _=fs::remove_dir_all(dir);
    }

    #[test]
    fn personal_history_searches_all_matches_not_only_global_recent_200() {
        let dir=temp_dir("full-history");
        let store=Store::open(&dir).unwrap();
        let a=store.login_nickname("Alice",1).unwrap();
        let b=store.login_nickname("Bob",1).unwrap();
        let rare=store.login_nickname("Rare",1).unwrap();
        store.settle_match("match:rare",&rec(1,GameKind::Tank,&["Rare"],&[5]),&[rare.id.clone()]).unwrap();
        for i in 2..=222 {
            store.settle_match(&format!("match:{i}"),&rec(i,GameKind::Gomoku,&["Alice","Bob"],&[1,1]),&[a.id.clone(),b.id.clone()]).unwrap();
        }
        assert_eq!(store.recent_matches(250).unwrap().len(),222);
        assert_eq!(store.recent_matches(20).unwrap()[0].ts,222);
        assert_eq!(store.matches_for("rare",20).unwrap()[0].ts,1);
        assert_eq!(store.matches_for("alice",20).unwrap().len(),20);
        assert_eq!(store.user_by_id(&a.id).unwrap().points,221);
        let first=store.player_archive("alice",Some(GameKind::Gomoku),0).unwrap();
        assert_eq!(first.profile.nickname,"Alice");
        assert_eq!(first.profile.account_points,Some(221));
        assert_eq!(first.profile.games[0].played,221);
        assert_eq!(first.profile.games[0].wins,221);
        assert_eq!(first.matches.len(),20);
        assert!(first.has_more);
        assert_eq!(first.matches[0].ts,222);
        let second=store.player_archive("Alice",Some(GameKind::Gomoku),1).unwrap();
        assert_eq!(second.matches[0].ts,202);
        assert_eq!(second.profile.games[0].played,221,"统计不受当前分页影响");
        let last=store.player_archive("Alice",Some(GameKind::Gomoku),11).unwrap();
        assert_eq!(last.matches.len(),1);
        assert!(!last.has_more);
        let empty=store.player_archive("Alice",Some(GameKind::Tank),0).unwrap();
        assert!(empty.matches.is_empty());
        assert_eq!(empty.profile.games[0].played,221);
        let rare=store.player_archive("rare",None,0).unwrap();
        assert_eq!(rare.profile.games[2].played,1);
        assert_eq!(rare.matches[0].ts,1);
        drop(store);
        let _=fs::remove_dir_all(dir);
    }
}
