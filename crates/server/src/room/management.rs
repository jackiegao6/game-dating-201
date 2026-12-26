//! 房主管理、准备状态与游戏切换规则。
use std::time::{Duration, Instant};
use engine::{Game, GameError};
use protocol::{GameAction, GameKind, ReadinessView, SwitchGameOption};
use super::{Room, DEFAULT_HOST_GRACE_SECS, MAX_HOST_GRACE_SECS};

impl Room {
    pub(super) fn can_manage_room(&self, actor: &str) -> bool {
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
        if self.party_active(){return Err(GameError::new("party_ready","派对赛每站必须全员准备"));}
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

    pub(super) fn switch_options(&self, actor: &str) -> Vec<SwitchGameOption> {
        if self.party_active() || !self.can_manage_room(actor) {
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
        if self.party_active(){return Err(GameError::new("party_locked","派对赛进行中，请按路线进入下一站"));}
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
        self.replace_game(replacement,format!("房主将游戏从 {} 切换为 {}，准备状态已重置",old.title(),next.title()),now);
        Ok(())
    }

    // Caller has checked the transition policy. This shared path keeps room
    // codes, seats, points, chat and per-client draw synchronization.
    pub(super) fn replace_game(&mut self, replacement:Box<dyn Game>,message:String,now:u64){
        self.flush_realtime_events();
        self.settle_if_needed(now);
        self.game=replacement;
        self.realtime_state_dirty=false;
        self.recent_removed.clear();
        self.replay_names.clear();
        self.clear_ready();
        for p in &mut self.players {
            if let Some(conn)=&mut p.conn{conn.synced_strokes_rev=None;}
        }
        self.push_log(message,now);
        let seats=self.seats();
        let logs=self.game.on_seats_changed(&seats,now);
        self.push_logs(logs,now);
        self.last_active=Instant::now();
    }

    pub(super) fn ready_seat_count(&self) -> usize {
        self.players.len().min(self.kind().max_active_players())
    }

    pub(super) fn ready_open(&self) -> bool {
        if self.party_between(){return false;}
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
        let minimum = self.game.minimum_players();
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
