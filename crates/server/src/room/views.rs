//! 大厅摘要、玩家与按人裁剪的房间快照，以及桌边日志。
use protocol::{GameKind, LogEntry, PlayerView, ReplayName, RoomSummary, RoomView};
use super::Room;

const MAX_LOG: usize = 40;

impl Room {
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
            party_active:self.party_active(),
        }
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

    pub fn capture_replay_names(&mut self) {
        self.replay_names = self.players.iter().map(|p| ReplayName { player: p.id.clone(), name: p.name.clone() }).collect();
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
            party_supported:true,party_plan:self.party_plan(),party:self.party_view(),
            switch_games: self.switch_options(pid),
            can_manage_room: self.can_manage_room(pid),
            host_grace_secs: self.host_grace_secs,
            host_grace_max_secs: self.host_grace_max_secs,
            settlement_pending: self.has_pending_settlements(),
            replay_names: if (self.kind() == GameKind::Undercover && self.game.phase_label() == "ended") || self.kind()==GameKind::Fighter {
                self.replay_names.clone()
            } else { Vec::new() },
            game_kind: self.kind(),
            game,
            log: self.log.iter().cloned().collect(),
            now_ms,
        }
    }
}
