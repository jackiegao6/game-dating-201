//! 房间：玩家座位、连接句柄、日志、广播与视图裁剪。

use std::collections::VecDeque;
use std::sync::Arc;
use std::time::{Duration, Instant};

use engine::{Game, GameError, MatchOutcome};
use protocol::*;
use tokio::sync::mpsc;

use crate::store::Store;

/// 发往连接写循环的消息（或要求关闭）。
#[derive(Debug, Clone)]
pub enum OutMsg {
    Msg(ServerMsg),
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

pub struct Room {
    pub id: String,
    pub host: PlayerId,
    pub players: Vec<PlayerSlot>,
    pub game: Box<dyn Game>,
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
}

const MAX_LOG: usize = 40;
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
        }
    }

    /// 带持久化存储的房间（正常服务路径都用这个）。
    pub fn with_store(id: String, game: Box<dyn Game>, store: Arc<Store>) -> Self {
        let mut r = Self::new(id, game);
        r.store = Some(store);
        r
    }

    /// 公开房间列表里的一行摘要。
    pub fn summary(&self) -> RoomSummary {
        RoomSummary {
            room: self.id.clone(),
            game_kind: self.kind(),
            host: self.slot(&self.host).map(|p| p.name.clone()).unwrap_or_default(),
            players: self.players.len(),
            online_players: self.players.iter().filter(|p| p.online()).count(),
            readiness: self.readiness(),
            max_players: self.kind().max_players(),
            phase: self.game.phase_label().to_string(),
            locked: self.password.is_some(),
        }
    }

    fn can_manage_room(&self, actor: &str) -> bool {
        actor == self.host && self.slot(actor).is_some_and(|p| p.online())
            && matches!(self.game.phase_label(), "waiting" | "ended")
    }

    fn require_idle_host(&self, actor: &str) -> Result<(), GameError> {
        if actor != self.host || !self.slot(actor).is_some_and(|p| p.online()) {
            return Err(GameError::new("not_host", "只有在线房主可以管理房间"));
        }
        if !matches!(self.game.phase_label(), "waiting" | "ended") {
            return Err(GameError::new("wrong_phase", "请在等待或结算阶段管理房间"));
        }
        Ok(())
    }

    pub fn transfer_host(&mut self, actor: &str, target: &str, now: u64) -> Result<(), GameError> {
        self.require_idle_host(actor)?;
        if actor == target {
            return Err(GameError::new("same_host", "当前已经是房主"));
        }
        if !self.slot(target).is_some_and(|p| p.online()) {
            return Err(GameError::new("target_offline", "请选择一位在线玩家"));
        }
        self.host = target.to_string();
        self.push_log(format!("@{actor} 将房主移交给 @{target}"), now);
        self.last_active = Instant::now();
        Ok(())
    }

    pub fn remove_offline(&mut self, actor: &str, target: &str, now: u64) -> Result<(), GameError> {
        self.require_idle_host(actor)?;
        let Some(slot) = self.slot(target) else {
            return Err(GameError::new("player_not_found", "该座位已不存在"));
        };
        if slot.online() || target == self.host {
            return Err(GameError::new("target_online", "只能移除离线玩家的座位"));
        }
        // 五子棋结算后移除棋手不能意外开新局。
        self.game.require_manual_start();
        self.push_log(format!("房主释放了 @{target} 的离线座位"), now);
        crate::state::remove_player(self, target, now);
        self.last_active = Instant::now();
        Ok(())
    }

    pub fn set_ready_gate(&mut self, actor: &str, wait_ready: bool, now: u64) -> Result<(), GameError> {
        self.require_idle_host(actor)?;
        if self.wait_ready == wait_ready { return Ok(()); }
        self.wait_ready = wait_ready;
        self.clear_ready();
        self.game.require_manual_start();
        self.push_log(if wait_ready { "房主开启全员准备后开局，准备状态已重置" }
            else { "房主关闭全员准备限制，准备状态已重置" }, now);
        self.last_active = Instant::now();
        Ok(())
    }

    /// 宽限期不能超过服务端保留席位的时间；由房主在本房间内调整。
    pub fn configure_host_grace_limit(&mut self, offline_keep_secs: u64) {
        self.host_grace_max_secs = MAX_HOST_GRACE_SECS.min(offline_keep_secs);
        self.host_grace_secs = DEFAULT_HOST_GRACE_SECS.min(self.host_grace_max_secs);
    }

    pub fn set_host_grace(&mut self, actor: &str, secs: u64, now: u64) -> Result<(), GameError> {
        self.require_idle_host(actor)?;
        if secs < 30.min(self.host_grace_max_secs) || secs > self.host_grace_max_secs {
            return Err(GameError::new("bad_host_grace", "房主掉线宽限期超出可选范围"));
        }
        if self.host_grace_secs == secs { return Ok(()); }
        self.host_grace_secs = secs;
        self.push_log(format!("房主将掉线移交宽限期设置为 {secs} 秒"), now);
        self.last_active = Instant::now();
        Ok(())
    }

    /// 离线超时仍保留原玩家的座位/凭证，仅把管理权交给在线好友。
    pub fn transfer_offline_host(&mut self, now: u64) -> bool {
        let expired = self.slot(&self.host).is_some_and(|p|
            !p.online() && p.offline_since.is_some_and(|t| t.elapsed() >= Duration::from_secs(self.host_grace_secs)));
        if !expired { return false; }
        let Some(next) = self.players.iter().find(|p| p.online()).map(|p| p.id.clone()) else { return false };
        self.host = next.clone();
        self.push_log(format!("原房主长时间离线，房主自动移交给 @{next}"), now);
        true
    }

    fn switch_options(&self, actor: &str) -> Vec<SwitchGameOption> {
        if !self.can_manage_room(actor) {
            return Vec::new();
        }
        GameKind::ALL.iter().copied().filter(|g| *g != self.kind()).map(|game_kind| SwitchGameOption {
            game_kind,
            min_players: game_kind.min_players(),
            max_players: game_kind.max_players(),
        }).collect()
    }

    /// 仅替换游戏状态机；保留房间码、密码、房主、座位、连接凭证、聊天及积分。
    pub fn switch_game(&mut self, actor: &str, from: GameKind, replacement: Box<dyn Game>, now: u64) -> Result<(), GameError> {
        if actor != self.host {
            return Err(GameError::new("not_host", "只有房主可以切换游戏"));
        }
        if !self.can_manage_room(actor) {
            return Err(GameError::new("wrong_phase", "请等本局结束后再切换游戏"));
        }
        let old = self.kind();
        let next = replacement.kind();
        if from != old {
            return Err(GameError::new("stale_game", "房间游戏已变更，请重新选择"));
        }
        if next == old {
            return Err(GameError::new("same_game", "当前已经是这个游戏"));
        }
        if self.players.len() > next.max_players() {
            return Err(GameError::new("switch_capacity", format!("{} 最多 {} 人，当前有 {} 个座位", next.title(), next.max_players(), self.players.len())));
        }
        // 旧局若有待结算结果，先按旧游戏落账，不能丢弃或记到新游戏。
        self.settle_if_needed(now);
        self.game = replacement;
        self.recent_removed.clear();
        self.replay_names.clear();
        self.clear_ready();
        for p in &mut self.players {
            if let Some(conn) = &mut p.conn {
                conn.synced_strokes_rev = None;
            }
        }
        self.push_log(format!("房主将游戏从 {} 切换为 {}，准备状态已重置", old.title(), next.title()), now);
        let seats = self.seats();
        let logs = self.game.on_seats_changed(&seats, now);
        self.push_logs(logs, now);
        self.last_active = Instant::now();
        Ok(())
    }

    pub fn kind(&self) -> GameKind {
        self.game.kind()
    }

    pub fn seats(&self) -> Vec<PlayerId> {
        self.players.iter().map(|p| p.id.clone()).collect()
    }

    fn ready_seat_count(&self) -> usize {
        if self.kind() == GameKind::Gomoku { self.players.len().min(2) } else { self.players.len() }
    }

    fn ready_open(&self) -> bool {
        match self.game.phase_label() {
            "waiting" => true,
            "ended" => self.kind() != GameKind::Gomoku,
            _ => false,
        }
    }

    pub fn readiness(&self) -> ReadinessView {
        let open = self.ready_open();
        let required = if open { self.ready_seat_count() } else { 0 };
        let ready_count = self.players.iter().take(required).filter(|p| p.online() && p.ready).count();
        let minimum = self.kind().min_players();
        ReadinessView {
            enforced: self.wait_ready,
            open,
            ready_count,
            required,
            minimum,
            all_ready: open && required >= minimum && ready_count == required,
        }
    }

    pub fn clear_ready(&mut self) {
        for p in &mut self.players { p.ready = false; }
    }

    pub fn set_ready(&mut self, pid: &str, ready: bool, now: u64) -> Result<(), GameError> {
        if !self.ready_open() {
            return Err(GameError::new("wrong_phase", "对局中不能更改准备状态"));
        }
        let required = self.ready_seat_count();
        let Some(slot) = self.players.iter_mut().take(required).find(|p| p.id == pid && p.online()) else {
            return Err(GameError::new("spectator", "观战玩家无需准备"));
        };
        if slot.ready != ready {
            slot.ready = ready;
            self.push_log(format!("@{pid} {}", if ready { "已准备" } else { "取消准备" }), now);
        }
        if self.wait_ready && self.kind() == GameKind::Gomoku && self.readiness().all_ready {
            let seats = self.seats();
            let host = self.host.clone();
            let logs = self.game.handle(&seats, &host, &host, GameAction::Start, now)?;
            self.push_logs(logs, now);
            self.clear_ready();
        }
        Ok(())
    }

    pub fn player_views(&self) -> Vec<PlayerView> {
        let ready_seats = if self.ready_open() { self.ready_seat_count() } else { 0 };
        self.players
            .iter()
            .enumerate()
            .map(|(i, p)| PlayerView {
                id: p.id.clone(),
                name: p.name.clone(),
                online: p.online(),
                is_host: p.id == self.host,
                ready: (i < ready_seats).then_some(p.online() && p.ready),
                points: p.points,
            })
            .collect()
    }

    /// 记录刚被移出房间的玩家（结算时补全昵称/用户 id）。
    pub fn note_removed(&mut self, id: &str, name: &str, user_id: &str) {
        self.recent_removed.push(RemovedPlayer {
            id: id.to_string(),
            name: name.to_string(),
            user_id: user_id.to_string(),
        });
        if self.recent_removed.len() > 8 {
            self.recent_removed.remove(0);
        }
    }

    /// 本局刚结束时把引擎的结算结果落账：累加积分（SQLite）、更新玩家积分、写战绩（JSONL）与日志。
    /// 可以安全地重复调用：`take_outcome` 一次性取走，同一局不会重复结算。
    pub fn settle_if_needed(&mut self, now_ms: u64) {
        let Some(outcome) = self.game.take_outcome() else { return };
        self.settle_outcome(outcome, now_ms);
    }

    fn settle_outcome(&mut self, outcome: MatchOutcome, now_ms: u64) {
        struct Pending {
            player: PlayerId,
            name: String,
            user_id: String,
            /// 本局结束时已离开房间（积分仍记到用户账户，但不回填房间座位）
            left: bool,
            delta: i64,
        }
        let mut pending: Vec<Pending> = Vec::new();
        for award in &outcome.awards {
            // 玩家可能已在本局结束时离开房间（如五子棋中途离开判负）：从 recent_removed 里取昵称与用户
            let (name, user_id, left) = if let Some(p) = self.players.iter().find(|p| p.id == award.player) {
                (p.name.clone(), p.user_id.clone(), false)
            } else if let Some(r) = self.recent_removed.iter().find(|r| r.id == award.player) {
                (r.name.clone(), r.user_id.clone(), true)
            } else {
                (award.player.clone(), String::new(), false)
            };
            pending.push(Pending { player: award.player.clone(), name, user_id, left, delta: award.points });
        }
        // 一次事务批量加积分（避免每个玩家一次提交/刷盘），再按返回值回填座位积分
        let updates: Vec<(String, i64)> = pending
            .iter()
            .filter(|p| !p.user_id.is_empty() && p.delta != 0)
            .map(|p| (p.user_id.clone(), p.delta))
            .collect();
        let totals = match &self.store {
            Some(store) if !updates.is_empty() => store.add_points_batch(&updates),
            _ => std::collections::HashMap::new(),
        };
        let mut names: Vec<String> = Vec::new();
        let mut point_rows: Vec<MatchPoint> = Vec::new();
        let mut log_parts: Vec<String> = Vec::new();
        for p in &pending {
            if !p.left {
                if let Some(slot) = self.players.iter_mut().find(|s| s.id == p.player) {
                    slot.points = totals
                        .get(&p.user_id)
                        .copied()
                        .unwrap_or_else(|| slot.points.saturating_add(p.delta));
                }
            }
            names.push(p.name.clone());
            point_rows.push(MatchPoint { name: p.name.clone(), points: p.delta });
            log_parts.push(format!("{} {:+}", p.name, p.delta));
        }
        let winner_name = outcome.winner.as_ref().and_then(|w| {
            self.players
                .iter()
                .find(|p| &p.id == w)
                .map(|p| p.name.clone())
                .or_else(|| self.recent_removed.iter().find(|r| &r.id == w).map(|r| r.name.clone()))
        });
        let record = MatchRecord {
            ts: now_ms,
            game: self.kind(),
            room: self.id.clone(),
            players: names,
            winner: winner_name,
            winner_label: outcome.winner_label.clone(),
            points: point_rows,
            detail: outcome.detail.clone(),
        };
        if let Some(store) = &self.store {
            store.append_match(&record);
        }
        if !log_parts.is_empty() {
            self.push_log(format!("本局积分：{}", log_parts.join("，")), now_ms);
        }
        self.recent_removed.clear();
    }

    pub fn capture_replay_names(&mut self) {
        self.replay_names = self.players.iter().map(|p| ReplayName { player: p.id.clone(), name: p.name.clone() }).collect();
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

    /// 生成给 `pid` 的全量视图。`include_strokes=false` 时使用轻量视图（不克隆/序列化笔画）。
    pub fn state_for(&self, pid: &str, now_ms: u64, include_strokes: bool) -> RoomView {
        let seats = self.seats();
        let game = if include_strokes {
            self.game.view_for(&seats, &self.host, &pid.to_string())
        } else {
            self.game.view_for_light(&seats, &self.host, &pid.to_string())
        };
        RoomView {
            room: self.id.clone(),
            host: self.host.clone(),
            you: pid.to_string(),
            players: self.player_views(),
            readiness: self.readiness(),
            switch_games: self.switch_options(pid),
            can_manage_room: self.can_manage_room(pid),
            host_grace_secs: self.host_grace_secs,
            host_grace_max_secs: self.host_grace_max_secs,
            replay_names: if self.kind() == GameKind::Undercover && self.game.phase_label() == "ended" {
                self.replay_names.clone()
            } else { Vec::new() },
            game_kind: self.kind(),
            game,
            log: self.log.iter().cloned().collect(),
            now_ms,
        }
    }

    /// 对每个在线玩家发送按人裁剪的全量快照。必须在持有房间锁时调用（只用 try_send）。
    /// 队列已满（慢客户端）或已关闭的连接直接被踢下线：丢弃连接句柄并标记离线，
    /// 由客户端自动重连带 token 恢复后拿最新全量快照，避免状态永久落后。
    pub fn broadcast(&mut self, now_ms: u64) {
        if self.game.phase_label() == "playing" { self.clear_ready(); }
        // 先结算刚结束的一局（加积分 / 写战绩 / 写日志），让随后的快照带上最新积分与日志
        self.settle_if_needed(now_ms);
        let rev = self.game.strokes_rev();
        let mut kicked = Vec::new();
        for i in 0..self.players.len() {
            let Some(conn) = self.players[i].conn.as_ref() else { continue };
            // 只有本地画布落后（或新连接从未同步）的收件人，快照里才带完整 strokes；
            // 其余人拿到轻量快照（strokes 为空 + strokes_complete=false），避免每次猜词/聊天重发整幅画。
            let include = conn.synced_strokes_rev != Some(rev);
            let pid = self.players[i].id.clone();
            let state = self.state_for(&pid, now_ms, include);
            if conn.out.0.try_send(OutMsg::Msg(ServerMsg::RoomState { state })).is_err() {
                kicked.push(i);
            } else if include {
                if let Some(c) = self.players[i].conn.as_mut() {
                    c.synced_strokes_rev = Some(rev);
                }
            }
        }
        for i in kicked.into_iter().rev() {
            self.players[i].conn = None;
            self.players[i].ready = false;
            self.players[i].offline_since = Some(Instant::now());
        }
    }

    /// 发送给除 `except` 之外的所有在线玩家（画笔增量用）。
    ///
    /// 和 `broadcast` 同一套策略：慢客户端（队列满）或已断开的连接不静默丢弃增量——
    /// 直接踢下线，它重连后会拿到带完整 `strokes` 的全量快照，不会永久少一笔。
    /// 返回被踢下线的玩家人数。
    pub fn send_others(&mut self, except: &str, msg: ServerMsg) -> usize {
        let rev = self.game.strokes_rev();
        let mut kicked = Vec::new();
        for i in 0..self.players.len() {
            if self.players[i].id == except {
                continue;
            }
            let Some(conn) = self.players[i].conn.as_ref() else { continue };
            if conn.out.0.try_send(OutMsg::Msg(msg.clone())).is_err() {
                kicked.push(i);
            } else if let Some(c) = self.players[i].conn.as_mut() {
                // 增量已送达：对方本地画布已包含这笔，与当前版本一致
                c.synced_strokes_rev = Some(rev);
            }
        }
        let n = kicked.len();
        for i in kicked.into_iter().rev() {
            self.players[i].conn = None;
            self.players[i].ready = false;
            self.players[i].offline_since = Some(Instant::now());
        }
        n
    }

    /// 给房间内所有在线连接发一条实时帧（含观战/已淘汰者）；队列满或断开的连接踢下线。
    /// 返回被踢人数。
    pub fn send_all(&mut self, msg: ServerMsg) -> usize {
        let mut kicked = Vec::new();
        for i in 0..self.players.len() {
            let Some(conn) = self.players[i].conn.as_ref() else { continue };
            if conn.out.0.try_send(OutMsg::Msg(msg.clone())).is_err() {
                kicked.push(i);
            }
        }
        let n = kicked.len();
        for i in kicked.into_iter().rev() {
            self.players[i].conn = None;
            self.players[i].ready = false;
            self.players[i].offline_since = Some(Instant::now());
        }
        n
    }

    /// 标记某玩家连接已同步当前笔画版本（画手本人发出 draw 被接受后，其本地即新版本）。
    pub fn mark_strokes_synced(&mut self, pid: &str) {
        let rev = self.game.strokes_rev();
        if let Some(p) = self.players.iter_mut().find(|p| p.id == pid) {
            if let Some(c) = p.conn.as_mut() {
                c.synced_strokes_rev = Some(rev);
            }
        }
    }

    /// 只给 `pid` 发一份含完整笔画的快照（不广播给其他人），用于 `Sync` 请求
    /// 或画手 draw 被拒后让其本地画布回滚到服务端状态。
    pub fn send_full_state(&mut self, pid: &str, now_ms: u64) {
        let rev = self.game.strokes_rev();
        let state = self.state_for(pid, now_ms, true);
        let Some(slot) = self.players.iter_mut().find(|p| p.id == pid) else { return };
        let Some(conn) = slot.conn.as_ref() else { return };
        if conn.out.0.try_send(OutMsg::Msg(ServerMsg::RoomState { state })).is_ok() {
            if let Some(c) = slot.conn.as_mut() {
                c.synced_strokes_rev = Some(rev);
            }
        } else {
            slot.conn = None;
            slot.ready = false;
            slot.offline_since = Some(Instant::now());
        }
    }

    pub fn has_online(&self) -> bool {
        self.players.iter().any(|p| p.online())
    }

    /// 房主座位已离开时立即移交；短暂离线由定时清扫中的宽限期处理。
    pub fn ensure_host(&mut self, now_ms: u64) {
        if self.slot(&self.host).is_some() { return; }
        let next = self.players.iter().find(|p| p.online())
            .or_else(|| self.players.first()).map(|p| p.id.clone());
        if let Some(next) = next {
            let old = std::mem::replace(&mut self.host, next.clone());
            if !old.is_empty() {
                self.push_log(format!("房主变更为 @{next}"), now_ms);
            }
        } else {
            self.host.clear();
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
            user_id: format!("u-{id}"),
            points: 0,
            ready: false,
            conn: Some(Conn { id: 1, out: Outbox(tx.clone()), synced_strokes_rev: None }),
            offline_since: None,
        };
        (slot, tx, rx)
    }

    #[test]
    fn room_management_permissions_and_offline_seats() {
        let mut room = Room::new("MANAGE".into(), Box::new(engine::tank::TankGame::new(5)));
        let (a, _, _rx1) = seat("p1", 8);
        let (b, _, _rx2) = seat("p2", 8);
        let (c, _, _rx3) = seat("p3", 8);
        room.players.extend([a, b, c]);
        room.host = "p1".into();
        room.set_ready("p1", true, 0).unwrap();
        assert_eq!(room.set_ready_gate("p2", true, 1).unwrap_err().code, "not_host");
        assert_eq!(room.transfer_host("p2", "p3", 1).unwrap_err().code, "not_host");
        assert_eq!(room.remove_offline("p2", "p3", 1).unwrap_err().code, "not_host");
        room.set_ready_gate("p1", true, 2).unwrap();
        assert!(room.wait_ready);
        assert_eq!(room.readiness().ready_count, 0);
        assert_eq!(room.remove_offline("p1", "p2", 3).unwrap_err().code, "target_online");
        room.slot_mut("p3").unwrap().conn = None;
        assert_eq!(room.transfer_host("p1", "p3", 3).unwrap_err().code, "target_offline");
        room.transfer_host("p1", "p2", 4).unwrap();
        assert_eq!(room.host, "p2");
        assert!(room.switch_options("p1").is_empty());
        assert_eq!(room.remove_offline("p1", "p3", 5).unwrap_err().code, "not_host");
        room.remove_offline("p2", "p3", 6).unwrap();
        assert_eq!(room.seats(), vec!["p1", "p2"]);
        assert_eq!(room.summary().online_players, 2);
        room.set_ready_gate("p2", false, 7).unwrap();
        let seats = room.seats();
        room.game.handle(&seats, &"p2".into(), &"p2".into(), GameAction::Start, 8).unwrap();
        assert_eq!(room.transfer_host("p2", "p1", 9).unwrap_err().code, "wrong_phase");
        assert_eq!(room.remove_offline("p2", "p1", 9).unwrap_err().code, "wrong_phase");
        assert_eq!(room.set_ready_gate("p2", true, 9).unwrap_err().code, "wrong_phase");
    }

    #[test]
    fn host_grace_is_room_scoped_and_validated() {
        let mut room = Room::new("MANAGE".into(), Box::new(engine::undercover::Undercover::new(5)));
        let (a, _, _rx1) = seat("p1", 8);
        let (b, _, _rx2) = seat("p2", 8);
        room.players.extend([a, b]);
        room.host = "p1".into();
        assert_eq!(room.set_host_grace("p2", 90, 0).unwrap_err().code, "not_host");
        assert_eq!(room.set_host_grace("p1", 29, 0).unwrap_err().code, "bad_host_grace");
        assert_eq!(room.set_host_grace("p1", 121, 0).unwrap_err().code, "bad_host_grace");
        room.set_host_grace("p1", 90, 0).unwrap();
        assert_eq!(room.state_for("p2", 0, false).host_grace_secs, 90);
        let other = Room::new("OTHER".into(), Box::new(engine::undercover::Undercover::new(5)));
        assert_eq!(other.host_grace_secs, 60);
        room.configure_host_grace_limit(40);
        assert_eq!(room.host_grace_secs, 40);
        assert_eq!(room.set_host_grace("p1", 60, 0).unwrap_err().code, "bad_host_grace");
        room.set_host_grace("p1", 30, 0).unwrap();
        room.slot_mut("p1").unwrap().conn = None;
        room.slot_mut("p1").unwrap().offline_since = Some(Instant::now() - Duration::from_secs(29));
        assert!(!room.transfer_offline_host(0));
        room.slot_mut("p1").unwrap().offline_since = Some(Instant::now() - Duration::from_secs(30));
        room.slot_mut("p2").unwrap().conn = None;
        assert!(!room.transfer_offline_host(0), "没有在线接管者");
    }

    #[test]
    fn host_offline_grace_preserves_seat_and_token() {
        let mut room = Room::new("MANAGE".into(), Box::new(engine::undercover::Undercover::new(5)));
        let (a, _, _rx1) = seat("p1", 8);
        let (b, _, _rx2) = seat("p2", 8);
        room.players.extend([a, b]);
        room.host = "p1".into();
        let p = room.slot_mut("p1").unwrap();
        p.conn = None;
        p.offline_since = Some(Instant::now());
        assert!(!room.transfer_offline_host(0));
        assert_eq!(room.host, "p1");
        assert_eq!(room.host_grace_secs, 60);
        room.slot_mut("p1").unwrap().offline_since = Some(Instant::now() - Duration::from_secs(59));
        assert!(!room.transfer_offline_host(0));
        room.slot_mut("p1").unwrap().offline_since = Some(Instant::now() - Duration::from_secs(60));
        assert!(room.transfer_offline_host(1));
        assert_eq!(room.host, "p2");
        assert_eq!(room.players.len(), 2);
        assert_eq!(room.slot("p1").unwrap().token, "tok-p1");
        assert!(!room.transfer_offline_host(2));
        assert!(room.log.iter().any(|l| l.text.contains("自动移交")));
    }

    #[test]
    fn changing_gomoku_ready_rule_never_accidentally_starts() {
        let mut room = Room::new("MANAGE".into(), Box::new(Gomoku::new()));
        let (a, _, _rx1) = seat("p1", 8);
        room.players.push(a);
        room.host = "p1".into();
        room.set_ready_gate("p1", true, 0).unwrap();
        let (b, _, _rx2) = seat("p2", 8);
        room.players.push(b);
        let seats = room.seats();
        room.game.on_seats_changed(&seats, 1);
        assert_eq!(room.game.phase_label(), "waiting");
        room.set_ready("p1", true, 2).unwrap();
        room.set_ready_gate("p1", false, 3).unwrap();
        assert_eq!(room.readiness().ready_count, 0);
        assert_eq!(room.game.phase_label(), "waiting");
        let GameView::Gomoku(g) = room.game.view_for(&seats, &"p1".into(), &"p1".into()) else { panic!() };
        assert!(g.manual_start);
        room.game.handle(&seats, &"p1".into(), &"p1".into(), GameAction::Start, 4).unwrap();
        assert_eq!(room.game.phase_label(), "playing");
    }

    #[test]
    fn switch_keeps_room_and_seats_and_resets_game_state() {
        let mut room = Room::new("SWITCH".into(), Box::new(engine::undercover::Undercover::new(5)));
        room.host = "p1".into();
        room.password = Some("secret".into());
        room.wait_ready = true;
        let mut receivers = Vec::new();
        for i in 1..=5 {
            let (mut p, _, rx) = seat(&format!("p{i}"), 8);
            p.points = i as i64;
            p.ready = true;
            p.conn.as_mut().unwrap().synced_strokes_rev = Some(0);
            room.players.push(p);
            receivers.push(rx);
        }
        room.push_log("hello table", 0);
        let before = room.seats();
        assert_eq!(room.switch_options("p1").len(), 3);
        assert!(room.switch_options("p2").is_empty());
        let tank = Box::new(engine::tank::TankGame::new(5));
        assert_eq!(room.switch_game("p1", GameKind::Undercover, tank, 1).unwrap_err().code, "switch_capacity");
        let new_dg = || Box::new(engine::draw_guess::DrawGuess::new(5));
        assert_eq!(room.switch_game("p2", GameKind::Undercover, new_dg(), 2).unwrap_err().code, "not_host");
        assert_eq!(room.switch_game("p1", GameKind::Tank, new_dg(), 3).unwrap_err().code, "stale_game");
        room.switch_game("p1", GameKind::Undercover, new_dg(), 4).unwrap();
        assert_eq!(room.kind(), GameKind::DrawGuess);
        assert_eq!(room.id, "SWITCH");
        assert_eq!(room.host, "p1");
        assert_eq!(room.password.as_deref(), Some("secret"));
        assert!(room.wait_ready);
        assert_eq!(room.seats(), before);
        assert_eq!(room.players[1].token, "tok-p2");
        assert_eq!(room.players[1].points, 2);
        assert_eq!(room.readiness().ready_count, 0);
        assert!(room.players.iter().all(|p| p.conn.as_ref().unwrap().synced_strokes_rev.is_none()));
        assert!(room.log.iter().any(|l| l.text == "hello table"));
        assert!(room.log.iter().any(|l| l.text.contains("切换")));
        assert_eq!(room.switch_game("p1", GameKind::DrawGuess, new_dg(), 5).unwrap_err().code, "same_game");
        let seats = room.seats();
        room.game.handle(&seats, &"p1".into(), &"p1".into(), GameAction::Start, 6).unwrap();
        assert!(room.switch_options("p1").is_empty());
        assert_eq!(room.switch_game("p1", GameKind::DrawGuess, Box::new(Gomoku::new()), 7).unwrap_err().code, "wrong_phase");
    }

    #[test]
    fn switch_settles_finished_game_before_replacing_it() {
        let mut room = Room::new("SWITCH".into(), Box::new(Gomoku::new()));
        let (a, _, _rx1) = seat("p1", 8);
        let (b, _, _rx2) = seat("p2", 8);
        room.players.extend([a, b]);
        room.host = "p1".into();
        let seats = room.seats();
        room.game.on_seats_changed(&seats, 0);
        room.game.handle(&seats, &"p1".into(), &"p1".into(), GameAction::Resign, 1).unwrap();
        assert_eq!(room.game.phase_label(), "ended");
        room.switch_game("p1", GameKind::Gomoku, Box::new(engine::draw_guess::DrawGuess::new(5)), 2).unwrap();
        assert_eq!(room.players[0].points, engine::POINTS_LOSE);
        assert_eq!(room.players[1].points, engine::POINTS_WIN);
        room.settle_if_needed(3);
        assert_eq!(room.players[1].points, engine::POINTS_WIN);
    }

    #[test]
    fn ready_gomoku_waits_for_two_and_excludes_spectators() {
        let mut game = Gomoku::new();
        game.set_auto_start(false);
        let mut room = Room::new("READY1".into(), Box::new(game));
        room.wait_ready = true;
        let (a, _, _rx1) = seat("p1", 8);
        let (b, _, _rx2) = seat("p2", 8);
        let (c, _, _rx3) = seat("p3", 8);
        room.players.extend([a, b, c]);
        room.host = "p1".into();
        let seats = room.seats();
        room.game.on_seats_changed(&seats, 0);
        assert_eq!(room.game.phase_label(), "waiting");
        assert_eq!(room.readiness().required, 2);
        assert_eq!(room.player_views()[2].ready, None);
        assert_eq!(room.set_ready("p3", true, 0).unwrap_err().code, "spectator");
        room.set_ready("p1", true, 0).unwrap();
        assert_eq!(room.readiness().ready_count, 1);
        room.set_ready("p1", true, 1).unwrap();
        assert_eq!(room.readiness().ready_count, 1);
        room.set_ready("p1", false, 2).unwrap();
        assert_eq!(room.readiness().ready_count, 0);
        room.set_ready("p2", true, 3).unwrap();
        assert_eq!(room.game.phase_label(), "waiting");
        room.set_ready("p1", true, 4).unwrap();
        assert_eq!(room.game.phase_label(), "playing");
        assert!(!room.readiness().open);
        assert!(room.players.iter().all(|p| !p.ready));
        assert_eq!(room.set_ready("p1", true, 5).unwrap_err().code, "wrong_phase");
    }

    #[test]
    fn readiness_counts_only_online_players_and_clears_for_new_round() {
        let mut room = Room::new("READY2".into(), Box::new(engine::draw_guess::DrawGuess::new(123)));
        let (a, _, _rx1) = seat("p1", 8);
        let (b, _, _rx2) = seat("p2", 8);
        let (c, _, _rx3) = seat("p3", 8);
        room.players.extend([a, b, c]);
        for p in ["p1", "p2", "p3"] {
            room.set_ready(p, true, 0).unwrap();
        }
        assert!(room.readiness().all_ready);
        room.slot_mut("p2").unwrap().conn = None;
        assert!(!room.readiness().all_ready);
        assert_eq!(room.readiness().ready_count, 2);
        assert_eq!(room.player_views()[1].ready, Some(false));
        room.clear_ready();
        assert_eq!(room.readiness().ready_count, 0);
    }

    #[tokio::test]
    async fn draw_increment_kicks_full_client_and_still_delivers_to_fast_client() {
        let mut room = Room::new("TEST01".to_string(), Box::new(Gomoku::new()));
        let (slow, slow_tx, _slow_rx) = seat("p1", 1);
        slow_tx.try_send(OutMsg::Close(1000)).unwrap(); // 队列容量 1，已满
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
        slow_tx.try_send(OutMsg::Close(1000)).unwrap();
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

    #[tokio::test]
    async fn broadcast_sends_full_strokes_only_to_stale_conns() {
        use engine::draw_guess::DrawGuess;
        use protocol::{GameAction, Stroke};

        let mut room = Room::new("DG0001".to_string(), Box::new(DrawGuess::new(42)));
        let (s1, _t1, mut rx1) = seat("p1", 16);
        let (s2, _t2, mut rx2) = seat("p2", 16);
        let (s3, _t3, mut rx3) = seat("p3", 16);
        room.players.extend([s1, s2, s3]);
        room.host = "p1".to_string();
        let seats = room.seats();
        let host = room.host.clone();
        room.game.handle(&seats, &host, &"p1".into(), GameAction::Start, 1_000).unwrap();
        room.game.handle(&seats, &host, &"p1".into(), GameAction::PickWord { index: 0 }, 2_000).unwrap();
        let drain = |rx: &mut mpsc::Receiver<OutMsg>| while rx.try_recv().is_ok() {};
        let expect_draw = |rx: &mut mpsc::Receiver<OutMsg>, full: bool, n: usize, msg: &str| match rx.try_recv() {
            Ok(OutMsg::Msg(ServerMsg::RoomState { state })) => match state.game {
                GameView::DrawGuess(v) => {
                    assert_eq!(v.strokes_complete, full, "{msg}");
                    assert_eq!(v.strokes.len(), n, "{msg}");
                }
                other => panic!("{msg}: 不是你画我猜视图: {other:?}"),
            },
            other => panic!("{msg}: 期望 RoomState，实际 {other:?}"),
        };

        // 首次广播：所有连接从未同步过 → 都带完整笔画
        room.broadcast(3_000);
        expect_draw(&mut rx1, true, 0, "首次广播 p1 完整");
        expect_draw(&mut rx2, true, 0, "首次广播 p2 完整");
        expect_draw(&mut rx3, true, 0, "首次广播 p3 完整");

        // 再次广播：全部已同步 → 轻量快照，不带笔画
        room.broadcast(3_500);
        expect_draw(&mut rx1, false, 0, "常规广播 p1 轻量");
        expect_draw(&mut rx2, false, 0, "常规广播 p2 轻量");
        expect_draw(&mut rx3, false, 0, "常规广播 p3 轻量");

        // 画手落一笔：mark + send_others 后所有人都同步到新版本 → 广播仍是轻量
        let ev = DrawEvent {
            clear: false,
            undo: false,
            stroke: Some(Stroke {
                points: vec![[0.1, 0.1], [0.2, 0.2]],
                color: "#111111".into(),
                width: 4.0,
                sid: 1,
            }),
        };
        assert!(room.game.draw(&"p1".into(), ev.clone()));
        room.mark_strokes_synced("p1");
        assert_eq!(room.send_others("p1", ServerMsg::Draw { event: ev }), 0);
        drain(&mut rx1);
        drain(&mut rx2);
        drain(&mut rx3);
        room.broadcast(4_000);
        expect_draw(&mut rx1, false, 0, "落笔后 p1 轻量");
        expect_draw(&mut rx2, false, 0, "落笔后 p2 轻量");
        expect_draw(&mut rx3, false, 0, "落笔后 p3 轻量");

        // 新连接（加入/重连）从未同步 → 只有它拿到完整笔画（1 笔）；其余人仍是轻量
        let (s4, _t4, mut rx4) = seat("p4", 8);
        room.players.push(s4);
        room.broadcast(5_000);
        expect_draw(&mut rx4, true, 1, "新连接 p4 拿到完整笔画");
        expect_draw(&mut rx2, false, 0, "已有连接 p2 仍为轻量");
        drain(&mut rx1);
        drain(&mut rx3);

        // 主动 Sync：只给请求者一份完整快照，不广播、不影响其他人
        room.send_full_state("p2", 5_500);
        expect_draw(&mut rx2, true, 1, "Sync 后 p2 拿到完整笔画");
        assert!(rx1.try_recv().is_err(), "Sync 不发给其他人");
        assert!(rx2.try_recv().is_err(), "Sync 只发一份");

        // 撤销：版本推进；p1 标记同步、送 others 后 p2/p3/p4 也同步 → 广播仍全员轻量
        assert!(room.game.draw(&"p1".into(), DrawEvent { clear: false, undo: true, stroke: None }));
        room.mark_strokes_synced("p1");
        room.send_others("p1", ServerMsg::Draw { event: DrawEvent { clear: false, undo: true, stroke: None } });
        drain(&mut rx1);
        drain(&mut rx2);
        drain(&mut rx3);
        drain(&mut rx4);
        room.broadcast(6_000);
        expect_draw(&mut rx1, false, 0, "撤销后 p1 轻量");
        expect_draw(&mut rx2, false, 0, "撤销后 p2 轻量");
        expect_draw(&mut rx3, false, 0, "撤销后 p3 轻量");
        expect_draw(&mut rx4, false, 0, "撤销后 p4 轻量");

        // 撤销之后才加入的新连接 → 收到完整快照（空画布）
        let (s5, _t5, mut rx5) = seat("p5", 4);
        room.players.push(s5);
        room.broadcast(7_000);
        expect_draw(&mut rx5, true, 0, "撤销后新连接拿到完整空画布");
        drain(&mut rx1);
    }
}
