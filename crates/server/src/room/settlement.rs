//! 一次性对局结算记录、提交重试及跨房间积分同步。
use std::time::{Duration, Instant};
use engine::MatchOutcome;
use protocol::{MatchPoint, MatchRecord};
use super::{Room, PendingSettlement, RemovedPlayer};

impl Room {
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

    /// 捕获引擎的一次性结果后立即生成不可变记录及结算键；即使切换游戏、
    /// 离场或开始下一局，数据库失败的旧结算仍可按原始内容重试，绝不虚加积分。
    pub fn settle_if_needed(&mut self, now_ms: u64) -> bool {
        let mut changed = false;
        if let Some(outcome) = self.game.take_outcome() {
            self.record_party_round(&outcome,now_ms);
            self.capture_settlement(outcome, now_ms);
            changed = true;
        }
        if self.last_settlement_failure.is_some_and(|t| t.elapsed() < Duration::from_secs(5)) {
            return changed;
        }
        while let Some(pending) = self.pending_settlements.front() {
            let totals = match &self.store {
                Some(store) => match store.settle_match(&pending.id, &pending.record, &pending.user_ids) {
                    Ok(totals) => totals,
                    Err(e) => {
                        tracing::error!("房间 {} 结算 {} 未提交，将重试: {e}", self.id, pending.id);
                        if self.last_settlement_failure.is_none() {
                            self.push_log("本局积分暂未入账，服务端将自动重试", now_ms);
                            changed = true;
                        }
                        self.last_settlement_failure = Some(Instant::now());
                        return changed;
                    }
                },
                // 不带存储的引擎测试可以用内存模拟；正式房间不会走这里。
                None => std::collections::HashMap::new(),
            };
            let pending = self.pending_settlements.pop_front().expect("front exists");
            if self.store.is_some() {
                for slot in &mut self.players {
                    if let Some(&points) = totals.get(&slot.user_id) {
                        slot.points = points;
                    }
                }
            } else {
                for (pid, award) in pending.player_ids.iter().zip(&pending.record.points) {
                    if let Some(slot) = self.slot_mut(pid) {
                        slot.points = slot.points.saturating_add(award.points);
                    }
                }
            }
            let parts: Vec<_> = pending.record.points.iter().map(|p| format!("{} {:+}", p.name, p.points)).collect();
            if !parts.is_empty() {
                let prefix = if self.last_settlement_failure.is_some() { "补记本局积分" } else { "本局积分" };
                self.push_log(format!("{prefix}：{}", parts.join("，")), now_ms);
            }
            self.last_settlement_failure = None;
            changed = true;
        }
        changed
    }

    pub fn has_pending_settlements(&self) -> bool {
        !self.pending_settlements.is_empty()
    }

    fn capture_settlement(&mut self, outcome: MatchOutcome, now_ms: u64) {
        let identity = |pid: &str| {
            self.players.iter().find(|p| p.id == pid).map(|p| (p.name.clone(), p.user_id.clone()))
                .or_else(|| self.recent_removed.iter().find(|r| r.id == pid).map(|r| (r.name.clone(), r.user_id.clone())))
        };
        let mut player_ids = Vec::new();
        let mut user_ids = Vec::new();
        let mut points = Vec::new();
        for award in &outcome.awards {
            let (name, user_id) = identity(&award.player).unwrap_or_else(|| (award.player.clone(), String::new()));
            player_ids.push(award.player.clone());
            user_ids.push(user_id);
            points.push(MatchPoint {name, points: award.points});
        }
        let record = MatchRecord {
            ts: now_ms,
            game: self.kind(),
            room: self.id.clone(),
            players: points.iter().map(|p| p.name.clone()).collect(),
            winner: outcome.winner.as_deref().and_then(|w| identity(w).map(|(name, _)| name)),
            winner_label: outcome.winner_label,
            points,
            detail: outcome.detail,
        };
        // 不公开内部结算键，生成一次后随队列保存。重复键由 SQLite 唯一约束验证。
        let id = format!("match:{}:{}", now_ms, crate::state::gen_token());
        self.pending_settlements.push_back(PendingSettlement { id, record, player_ids, user_ids });
        self.recent_removed.clear();
    }

    /// 跨房间同账号的累计分数以数据库为准，只有真实变化时才广播。
    pub fn refresh_points(&mut self) -> bool {
        let Some(store) = &self.store else { return false };
        if !self.has_online() { return false; }
        let ids: Vec<_> = self.players.iter().map(|p| p.user_id.clone()).collect();
        let Ok(totals) = store.points_for(&ids) else { return false };
        let mut changed = false;
        for slot in &mut self.players {
            if let Some(&points) = totals.get(&slot.user_id) {
                if slot.points != points {
                    slot.points = points;
                    changed = true;
                }
            }
        }
        changed
    }
}
