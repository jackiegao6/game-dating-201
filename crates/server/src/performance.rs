//! Cheap bounded telemetry for independent simulation and network cadence.
use std::{collections::VecDeque, sync::Mutex, time::{Duration, Instant}};
use protocol::{RealtimePerformance, REALTIME_SIM_HZ, REALTIME_SYNC_HZ};

pub fn simulation_interval(hz:u32)->Duration{
    Duration::from_secs_f64(1.0/f64::from(hz.max(1)))
}

/// A second, independent monotonic deadline controls regular publications.
/// Publish at most once per authority pulse, skipping missed network deadlines
/// instead of replaying a burst. Under normal load: 60 steps, 30 frames/sec.
pub struct SyncCadence { period:Duration, next_due:Option<Instant> }
impl SyncCadence {
    pub fn new(simulation_hz:u32,sync_hz:u32)->Self{
        assert!(simulation_hz>=sync_hz && sync_hz>0);
        Self{period:simulation_interval(sync_hz),next_due:None}
    }
    pub fn next(&mut self,scheduled:Instant)->bool{
        let Some(due)=self.next_due else{
            self.next_due=Some(scheduled+self.period);
            return true;
        };
        if scheduled<due{return false;}
        let remainder=scheduled.duration_since(due).as_nanos()%self.period.as_nanos();
        self.next_due=Some(scheduled+self.period-Duration::from_nanos(remainder as u64));
        true
    }
}
const WINDOW: Duration = Duration::from_secs(2);

#[derive(Default, Debug)]
pub struct TickWork {
    pub rooms_scanned: usize,
    pub active_rooms: usize,
    pub simulation_steps: u64,
    pub encoded_frames: u64,
    pub frame_recipients: u64,
    pub encode_us: u64,
    pub slow_disconnects: u64,
}

impl TickWork {
    pub fn add(&mut self, rhs: Self) {
        self.rooms_scanned += rhs.rooms_scanned;
        self.active_rooms += rhs.active_rooms;
        self.simulation_steps += rhs.simulation_steps;
        self.encoded_frames += rhs.encoded_frames;
        self.frame_recipients += rhs.frame_recipients;
        self.encode_us += rhs.encode_us;
        self.slow_disconnects += rhs.slow_disconnects;
    }
}

struct Sample { start:Instant, elapsed:Duration, lock_wait:Duration, publish:bool, work:TickWork }

pub struct RealtimeMonitor {
    samples:Mutex<VecDeque<Sample>>,
    simulation_hz:u32,
    sync_hz:u32,
}

fn ms(d:Duration)->f64 { d.as_secs_f64()*1000.0 }

impl Default for RealtimeMonitor {
    fn default()->Self{Self::new(REALTIME_SIM_HZ)}
}

impl RealtimeMonitor {
    pub fn new(simulation_hz:u32)->Self{
        Self{samples:Mutex::new(VecDeque::new()),simulation_hz,sync_hz:REALTIME_SYNC_HZ.min(simulation_hz)}
    }
    pub fn record(&self,start:Instant,elapsed:Duration,lock_wait:Duration,publish:bool,work:TickWork){
        let mut samples=self.samples.lock().unwrap_or_else(|e|e.into_inner());
        while samples.front().is_some_and(|s|start.saturating_duration_since(s.start)>WINDOW)||samples.len()>=180 {
            samples.pop_front();
        }
        samples.push_back(Sample{start,elapsed,lock_wait,publish,work});
    }

    pub fn snapshot(&self)->Option<RealtimePerformance>{
        let samples=self.samples.lock().unwrap_or_else(|e|e.into_inner());
        let now=Instant::now();
        let recent:Vec<_>=samples.iter().filter(|s|now.saturating_duration_since(s.start)<=WINDOW).collect();
        let first=recent.first()?;let last=recent.last()?;
        let n=recent.len();
        let span=last.start.saturating_duration_since(first.start);
        let scheduled:Vec<_>=recent.iter().filter(|s|s.publish).collect();
        let sync_span=scheduled.last().zip(scheduled.first()).map(|(last,first)|last.start.saturating_duration_since(first.start)).unwrap_or_default();
        let sync_hz=if scheduled.len()>1&&sync_span.as_secs_f64()>0.0{(scheduled.len()-1) as f64/sync_span.as_secs_f64()}else{0.0};
        let mut ticks:Vec<_>=recent.iter().map(|s|ms(s.elapsed)).collect();
        ticks.sort_by(f64::total_cmp);
        let p95=((n as f64*0.95).ceil() as usize).saturating_sub(1);
        let encodes=recent.iter().map(|s|s.work.encoded_frames).sum::<u64>();
        let encode_us=recent.iter().map(|s|s.work.encode_us).sum::<u64>();
        Some(RealtimePerformance{
            window_ms:span.as_millis() as u32,
            tick_hz:if n>1&&span.as_secs_f64()>0.0{(n-1) as f64/span.as_secs_f64()}else{0.0},
            simulation_target_hz:self.simulation_hz,sync_target_hz:self.sync_hz,sync_hz,
            simulation_steps:recent.iter().map(|s|s.work.simulation_steps).sum(),
            tick_avg_ms:ticks.iter().sum::<f64>()/n as f64,
            tick_p95_ms:ticks[p95],tick_max_ms:*ticks.last()?,
            lock_wait_avg_ms:recent.iter().map(|s|ms(s.lock_wait)).sum::<f64>()/n as f64,
            over_budget_ticks:recent.iter().filter(|s|s.elapsed>simulation_interval(self.simulation_hz)).count() as u32,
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
        let m=RealtimeMonitor::new(30);let start=Instant::now()-Duration::from_millis(100);
        assert!(m.snapshot().is_none());
        for i in 0..4 {
            m.record(start+Duration::from_millis(i*33),Duration::from_millis(if i==3{40}else{2}),Duration::from_millis(1),true,
                TickWork{rooms_scanned:2,active_rooms:1,encoded_frames:1,frame_recipients:4,encode_us:100,..Default::default()});
        }
        let s=m.snapshot().unwrap();
        assert!((s.tick_hz-30.3).abs()<0.2);assert_eq!(s.tick_p95_ms,40.0);
        assert_eq!(s.over_budget_ticks,1);assert_eq!(s.encoded_frames,4);assert_eq!(s.frame_recipients,16);
        assert_eq!(s.active_rooms,1);assert_eq!(s.lock_wait_avg_ms,1.0);
        assert!((s.sync_hz-30.3).abs()<0.2);assert_eq!(s.simulation_target_hz,30);
    }
    #[test]
    fn sixty_steps_produce_thirty_regular_publishes_and_keep_full_window() {
        let mut c=SyncCadence::new(60,30);
        let m=RealtimeMonitor::new(60);
        let start=Instant::now()-Duration::from_millis(1900);
        let mut count=0;
        for i in 0..110 {
            let scheduled=start+Duration::from_nanos(i*16_666_667);
            let publish=c.next(scheduled);count+=usize::from(publish);
            m.record(scheduled,Duration::from_millis(if i==109{18}else{1}),Duration::ZERO,publish,
                TickWork{active_rooms:1,simulation_steps:1,encoded_frames:u64::from(publish),..Default::default()});
        }
        let s=m.snapshot().unwrap();
        assert_eq!(count,55);assert_eq!(s.simulation_steps,110);
        assert!((s.tick_hz-60.).abs()<0.1);assert!((s.sync_hz-30.).abs()<0.1);
        assert_eq!(s.over_budget_ticks,1);assert_eq!(s.encoded_frames,55);
        let mut baseline=SyncCadence::new(30,30);
        assert!((0..90).all(|i|baseline.next(start+Duration::from_nanos(i*33_333_333))));
        let mut stalled=SyncCadence::new(60,30);
        assert!(stalled.next(start));
        assert!(stalled.next(start+Duration::from_millis(105)));
        assert!(!stalled.next(start+Duration::from_millis(112)));
        assert!(stalled.next(start+Duration::from_millis(134)));
    }

}
