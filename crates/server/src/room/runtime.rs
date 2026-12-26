//! Room game runtime: one path for time progression, frame delivery and snapshots.
use engine::RealtimeFrame;
use protocol::ServerMsg;
use super::Room;

impl Room {
    pub fn advance_timers(&mut self, now: u64) {
        if self.advance_party(now) {
            self.broadcast(now);
            return;
        }
        if !self.game.needs_tick() { return; }
        let seats = self.seats();
        let logs = self.game.tick(&seats, now);
        if !logs.is_empty() {
            self.push_logs(logs, now);
            self.broadcast(now);
        }
    }

    pub fn advance_realtime(&mut self, now: u64) {
        if !self.game.needs_realtime() { return; }
        let seats = self.seats();
        let step = self.game.tick_realtime(&seats, now);
        if !step.logs.is_empty() { self.push_logs(step.logs, now); }
        if let Some(frame) = step.frame {
            let message = match frame {
                RealtimeFrame::Tank(tick) => ServerMsg::TankTick { tick },
                RealtimeFrame::Fighter(tick) => ServerMsg::FighterTick { tick },
            };
            self.send_all(message);
        }
        if step.state_changed { self.broadcast(now); }
    }
}
