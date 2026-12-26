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

    pub fn advance_realtime(&mut self, now: u64, publish: bool) -> crate::performance::TickWork {
        let mut stats=crate::performance::TickWork::default();
        if !self.game.needs_realtime() { return stats; }
        stats.active_rooms=1;
        stats.simulation_steps=1;
        let seats=self.seats();
        let step=self.game.simulate_realtime(&seats,now,publish);
        if !step.logs.is_empty(){self.push_logs(step.logs,now);}
        self.realtime_state_dirty|=step.state_changed;
        if let Some(frame)=step.frame{
            stats.add(self.send_frame(frame));
            if self.realtime_state_dirty{self.broadcast(now);}
        }
        stats
    }

    fn send_frame(&mut self,frame:RealtimeFrame)->crate::performance::TickWork{
        let message=match frame{
            RealtimeFrame::Tank(tick)=>ServerMsg::TankTick{tick},
            RealtimeFrame::Fighter(tick)=>ServerMsg::FighterTick{tick},
        };
        self.send_realtime(message)
    }

    /// Preserve the last half-step deltas when an external action (for example
    /// leaving a round) stops the simulation before the next scheduled publish.
    pub(crate) fn flush_realtime_events(&mut self){
        if let Some(frame)=self.game.flush_realtime(){self.send_frame(frame);}
    }
}
