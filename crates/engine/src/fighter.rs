//! Server-authoritative shared horizontal arena. Input expires if the client disappears.
use crate::{Game, GameError, MatchOutcome, PlayerAward, RealtimeStep, POINTS_DRAW, POINTS_LOSE, POINTS_WIN};
use protocol::*;

const STALE_MS: u64 = 700;
const FLOOR_MARGIN: f32 = 38.0;

#[derive(Clone, Copy)]
struct Attack {
    pose: FighterPose,
    windup: u64,
    recovery: u64,
    range: f32,
    damage: u32,
    stun: u64,
    knock: f32,
}
const PUNCH: Attack = Attack { pose: FighterPose::Punch, windup: 100, recovery: 290, range: 76., damage: 8, stun: 180, knock: 110. };
const KICK: Attack = Attack { pose: FighterPose::Kick, windup: 190, recovery: 530, range: 114., damage: 15, stun: 330, knock: 220. };
const SPECIAL: Attack = Attack { pose: FighterPose::Special, windup: 270, recovery: 850, range: 165., damage: 28, stun: 480, knock: 360. };

struct Fighter {
    e: FighterEntity,
    input: FighterInput,
    input_at: u64,
    jump_latched: bool,
    vx: f32,
    vy: f32,
    attack: Option<(Attack,u64,bool)>,
    busy_until: u64,
    stun_until: u64,
    last_hit: u64,
}
impl Fighter {
    fn new(player: PlayerId, x: f32, facing: i8) -> Self {
        Self { e:FighterEntity { player, x, y:0., facing, hp:FIGHTER_HP, energy:0, pose:FighterPose::Idle, combo:0 },
            input:FighterInput::default(), input_at:0, jump_latched:false, vx:0., vy:0., attack:None, busy_until:0, stun_until:0, last_hit:0 }
    }
    fn advance(&mut self, now: u64, dt: f32) {
        if self.e.hp == 0 { self.e.pose=FighterPose::Ko; return; }
        let input=if now.saturating_sub(self.input_at)<=STALE_MS {self.input} else {FighterInput::default()};
        let jump = input.jump && !self.jump_latched;
        self.jump_latched=input.jump;
        if now.saturating_sub(self.last_hit)>1400 {self.e.combo=0;}
        if self.attack.is_some_and(|(_,_,_)|now>=self.busy_until) {self.attack=None;}
        if now<self.stun_until {
            self.e.pose=FighterPose::Hit;
            self.vx*=0.90;
        } else if let Some((a,_,_))=self.attack {
            self.e.pose=a.pose; self.vx*=0.65;
        } else {
            let dir=i8::from(input.right)-i8::from(input.left);
            if dir!=0 {self.e.facing=dir;}
            self.vx=if input.guard {dir as f32*80.} else {dir as f32*290.};
            if input.guard && self.e.y<=0. { self.e.pose=FighterPose::Guard; }
            else {
                if jump && self.e.y<=0. { self.vy=550.; }
                let selected=if input.special && self.e.energy>=60 {self.e.energy-=60;Some(SPECIAL)}
                    else if input.kick {Some(KICK)} else if input.punch {Some(PUNCH)} else {None};
                if let Some(a)=selected {
                    self.busy_until=now+a.recovery;
                    self.attack=Some((a,now+a.windup,false));self.e.pose=a.pose;self.vx*=0.35;
                } else {self.e.pose=if self.e.y>0. || self.vy>0. {FighterPose::Jump}
                    else if dir!=0 {FighterPose::Walk} else {FighterPose::Idle};}
            }
        }
        self.e.x=(self.e.x+self.vx*dt).clamp(FLOOR_MARGIN,FIGHTER_WIDTH as f32-FLOOR_MARGIN);
        if self.e.y>0. || self.vy>0. {
            self.e.y=(self.e.y+self.vy*dt).max(0.);
            self.vy-=1500.*dt;
            if self.e.y==0. {self.vy=0.;}
        }
    }
}
pub struct FighterGame {
    phase:FighterPhase, fighters:Vec<Fighter>, deadline:u64, last_tick:u64, seq:u32,
    secs:u32, winner:Option<PlayerId>, result:Option<String>, pending:Option<MatchOutcome>,
}
impl FighterGame {
    pub fn new()->Self {Self{phase:FighterPhase::Lobby,fighters:vec![],deadline:0,last_tick:0,seq:0,secs:90,winner:None,result:None,pending:None}}
    fn entities(&self)->Vec<FighterEntity>{self.fighters.iter().map(|f|f.e.clone()).collect()}
    fn conclude(&mut self, now:u64, logs:&mut Vec<String>)->bool {
        if self.phase!=FighterPhase::Playing{return false;}
        let alive:Vec<_>=self.fighters.iter().filter(|f|f.e.hp>0).collect();
        if alive.len()>1 && now<self.deadline{return false;}
        let max=alive.iter().map(|f|f.e.hp).max().unwrap_or(0);
        let leaders:Vec<_>=alive.iter().filter(|f|f.e.hp==max).collect();
        self.winner=if leaders.len()==1{Some(leaders[0].e.player.clone())}else{None};
        let reason=if alive.len()<=1 {"最后存活"}else{"时间到，按剩余生命值"};
        let detail=if let Some(w)=&self.winner{format!("{reason}：@{w} 获胜")}else{"本局平局".into()};
        logs.push(detail.clone());
        self.result=Some(if self.winner.is_some(){reason.into()}else{"平局".into()});
        self.phase=FighterPhase::Finished;
        self.deadline=0;
        self.pending=Some(MatchOutcome{winner:self.winner.clone(), winner_label:None,
            awards:self.fighters.iter().map(|f|PlayerAward{player:f.e.player.clone(),points:match &self.winner{
                Some(w) if *w==f.e.player=>POINTS_WIN,Some(_)=>POINTS_LOSE,None=>POINTS_DRAW}}).collect(),detail:Some(self.result.clone().unwrap_or_default())});
        true
    }
    fn step(&mut self, now:u64)->RealtimeStep {
        let mut out=RealtimeStep::default();
        if self.phase!=FighterPhase::Playing{return out;}
        let dt=now.saturating_sub(self.last_tick).min(100) as f32/1000.;
        self.last_tick=now;
        for f in &mut self.fighters{f.advance(now,dt);}
        // Grounded fighters have push boxes; a high jump can cross an opponent.
        for _ in 0..2 {
            for i in 0..self.fighters.len() {
                for j in i+1..self.fighters.len() {
                    let (left,right)=self.fighters.split_at_mut(j);
                    let (a,b)=(&mut left[i].e,&mut right[0].e);
                    if a.hp==0||b.hp==0||(a.y-b.y).abs()>62. {continue;}
                    let gap=b.x-a.x;
                    if gap.abs()<42. {
                        let dir=if gap>=0.{1.}else{-1.};
                        let push=(42.-gap.abs())/2.;
                        a.x=(a.x-dir*push).clamp(FLOOR_MARGIN,FIGHTER_WIDTH as f32-FLOOR_MARGIN);
                        b.x=(b.x+dir*push).clamp(FLOOR_MARGIN,FIGHTER_WIDTH as f32-FLOOR_MARGIN);
                    }
                }
            }
        }
        // Resolve attacks against a snapshot so simultaneous strikes are fair.
        let snap=self.entities();
        let mut strikes=vec![];
        for (i,f) in self.fighters.iter_mut().enumerate() {
            let Some((a,at,done))=f.attack else{continue};
            if done||now<at||f.e.hp==0{continue;}
            f.attack=Some((a,at,true));
            for (j,t) in snap.iter().enumerate() {
                let dx=t.x-f.e.x;
                if j==i || t.hp==0 || dx*(f.e.facing as f32) < -12. || dx.abs()>a.range || (t.y-f.e.y).abs()>72. {continue;}
                let blocked=t.pose==FighterPose::Guard && (f.e.x-t.x)*t.facing as f32>=-12.;
                strikes.push((i,j,a,f.e.facing,blocked));
            }
        }
        let mut hits=vec![];
        for (i,j,a,dir,blocked) in strikes {
            let (x,y)={let t=&self.fighters[j].e;(t.x,t.y+53.)};
            let damage=if blocked{(a.damage/4).max(1)}else{a.damage};
            let attacker=&mut self.fighters[i];
            attacker.e.energy=(attacker.e.energy+if blocked{5}else{14}).min(100);
            if !blocked{attacker.e.combo=if now.saturating_sub(attacker.last_hit)<=1400{attacker.e.combo+1}else{1};attacker.last_hit=now;}
            let t=&mut self.fighters[j];
            if t.e.hp==0{continue;}
            t.e.hp=t.e.hp.saturating_sub(damage);
            t.e.energy=(t.e.energy+if blocked{8}else{5}).min(100);
            hits.push(FighterHit{x,y,blocked,special:a.pose==FighterPose::Special});
            if t.e.hp==0 {
                t.e.pose=FighterPose::Ko;t.attack=None;
                out.logs.push(format!("@{} 被 @{} 击倒",t.e.player,snap[i].player));
                out.state_changed=true;
            } else if !blocked {
                t.attack=None;t.stun_until=now+a.stun;t.e.pose=FighterPose::Hit;t.vx=dir as f32*a.knock;
                if a.pose==FighterPose::Special{t.vy=360.;}
            }
        }
        out.state_changed|=self.conclude(now,&mut out.logs);
        self.seq=self.seq.wrapping_add(1);
        out.fighter_tick=Some(FighterTick{seq:self.seq,now_ms:now,fighters:self.entities(),hits});
        out
    }
}
impl Game for FighterGame {
    fn kind(&self)->GameKind{GameKind::Fighter}
    fn phase_label(&self)->&'static str{match self.phase{FighterPhase::Lobby=>"waiting",FighterPhase::Playing=>"playing",FighterPhase::Finished=>"ended"}}
    fn handle(&mut self,seats:&[PlayerId],host:&PlayerId,actor:&PlayerId,action:GameAction,now:u64)->Result<Vec<String>,GameError>{
        match action {
            GameAction::Start|GameAction::SetFighterRules{..} if actor!=host=>Err(GameError::new("not_host","只有房主可以操作")),
            GameAction::Start|GameAction::SetFighterRules{..} if self.phase==FighterPhase::Playing=>Err(GameError::new("wrong_phase","对局进行中")),
            GameAction::Start=>{
                if seats.len()<2{return Err(GameError::new("not_enough_players","至少需要两名玩家"));}
                let n=seats.len().min(FIGHTER_MAX_PLAYERS);
                self.fighters=seats.iter().take(n).enumerate().map(|(i,p)|{
                    let x=130.+740.*i as f32/(n-1) as f32;
                    Fighter::new(p.clone(),x,if x<500.{1}else{-1})
                }).collect();
                self.phase=FighterPhase::Playing;self.deadline=now+self.secs as u64*1000;self.last_tick=now;self.seq=0;
                self.winner=None;self.result=None;self.pending=None;
                Ok(vec!["纸上擂台开战！最后存活或限时生命值最高者获胜".into()])
            }
            GameAction::SetFighterRules{secs}=>{self.secs=secs.clamp(30,180);Ok(vec![format!("房主设置格斗限时 {} 秒",self.secs)])}
            _=>Err(GameError::new("wrong_game","纸上擂台不支持该动作")),
        }
    }
    fn needs_realtime(&self)->bool{self.phase==FighterPhase::Playing}
    fn tick_realtime(&mut self,_:&[PlayerId],now:u64)->RealtimeStep{self.step(now)}
    fn fighter_input(&mut self,actor:&PlayerId,input:FighterInput,now:u64)->bool{
        if self.phase!=FighterPhase::Playing{return false;}
        let Some(f)=self.fighters.iter_mut().find(|f|&f.e.player==actor&&f.e.hp>0)else{return false};
        f.input=input;f.input_at=now;true
    }
    fn on_player_removed(&mut self,_:&[PlayerId],player:&PlayerId,now:u64)->Vec<String>{
        let mut logs=vec![];
        if self.phase==FighterPhase::Playing{
            if let Some(f)=self.fighters.iter_mut().find(|f|&f.e.player==player){f.e.hp=0;f.e.pose=FighterPose::Ko;f.attack=None;logs.push(format!("@{player} 退出擂台"));}
            self.conclude(now,&mut logs);
        }
        logs
    }
    fn take_outcome(&mut self)->Option<MatchOutcome>{self.pending.take()}
    fn view_for(&self,seats:&[PlayerId],host:&PlayerId,actor:&PlayerId)->GameView{
        GameView::Fighter(FighterView {phase:self.phase,fighters:self.entities(),deadline_ms:self.deadline,
            winner:self.winner.clone(),result_text:self.result.clone(),can_start:actor==host&&seats.len()>=2&&self.phase!=FighterPhase::Playing,
            can_config:actor==host&&self.phase!=FighterPhase::Playing,you_are_player:self.fighters.iter().any(|f|&f.e.player==actor),secs:self.secs,seq:self.seq})
    }
}
#[cfg(test)]
mod tests{
    use super::*;
    fn started(n:usize)->(FighterGame,Vec<PlayerId>){let seats=(0..n).map(|i|format!("p{i}")).collect::<Vec<_>>();let mut g=FighterGame::new();g.handle(&seats,&seats[0],&seats[0],GameAction::Start,1000).unwrap();(g,seats)}
    #[test]fn four_players_and_stale_input(){
        let(mut g,s)=started(4);assert_eq!(g.fighters.len(),4);
        let x=g.fighters[0].e.x;assert!(g.fighter_input(&s[0],FighterInput{right:true,..Default::default()},1000));
        g.step(1033);assert!(g.fighters[0].e.x>x);
        let x=g.fighters[0].e.x;g.step(1800);assert_eq!(g.fighters[0].e.x,x);
        assert!(!g.fighter_input(&"spectator".into(),FighterInput::default(),1800));
    }
    #[test]fn guard_and_hit_then_one_settlement(){
        let(mut g,s)=started(2);g.fighters[0].e.x=450.;g.fighters[1].e.x=510.;
        g.fighter_input(&s[0],FighterInput{punch:true,..Default::default()},1000);
        g.fighter_input(&s[1],FighterInput{guard:true,..Default::default()},1000);
        g.step(1033);let frame=g.step(1160).fighter_tick.unwrap();assert!(frame.hits[0].blocked);assert_eq!(g.fighters[1].e.hp,98);
        g.fighter_input(&s[1],FighterInput::default(),1400);g.fighters[1].e.hp=8;
        g.fighter_input(&s[0],FighterInput{punch:true,..Default::default()},1400);
        g.step(1400);g.step(1533);assert_eq!(g.phase,FighterPhase::Finished);
        assert_eq!(g.take_outcome().unwrap().winner.as_ref(),Some(&s[0]));assert!(g.take_outcome().is_none());
    }
    #[test]fn timeout_tie_and_removal(){
        let(mut g,s)=started(3);g.on_player_removed(&s[1..],&s[0],1100);assert!(g.needs_realtime());
        g.step(91000);assert!(g.take_outcome().unwrap().winner.is_none());
    }
    #[test]fn jump_and_special(){
        let(mut g,s)=started(2);g.fighters[0].e.energy=60;g.fighters[0].e.x=400.;g.fighters[1].e.x=510.;
        g.fighter_input(&s[0],FighterInput{special:true,..Default::default()},1000);
        g.step(1033);g.step(1320);assert_eq!(g.fighters[1].e.hp,72);assert!(g.fighters[1].vy>0.);
        g.fighter_input(&s[0],FighterInput{jump:true,..Default::default()},2000);g.step(2000);assert!(g.fighters[0].e.y>0.);
    }
}
