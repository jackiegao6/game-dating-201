//! 房间：玩家座位、连接句柄、日志、广播与视图裁剪。

use std::collections::VecDeque;
use std::time::Instant;

use engine::Game;
use protocol::*;
use tokio::sync::mpsc;

/// 发往连接写循环的消息（或要求关闭）。
#[derive(Debug, Clone)]
pub enum OutMsg {
    Msg(ServerMsg),
    Close,
}

#[derive(Debug, Clone)]
pub struct Outbox(pub mpsc::Sender<OutMsg>);

impl Outbox {
    pub fn send(&self, msg: ServerMsg) {
        let _ = self.0.try_send(OutMsg::Msg(msg));
    }
    pub fn close(&self) {
        let _ = self.0.try_send(OutMsg::Close);
    }
}

#[derive(Debug, Clone)]
pub struct Conn {
    pub id: u64,
    pub out: Outbox,
}

pub struct PlayerSlot {
    pub id: PlayerId,
    pub name: String,
    pub token: String,
    pub conn: Option<Conn>,
    pub offline_since: Option<Instant>,
}

impl PlayerSlot {
    pub fn online(&self) -> bool {
        self.conn.is_some()
    }
}

pub struct Room {
    pub id: String,
    pub host: PlayerId,
    pub players: Vec<PlayerSlot>,
    pub game: Box<dyn Game>,
    pub log: VecDeque<LogEntry>,
    pub next_pid: u32,
    pub last_active: Instant,
    /// 房间密码（None = 公开房间）。
    pub password: Option<String>,
}

const MAX_LOG: usize = 40;

impl Room {
    pub fn new(id: String, game: Box<dyn Game>) -> Self {
        Self {
            id,
            host: String::new(),
            players: Vec::new(),
            game,
            log: VecDeque::new(),
            next_pid: 1,
            last_active: Instant::now(),
            password: None,
        }
    }

    /// 公开房间列表里的一行摘要。
    pub fn summary(&self) -> RoomSummary {
        RoomSummary {
            room: self.id.clone(),
            game_kind: self.kind(),
            host: self.slot(&self.host).map(|p| p.name.clone()).unwrap_or_default(),
            players: self.players.len(),
            max_players: self.kind().max_players(),
            phase: self.game.phase_label().to_string(),
            locked: self.password.is_some(),
        }
    }

    pub fn kind(&self) -> GameKind {
        self.game.kind()
    }

    pub fn seats(&self) -> Vec<PlayerId> {
        self.players.iter().map(|p| p.id.clone()).collect()
    }

    pub fn player_views(&self) -> Vec<PlayerView> {
        self.players
            .iter()
            .map(|p| PlayerView {
                id: p.id.clone(),
                name: p.name.clone(),
                online: p.online(),
                is_host: p.id == self.host,
            })
            .collect()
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

    /// 追加日志：把状态机输出中的 `@p1` 替换成昵称，保留最近 MAX_LOG 条。
    pub fn push_log(&mut self, text: impl Into<String>, now_ms: u64) {
        let raw = text.into();
        let views = self.player_views();
        let rendered = engine::render_log(&raw, &views);
        self.log.push_back(LogEntry { ts: now_ms, text: rendered });
        while self.log.len() > MAX_LOG {
            self.log.pop_front();
        }
    }

    pub fn push_logs(&mut self, logs: Vec<String>, now_ms: u64) {
        for l in logs {
            self.push_log(l, now_ms);
        }
    }

    pub fn state_for(&self, pid: &str, now_ms: u64) -> RoomView {
        RoomView {
            room: self.id.clone(),
            host: self.host.clone(),
            you: pid.to_string(),
            players: self.player_views(),
            game_kind: self.kind(),
            game: self.game.view_for(&self.seats(), &self.host, &pid.to_string()),
            log: self.log.iter().cloned().collect(),
            now_ms,
        }
    }

    /// 对每个在线玩家发送按人裁剪的全量快照。必须在持有房间锁时调用（只用 try_send）。
    /// 队列已满（慢客户端）或已关闭的连接直接被踢下线：丢弃连接句柄并标记离线，
    /// 由客户端自动重连带 token 恢复后拿最新全量快照，避免状态永久落后。
    pub fn broadcast(&mut self, now_ms: u64) {
        let mut kicked = Vec::new();
        for i in 0..self.players.len() {
            let Some(conn) = self.players[i].conn.as_ref() else { continue };
            let pid = self.players[i].id.clone();
            let state = self.state_for(&pid, now_ms);
            if conn.out.0.try_send(OutMsg::Msg(ServerMsg::RoomState { state })).is_err() {
                kicked.push(i);
            }
        }
        for i in kicked.into_iter().rev() {
            self.players[i].conn = None;
            self.players[i].offline_since = Some(Instant::now());
        }
    }

    /// 发送给除 `except` 之外的所有在线玩家（画笔增量用）。
    ///
    /// 和 `broadcast` 同一套策略：慢客户端（队列满）或已断开的连接不静默丢弃增量——
    /// 直接踢下线，它重连后会拿到带完整 `strokes` 的全量快照，不会永久少一笔。
    /// 返回被踢下线的玩家人数。
    pub fn send_others(&mut self, except: &str, msg: ServerMsg) -> usize {
        let mut kicked = Vec::new();
        for i in 0..self.players.len() {
            if self.players[i].id == except {
                continue;
            }
            let Some(conn) = self.players[i].conn.as_ref() else { continue };
            if conn.out.0.try_send(OutMsg::Msg(msg.clone())).is_err() {
                kicked.push(i);
            }
        }
        let n = kicked.len();
        for i in kicked.into_iter().rev() {
            self.players[i].conn = None;
            self.players[i].offline_since = Some(Instant::now());
        }
        n
    }

    pub fn has_online(&self) -> bool {
        self.players.iter().any(|p| p.online())
    }

    /// 房主离开或正离线时，把房主移交给下一个在线玩家（找不到则给第一个玩家）。
    pub fn ensure_host(&mut self, now_ms: u64) {
        let host_ok = self.slot(&self.host).is_some();
        let host_online = self.slot(&self.host).map(|s| s.online()).unwrap_or(false);
        if host_ok && host_online {
            return;
        }
        // 房主仍然存在但离线：只在没有在线成员时才换（避免掉线就丢房主）
        if host_ok && self.has_online() {
            return;
        }
        let next = self
            .players
            .iter()
            .find(|p| p.online())
            .or_else(|| self.players.first())
            .map(|p| p.id.clone());
        if let Some(next) = next {
            if next != self.host {
                let old = self.host.clone();
                self.host = next.clone();
                if !old.is_empty() {
                    self.push_log(format!("房主变更为 @{next}"), now_ms);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use engine::gomoku::Gomoku;
    use protocol::DrawEvent;
    use tokio::sync::mpsc;

    /// 造一个座位；返回额外持有的发送端（用于抢先塞满队列）与接收端。
    fn seat(id: &str, cap: usize) -> (PlayerSlot, mpsc::Sender<OutMsg>, mpsc::Receiver<OutMsg>) {
        let (tx, rx) = mpsc::channel::<OutMsg>(cap);
        let slot = PlayerSlot {
            id: id.to_string(),
            name: id.to_string(),
            token: format!("tok-{id}"),
            conn: Some(Conn { id: 1, out: Outbox(tx.clone()) }),
            offline_since: None,
        };
        (slot, tx, rx)
    }

    #[tokio::test]
    async fn draw_increment_kicks_full_client_and_still_delivers_to_fast_client() {
        let mut room = Room::new("TEST01".to_string(), Box::new(Gomoku::new()));
        let (slow, slow_tx, _slow_rx) = seat("p1", 1);
        slow_tx.try_send(OutMsg::Close).unwrap(); // 队列容量 1，已满
        let (fast, _fast_tx, mut fast_rx) = seat("p2", 8);
        let (drawer, _drawer_tx, mut drawer_rx) = seat("p3", 8);
        room.players.push(slow);
        room.players.push(fast);
        room.players.push(drawer);

        let event = DrawEvent { clear: false, undo: false, stroke: None };
        let kicked = room.send_others("p3", ServerMsg::Draw { event });
        assert_eq!(kicked, 1, "只有队列满的慢客户端被踢");

        let p1 = room.slot("p1").unwrap();
        assert!(p1.conn.is_none(), "满队列连接被移除");
        assert!(p1.offline_since.is_some(), "被踢玩家标记离线时间，供重连窗口计算");

        assert!(room.slot("p2").unwrap().conn.is_some(), "正常客户端保持在线");
        match fast_rx.try_recv() {
            Ok(OutMsg::Msg(ServerMsg::Draw { .. })) => {}
            other => panic!("快客户端应收到画笔增量，实际: {other:?}"),
        }
        // 画手本人不收自己的增量
        assert!(drawer_rx.try_recv().is_err(), "画手不应收到自己的 draw");
        assert!(room.slot("p3").unwrap().conn.is_some());
    }

    #[tokio::test]
    async fn broadcast_kicks_slow_client_without_blocking_others() {
        let mut room = Room::new("TEST02".to_string(), Box::new(Gomoku::new()));
        let (slow, slow_tx, _slow_rx) = seat("p1", 1);
        slow_tx.try_send(OutMsg::Close).unwrap();
        let (fast, _fast_tx, mut fast_rx) = seat("p2", 4);
        room.players.push(slow);
        room.players.push(fast);
        room.host = "p1".to_string();

        room.broadcast(1_234);
        assert!(room.slot("p1").unwrap().conn.is_none(), "慢客户端被踢");
        match fast_rx.try_recv() {
            Ok(OutMsg::Msg(ServerMsg::RoomState { state })) => {
                assert_eq!(state.room, "TEST02");
                assert_eq!(state.now_ms, 1_234);
            }
            other => panic!("正常客户端应收到全量快照，实际: {other:?}"),
        }
        // 已被踢的玩家不再参与后续广播
        room.broadcast(2_000);
        assert!(fast_rx.try_recv().is_ok());
        assert!(fast_rx.try_recv().is_err());
    }
}
