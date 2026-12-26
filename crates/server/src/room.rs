//! 房间核心状态：玩家座位、连接句柄以及共享 Room 聚合。
//! 管理、结算、视图和投递各自实现 Room 的方法，不复制房间状态。

mod delivery;
mod management;
mod party;
mod runtime;
mod settlement;
mod views;
#[cfg(test)]
mod tests;

use std::collections::VecDeque;
use std::sync::Arc;
use std::time::Instant;

use engine::Game;
use protocol::{GameKind, LogEntry, MatchRecord, PlayerId, ReplayName, ServerMsg};
use tokio::sync::mpsc;

use crate::store::Store;

/// 发往连接写循环的消息（或要求关闭）。
#[derive(Debug, Clone)]
pub enum OutMsg {
    Msg(ServerMsg),
    /// An already encoded public realtime frame; Utf8Bytes clones share the allocation.
    Realtime(axum::extract::ws::Utf8Bytes),
    /// 服务端主动关闭连接，附带 WebSocket 关闭码（4001 = 同一账号在另一个标签页打开了该房间，被顶替）。
    Close(u16),
}

#[derive(Debug, Clone)]
pub struct Outbox(pub mpsc::Sender<OutMsg>);

impl Outbox {
    pub fn send(&self, msg: ServerMsg) {
        let _ = self.0.try_send(OutMsg::Msg(msg));
    }
    pub fn close(&self, code: u16) {
        let _ = self.0.try_send(OutMsg::Close(code));
    }
}

#[derive(Debug, Clone)]
pub struct Conn {
    pub id: u64,
    pub out: Outbox,
    /// 该连接本地画布已同步到的笔画版本；None = 尚未同步过（下一次快照必须带完整 strokes）。
    pub synced_strokes_rev: Option<u64>,
}

pub struct PlayerSlot {
    pub id: PlayerId,
    pub name: String,
    pub token: String,
    /// 绑定的用户 id（SQLite `users.id`）；积分按用户账户累计，跨游戏共用。
    pub user_id: String,
    /// 用户 PIN 变更时递增，旧连接不能继续发送游戏操作或收取私密快照。
    pub auth_epoch:u64,
    /// 用户当前累计积分（房间内展示；结算时与数据库同步）。
    pub points: i64,
    pub ready: bool,
    pub conn: Option<Conn>,
    pub offline_since: Option<Instant>,
}

/// 刚离开房间的玩家（结算时可能需要其昵称与用户 id，如五子棋离开判负）。
#[derive(Debug, Clone)]
pub struct RemovedPlayer {
    pub id: PlayerId,
    pub name: String,
    pub user_id: String,
}

impl PlayerSlot {
    pub fn online(&self) -> bool {
        self.conn.is_some()
    }
}

struct PendingSettlement {
    id: String,
    record: MatchRecord,
    player_ids: Vec<PlayerId>,
    user_ids: Vec<String>,
}

pub struct Room {
    pub id: String,
    pub host: PlayerId,
    pub players: Vec<PlayerSlot>,
    pub game: Box<dyn Game>,
    realtime_state_dirty: bool,
    pub wait_ready: bool,
    pub host_grace_secs: u64,
    pub host_grace_max_secs: u64,
    pub log: VecDeque<LogEntry>,
    pub next_pid: u32,
    pub last_active: Instant,
    /// 房间密码（None = 公开房间）。
    pub password: Option<String>,
    /// 用户/积分/战绩存储（None 仅用于不涉及持久化的单元测试）。
    pub store: Option<Arc<Store>>,
    /// 最近被移出房间的玩家（最多 8 个），供结算时补全昵称/用户。
    pub recent_removed: Vec<RemovedPlayer>,
    /// 谁是卧底开局的公开昵称快照，结算后用于离场玩家复盘。
    replay_names: Vec<ReplayName>,
    party: Option<party::PartySeries>,
    pending_settlements: VecDeque<PendingSettlement>,
    last_settlement_failure: Option<Instant>,
}

/// 房主短暂掉线时保留管理权，超出此时间后让在线好友接管。
pub const DEFAULT_HOST_GRACE_SECS: u64 = 60;
const MAX_HOST_GRACE_SECS: u64 = 120;

impl Room {
    pub fn new(id: String, game: Box<dyn Game>) -> Self {
        Self {
            id,
            host: String::new(),
            players: Vec::new(),
            game,
            realtime_state_dirty: false,
            wait_ready: false,
            host_grace_secs: DEFAULT_HOST_GRACE_SECS,
            host_grace_max_secs: MAX_HOST_GRACE_SECS,
            log: VecDeque::new(),
            next_pid: 1,
            last_active: Instant::now(),
            password: None,
            store: None,
            recent_removed: Vec::new(),
            replay_names: Vec::new(),
            party:None,
            pending_settlements: VecDeque::new(),
            last_settlement_failure: None,
        }
    }

    /// 带持久化存储的房间（正常服务路径都用这个）。
    pub fn with_store(id: String, game: Box<dyn Game>, store: Arc<Store>) -> Self {
        let mut r = Self::new(id, game);
        r.store = Some(store);
        r
    }

    pub fn kind(&self) -> GameKind {
        self.game.kind()
    }

    pub fn seats(&self) -> Vec<PlayerId> {
        self.players.iter().map(|p| p.id.clone()).collect()
    }

    pub fn name_of(&self, id: &str) -> Option<&str> {
        self.players.iter().find(|p| p.id == id).map(|p| p.name.as_str())
    }

    pub fn slot(&self, id: &str) -> Option<&PlayerSlot> {
        self.players.iter().find(|p| p.id == id)
    }

    pub fn slot_mut(&mut self, id: &str) -> Option<&mut PlayerSlot> {
        self.players.iter_mut().find(|p| p.id == id)
    }

    pub fn has_online(&self) -> bool {
        self.players.iter().any(|p| p.online())
    }
}
