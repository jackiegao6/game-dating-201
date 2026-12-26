//! Cheap bounded telemetry for the global 33ms realtime scheduler.
use std::{collections::VecDeque, sync::Mutex, time::{Duration, Instant}};
use protocol::RealtimePerformance;

pub const TICK_INTERVAL: Duration = Duration::from_millis(33);
const WINDOW: Duration = Duration::from_secs(2);

#[derive(Default, Debug)]
pub struct TickWork {
    pub rooms_scanned: usize,
    pub active_rooms: usize,
    pub encoded_frames: u64,
    pub frame_recipients: u64,
    pub encode_us: u64,
    pub slow_disconnects: u64,
}

impl TickWork {
    pub fn add(&mut self, rhs: Self) {
        self.rooms_scanned += rhs.rooms_scanned;
        self.active_rooms += rhs.active_rooms;
        self.encoded_frames += rhs.encoded_frames;
        self.frame_recipients += rhs.frame_recipients;
        self.encode_us += rhs.encode_us;
        self.slow_disconnects += rhs.slow_disconnects;
    }
}

struct Sample { start:Instant, elapsed:Duration, lock_wait:Duration, work:TickWork }

#[derive(Default)]
pub struct RealtimeMonitor { samples: Mutex<VecDeque<Sample>> }

fn ms(d:Duration)->f64 { d.as_secs_f64()*1000.0 }

impl RealtimeMonitor {
    pub fn record(&self,start:Instant,elapsed:Duration,lock_wait:Duration,work:TickWork){
        let mut samples=self.samples.lock().unwrap_or_else(|e|e.into_inner());
        while samples.front().is_some_and(|s|start.saturating_duration_since(s.start)>WINDOW)||samples.len()>=90 {
            samples.pop_front();
        }
        samples.push_back(Sample{start,elapsed,lock_wait,work});
    }

    pub fn snapshot(&self)->Option<RealtimePerformance>{
        let samples=self.samples.lock().unwrap_or_else(|e|e.into_inner());
        let now=Instant::now();
        let recent:Vec<_>=samples.iter().filter(|s|now.saturating_duration_since(s.start)<=WINDOW).collect();
        let first=recent.first()?;let last=recent.last()?;
        let n=recent.len();
        let span=last.start.saturating_duration_since(first.start);
        let mut ticks:Vec<_>=recent.iter().map(|s|ms(s.elapsed)).collect();
        ticks.sort_by(f64::total_cmp);
        let p95=((n as f64*0.95).ceil() as usize).saturating_sub(1);
        let encodes=recent.iter().map(|s|s.work.encoded_frames).sum::<u64>();
        let encode_us=recent.iter().map(|s|s.work.encode_us).sum::<u64>();
        Some(RealtimePerformance{
            window_ms:span.as_millis() as u32,
            tick_hz:if n>1&&span.as_secs_f64()>0.0{(n-1) as f64/span.as_secs_f64()}else{0.0},
            tick_avg_ms:ticks.iter().sum::<f64>()/n as f64,
            tick_p95_ms:ticks[p95],tick_max_ms:*ticks.last()?,
            lock_wait_avg_ms:recent.iter().map(|s|ms(s.lock_wait)).sum::<f64>()/n as f64,
            over_budget_ticks:recent.iter().filter(|s|s.elapsed>TICK_INTERVAL).count() as u32,
            rooms_scanned:last.work.rooms_scanned,active_rooms:last.work.active_rooms,
            encoded_frames:encodes,frame_recipients:recent.iter().map(|s|s.work.frame_recipients).sum(),
            encode_avg_ms:if encodes>0{encode_us as f64/encodes as f64/1000.0}else{0.0},
            slow_disconnects:recent.iter().map(|s|s.work.slow_disconnects).sum(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn measures_recent_tick_budget_and_frame_fanout() {
        let m=RealtimeMonitor::default();let start=Instant::now()-Duration::from_millis(100);
        assert!(m.snapshot().is_none());
        for i in 0..4 {
            m.record(start+Duration::from_millis(i*33),Duration::from_millis(if i==3{40}else{2}),Duration::from_millis(1),
                TickWork{rooms_scanned:2,active_rooms:1,encoded_frames:1,frame_recipients:4,encode_us:100,..Default::default()});
        }
        let s=m.snapshot().unwrap();
        assert!((s.tick_hz-30.3).abs()<0.2);assert_eq!(s.tick_p95_ms,40.0);
        assert_eq!(s.over_budget_ticks,1);assert_eq!(s.encoded_frames,4);assert_eq!(s.frame_recipients,16);
        assert_eq!(s.active_rooms,1);assert_eq!(s.lock_wait_avg_ms,1.0);
    }
}
