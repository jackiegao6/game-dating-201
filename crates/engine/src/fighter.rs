//! Server-authoritative shared horizontal arena. Input expires if the client disappears.
use crate::{Game, GameError, MatchOutcome, PlayerAward, RealtimeStep, POINTS_DRAW, POINTS_LOSE, POINTS_WIN};
use protocol::*;

const STALE_MS: u64 = 700;
const BUFFER_MS: u64 = 160;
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
    // For special moves: movement during windup, radial reach, and lift.
    lunge: f32,
    radial: bool,
    lift: f32,
}

const PUNCH: Attack = Attack { pose: FighterPose::Punch, windup: 100, recovery: 290, range: 76., damage: 8, stun: 180, knock: 110., lunge: 0., radial: false, lift: 0. };
const KICK: Attack = Attack { pose: FighterPose::Kick, windup: 190, recovery: 530, range: 114., damage: 15, stun: 330, knock: 220., lunge: 0., radial: false, lift: 0. };
const SPECIAL: Attack = Attack { pose: FighterPose::Special, windup: 270, recovery: 850, range: 165., damage: 28, stun: 480, knock: 360., lunge: 0., radial: false, lift: 360. };

#[derive(Clone, Copy)]
struct Moves {
    speed: f32,
    guard_divisor: u32,
    punch: Attack,
    kick: Attack,
    special: Attack,
}

fn moves(style: FighterStyle) -> Moves {
    match style {
        FighterStyle::Vermilion => Moves { speed: 290., guard_divisor: 4, punch: PUNCH, kick: KICK, special: SPECIAL },
        FighterStyle::Azure => Moves {
            speed: 305., guard_divisor: 4,
            punch: Attack { range: 95., damage: 7, windup: 85, ..PUNCH },
            kick: Attack { range: 145., damage: 13, windup: 170, recovery: 500, ..KICK },
            special: Attack { range: 200., damage: 23, windup: 330, recovery: 940, lunge: 240., knock: 290., lift: 190., ..SPECIAL },
        },
        FighterStyle::Bamboo => Moves {
            speed: 240., guard_divisor: 6,
            punch: Attack { damage: 10, windup: 135, recovery: 340, range: 72., ..PUNCH },
            kick: Attack { damage: 17, windup: 230, recovery: 600, ..KICK },
            special: Attack { range: 135., radial: true, windup: 360, recovery: 980, damage: 25, knock: 340., lift: 260., ..SPECIAL },
        },
        FighterStyle::Violet => Moves {
            speed: 355., guard_divisor: 4,
            punch: Attack { damage: 6, windup: 65, recovery: 230, range: 70., ..PUNCH },
            kick: Attack { damage: 12, windup: 135, recovery: 405, range: 105., ..KICK },
            special: Attack { range: 115., damage: 21, windup: 165, recovery: 660, lunge: 600., knock: 260., lift: 220., ..SPECIAL },
        },
    }
}

#[derive(Clone, Copy)]
struct ActiveAttack {
    data: Attack,
    started: u64,
    at: u64,
    done: bool,
    confirmed: bool,
}

#[derive(Default)]
struct InputBuffer {
    jump: u64,
    punch: u64,
    kick: u64,
    special: u64,
}

impl InputBuffer {
    fn latch(&mut self, old: FighterInput, input: FighterInput, now: u64) {
        let until = now + BUFFER_MS;
        if input.jump && !old.jump { self.jump = until; }
        if input.punch && !old.punch { self.punch = until; }
        if input.kick && !old.kick { self.kick = until; }
        if input.special && !old.special { self.special = until; }
    }
    fn live(until: u64, now: u64) -> bool { until != 0 && now <= until }
}

struct Fighter {
    e: FighterEntity,
    input: FighterInput,
    input_at: u64,
    buffer: InputBuffer,
    vx: f32,
    vy: f32,
    attack: Option<ActiveAttack>,
    stun_until: u64,
    last_hit: u64,
}

impl Fighter {
    fn new(player: PlayerId, x: f32, facing: i8, style: FighterStyle, team: Option<FighterTeam>) -> Self {
        Self {
            e: FighterEntity { player, style, team, x, y: 0., facing, hp: FIGHTER_HP, energy: 0,
                pose: FighterPose::Idle, combo: 0, action_progress: 0., windup: false },
            input: FighterInput::default(), input_at: 0, buffer: InputBuffer::default(),
            vx: 0., vy: 0., attack: None, stun_until: 0, last_hit: 0,
        }
    }

    fn begin_attack(&mut self, data: Attack, now: u64) {
        match data.pose {
            FighterPose::Punch => self.buffer.punch = 0,
            FighterPose::Kick => self.buffer.kick = 0,
            FighterPose::Special => { self.buffer.special = 0; self.e.energy -= 60; }
            _ => {}
        }
        self.attack = Some(ActiveAttack { data, started: now, at: now + data.windup, done: false, confirmed: false });
        self.e.pose = data.pose;
        self.e.action_progress = 0.;
        self.e.windup = true;
        self.vx = 0.;
    }

    fn advance(&mut self, now: u64, dt: f32) {
        self.e.windup = false;
        self.e.action_progress = 0.;
        if self.e.hp == 0 { self.e.pose = FighterPose::Ko; return; }
        let input = if now.saturating_sub(self.input_at) <= STALE_MS { self.input } else {
            self.input = FighterInput::default();
            self.buffer = InputBuffer::default();
            self.input
        };
        let kit = moves(self.e.style);
        if now.saturating_sub(self.last_hit) > 1400 { self.e.combo = 0; }

        if self.attack.is_some_and(|a| now >= a.started + a.data.recovery) { self.attack = None; }
        if now < self.stun_until {
            self.e.pose = FighterPose::Hit;
            // Time-based damping independent of server scheduling jitter.
            self.vx *= 0.90_f32.powf(dt * 30.);
        } else {
            // A hit-confirmed light move can cancel into a freshly pressed heavy move;
            // a confirmed heavy move can cancel into an affordable special. Whiffs cannot.
            if let Some(a) = self.attack {
                if a.confirmed && now >= a.at + 33 && !input.guard {
                    if a.data.pose == FighterPose::Punch && InputBuffer::live(self.buffer.kick, now) {
                        self.begin_attack(kit.kick, now);
                    } else if a.data.pose == FighterPose::Kick && self.e.energy >= 60 && InputBuffer::live(self.buffer.special, now) {
                        self.begin_attack(kit.special, now);
                    }
                }
            }
            if self.attack.is_none() {
                let dir = i8::from(input.right) - i8::from(input.left);
                if dir != 0 { self.e.facing = dir; }
                self.vx = dir as f32 * if input.guard { 80. } else { kit.speed };
                if input.guard && self.e.y <= 0. {
                    self.e.pose = FighterPose::Guard;
                } else {
                    if InputBuffer::live(self.buffer.jump, now) && self.e.y <= 0. {
                        self.vy = 550.; self.buffer.jump = 0;
                    }
                    let selected = if (input.special || InputBuffer::live(self.buffer.special, now)) && self.e.energy >= 60 {
                        Some(kit.special)
                    } else if input.kick || InputBuffer::live(self.buffer.kick, now) { Some(kit.kick) }
                    else if input.punch || InputBuffer::live(self.buffer.punch, now) { Some(kit.punch) }
                    else { None };
                    if let Some(a) = selected { self.begin_attack(a, now); }
                    else {
                        self.e.pose = if self.e.y > 0. || self.vy > 0. { FighterPose::Jump }
                        else if dir != 0 { FighterPose::Walk } else { FighterPose::Idle };
                    }
                }
            }
            if let Some(a) = self.attack {
                self.e.pose = a.data.pose;
                self.e.action_progress = (now.saturating_sub(a.started) as f32 / a.data.recovery as f32).clamp(0., 1.);
                self.e.windup = !a.done && now < a.at;
                if self.e.windup { self.vx = self.e.facing as f32 * a.data.lunge; }
                else { self.vx *= 0.65_f32.powf(dt * 30.); }
            }
        }
        self.e.x = (self.e.x + self.vx * dt).clamp(FLOOR_MARGIN, FIGHTER_WIDTH as f32 - FLOOR_MARGIN);
        if self.e.y > 0. || self.vy > 0. {
            self.e.y = (self.e.y + self.vy * dt).max(0.);
            self.vy -= 1500. * dt;
            if self.e.y == 0. { self.vy = 0.; }
        }
    }
}
pub struct FighterGame {
    phase:FighterPhase, fighters:Vec<Fighter>, deadline:u64, last_tick:u64, seq:u32,
    secs:u32, winner:Option<PlayerId>, result:Option<String>, pending:Option<MatchOutcome>,
    selections:std::collections::HashMap<PlayerId,FighterStyle>,
    mode:FighterMode,round_mode:FighterMode,team_pattern:u8,winning_team:Option<FighterTeam>,
}
impl FighterGame {
    pub fn new()->Self {Self{phase:FighterPhase::Lobby,fighters:vec![],deadline:0,last_tick:0,seq:0,secs:90,winner:None,result:None,pending:None,selections:Default::default(),mode:FighterMode::Solo,round_mode:FighterMode::Solo,team_pattern:0,winning_team:None}}
    fn style_for(&self, player:&PlayerId, index:usize)->FighterStyle{
        self.selections.get(player).copied().unwrap_or(FighterStyle::ALL[index%4])
    }
    // P1 always belongs to Crimson; the host can choose any of the three
    // possible partners. Teams are frozen in the entities when a round starts.
    fn team_for(&self,index:usize)->Option<FighterTeam>{
        if self.mode!=FighterMode::Teams{return None;}
        let partner=match self.team_pattern{1=>1,2=>3,_=>2};
        Some(if index==0||index==partner {FighterTeam::Crimson}else{FighterTeam::Indigo})
    }
    fn entities(&self)->Vec<FighterEntity>{self.fighters.iter().map(|f|f.e.clone()).collect()}
    fn conclude(&mut self, now:u64, logs:&mut Vec<String>)->bool {
        if self.phase!=FighterPhase::Playing{return false;}
        let reason;
        if self.round_mode==FighterMode::Teams {
            let hp=|team|self.fighters.iter().filter(|f|f.e.team==Some(team)).map(|f|f.e.hp).sum::<u32>();
            let red=hp(FighterTeam::Crimson);
            let blue=hp(FighterTeam::Indigo);
            if red>0&&blue>0&&now<self.deadline{return false;}
            reason=if red==0||blue==0 {"整队击倒"}else{"时间到，按全队剩余生命值"};
            self.winning_team=if red>blue {Some(FighterTeam::Crimson)}else if blue>red {Some(FighterTeam::Indigo)}else{None};
            self.winner=None;
        }else{
            let alive:Vec<_>=self.fighters.iter().filter(|f|f.e.hp>0).collect();
            if alive.len()>1 && now<self.deadline{return false;}
            let max=alive.iter().map(|f|f.e.hp).max().unwrap_or(0);
            let leaders:Vec<_>=alive.iter().filter(|f|f.e.hp==max).collect();
            self.winner=if leaders.len()==1{Some(leaders[0].e.player.clone())}else{None};
            self.winning_team=None;
            reason=if alive.len()<=1 {"最后存活"}else{"时间到，按剩余生命值"};
        }
        let detail=if let Some(team)=self.winning_team {
            format!("{reason}：{} 获胜",team.title())
        }else if let Some(w)=&self.winner{format!("{reason}：@{w} 获胜")}else{"本局平局".into()};
        logs.push(detail);
        self.result=Some(if self.winner.is_some()||self.winning_team.is_some(){reason.into()}else{"平局".into()});
        self.phase=FighterPhase::Finished;
        self.deadline=0;
        self.pending=Some(MatchOutcome{
            winner:self.winner.clone(),
            winner_label:self.winning_team.map(|t|t.title().to_string()),
            awards:self.fighters.iter().map(|f|{
                let points=if let Some(team)=self.winning_team {
                    if f.e.team==Some(team){POINTS_WIN}else{POINTS_LOSE}
                }else{match &self.winner{Some(w) if *w==f.e.player=>POINTS_WIN,Some(_)=>POINTS_LOSE,None=>POINTS_DRAW}};
                PlayerAward{player:f.e.player.clone(),points}
            }).collect(),
            detail:Some(self.result.clone().unwrap_or_default()),
        });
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
                    if a.hp==0||b.hp==0||(a.team.is_some()&&a.team==b.team)||(a.y-b.y).abs()>62. {continue;}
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
        // Resolve strikes against one snapshot: a hit on this frame cannot erase
        // an opponent's already-active strike. A radial special checks both sides.
        let snap=self.entities();
        let mut strikes=vec![];
        for (i,f) in self.fighters.iter_mut().enumerate() {
            let Some(mut active)=f.attack else {continue};
            if active.done || now<active.at || f.e.hp==0 {continue;}
            active.done=true;
            f.attack=Some(active);
            let a=active.data;
            for (j,t) in snap.iter().enumerate() {
                let dx=t.x-f.e.x;
                if j==i || t.hp==0 || (f.e.team.is_some()&&f.e.team==t.team) || (!a.radial && dx*(f.e.facing as f32) < -12.) ||
                    dx.abs()>a.range || (t.y-f.e.y).abs()>72. {continue;}
                let blocked=t.pose==FighterPose::Guard && (f.e.x-t.x)*t.facing as f32>=-12.;
                let dir=if a.radial {if dx>=0. {1} else {-1}} else {f.e.facing};
                strikes.push((i,j,a,dir,blocked));
            }
        }
        let mut hits=vec![];
        let mut connected=vec![false;self.fighters.len()];
        let mut guarded=vec![false;self.fighters.len()];
        // Confirm each move at most once, even if it hits multiple opponents.
        for &(i,_,_,_,blocked) in &strikes {
            if blocked {guarded[i]=true;} else {connected[i]=true;}
        }
        for (i, f) in self.fighters.iter_mut().enumerate() {
            if connected[i] {
                f.e.energy=(f.e.energy+14).min(100);
                f.e.combo=if now.saturating_sub(f.last_hit)<=1400{f.e.combo+1}else{1};
                f.last_hit=now;
                if let Some(a)=&mut f.attack {a.confirmed=true;}
            } else if guarded[i] {f.e.energy=(f.e.energy+5).min(100);}
        }
        for (i,j,a,dir,blocked) in strikes {
            let t=&mut self.fighters[j];
            if t.e.hp==0 {continue;}
            let damage=if blocked{(a.damage/moves(t.e.style).guard_divisor).max(1)}else{a.damage};
            let actual=damage.min(t.e.hp);
            t.e.hp-=actual;
            t.e.energy=(t.e.energy+if blocked{8}else{5}).min(100);
            hits.push(FighterHit{attacker:snap[i].player.clone(),target:t.e.player.clone(),style:snap[i].style,
                damage:actual,x:t.e.x,y:t.e.y+53.,blocked,special:a.pose==FighterPose::Special});
            if t.e.hp==0 {
                t.e.pose=FighterPose::Ko;t.e.windup=false;t.attack=None;
                out.logs.push(format!("@{} 被 @{} 击倒",t.e.player,snap[i].player));
                out.state_changed=true;
            } else if !blocked {
                t.attack=None;t.stun_until=now+a.stun;t.e.pose=FighterPose::Hit;t.e.windup=false;
                t.vx=dir as f32*a.knock;
                if a.lift>0.{t.vy=a.lift;}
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
    fn minimum_players(&self)->usize{if self.mode==FighterMode::Teams{4}else{2}}
    fn phase_label(&self)->&'static str{match self.phase{FighterPhase::Lobby=>"waiting",FighterPhase::Playing=>"playing",FighterPhase::Finished=>"ended"}}
    fn handle(&mut self,seats:&[PlayerId],host:&PlayerId,actor:&PlayerId,action:GameAction,now:u64)->Result<Vec<String>,GameError>{
        match action {
            GameAction::Start|GameAction::SetFighterRules{..}|GameAction::SetFighterMode{..} if actor!=host=>Err(GameError::new("not_host","只有房主可以操作")),
            GameAction::Start|GameAction::SetFighterRules{..}|GameAction::SetFighterMode{..} if self.phase==FighterPhase::Playing=>Err(GameError::new("wrong_phase","对局进行中")),
            GameAction::Start=>{
                if seats.len()<self.minimum_players(){return Err(GameError::new("not_enough_players",format!("当前模式至少需要 {} 名玩家",self.minimum_players())));}
                let n=seats.len().min(FIGHTER_MAX_PLAYERS);
                let mut red=0;let mut blue=0;
                self.fighters=seats.iter().take(n).enumerate().map(|(i,p)|{
                    let team=self.team_for(i);
                    let x=match team{
                        Some(FighterTeam::Crimson)=>{let x=160.+170.*red as f32;red+=1;x},
                        Some(FighterTeam::Indigo)=>{let x=840.-170.*blue as f32;blue+=1;x},
                        None=>130.+740.*i as f32/(n-1) as f32,
                    };
                    Fighter::new(p.clone(),x,if x<500.{1}else{-1},self.style_for(p,i),team)
                }).collect();
                self.round_mode=self.mode;self.phase=FighterPhase::Playing;self.deadline=now+self.secs as u64*1000;self.last_tick=now;self.seq=0;
                self.winner=None;self.winning_team=None;self.result=None;self.pending=None;
                Ok(vec![if self.mode==FighterMode::Teams{"2v2 开战！队友免伤，整队击倒或剩余生命值最高的队伍获胜".into()}
                    else{"纸上擂台开战！最后存活或限时生命值最高者获胜".into()}])
            }
            GameAction::SetFighterMode{mode,team_pattern}=>{
                if team_pattern>2 {return Err(GameError::new("bad_team_pattern","分组方式无效"));}
                self.mode=mode;self.team_pattern=team_pattern;
                Ok(vec![if mode==FighterMode::Teams{"房主切换为 2v2 组队格斗，准备状态已重置".into()}else{"房主切换为自由乱斗，准备状态已重置".into()}])
            }
            GameAction::SelectFighter{style}=>{
                if self.phase==FighterPhase::Playing{return Err(GameError::new("wrong_phase","对局中不能换角色"));}
                if !seats.contains(actor){return Err(GameError::new("spectator","仅房间玩家可选择角色"));}
                self.selections.insert(actor.clone(),style);
                Ok(vec![])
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
        let old=if now.saturating_sub(f.input_at)<=STALE_MS {f.input}else{FighterInput::default()};
        f.buffer.latch(old,input,now);
        f.input=input;f.input_at=now;true
    }
    fn on_player_removed(&mut self,_:&[PlayerId],player:&PlayerId,now:u64)->Vec<String>{
        self.selections.remove(player);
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
            mode:Some(self.mode),round_mode:Some(self.round_mode),team_pattern:self.team_pattern,winning_team:self.winning_team,
            selections:seats.iter().enumerate().map(|(i,p)|FighterSelection{player:p.clone(),style:self.style_for(p,i),team:self.team_for(i)}).collect(),
            winner:self.winner.clone(),result_text:self.result.clone(),can_start:actor==host&&seats.len()>=self.minimum_players()&&self.phase!=FighterPhase::Playing,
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
    #[test]
    fn choose_style_before_start_and_lock_during_play() {
        let seats=vec!["a".into(),"b".into()];
        let mut g=FighterGame::new();
        g.handle(&seats,&seats[0],&seats[1],GameAction::SelectFighter{style:FighterStyle::Bamboo},1000).unwrap();
        g.handle(&seats,&seats[0],&seats[0],GameAction::Start,1100).unwrap();
        assert_eq!(g.fighters[1].e.style,FighterStyle::Bamboo);
        assert!(g.handle(&seats,&seats[0],&seats[1],GameAction::SelectFighter{style:FighterStyle::Violet},1200).is_err());
        assert!(moves(FighterStyle::Violet).speed>moves(FighterStyle::Bamboo).speed);
    }

    #[test]
    fn brief_tap_is_buffered_and_confirm_can_cancel() {
        let(mut g,s)=started(2);
        g.fighters[0].e.x=450.;g.fighters[1].e.x=510.;
        g.fighter_input(&s[0],FighterInput{punch:true,..Default::default()},1010);
        g.fighter_input(&s[0],FighterInput::default(),1014);
        g.step(1033);
        assert_eq!(g.fighters[0].e.pose,FighterPose::Punch);
        g.step(1133);
        assert!(g.fighters[0].attack.unwrap().confirmed);
        g.fighter_input(&s[0],FighterInput{kick:true,..Default::default()},1140);
        g.fighter_input(&s[0],FighterInput::default(),1144);
        g.step(1166);
        assert_eq!(g.fighters[0].e.pose,FighterPose::Kick);
    }

    #[test]
    fn bamboo_radial_special_and_guard_are_distinct() {
        let(mut g,s)=started(3);
        g.fighters[1].e.style=FighterStyle::Bamboo;
        g.fighters[0].e.x=410.;g.fighters[1].e.x=500.;g.fighters[2].e.x=590.;
        g.fighters[1].e.energy=60;
        g.fighter_input(&s[1],FighterInput{special:true,..Default::default()},1000);
        g.step(1033);let tick=g.step(1400).fighter_tick.unwrap();
        assert_eq!(tick.hits.len(),2);
        assert_eq!(g.fighters[0].e.hp,75);assert_eq!(g.fighters[2].e.hp,75);
        assert_eq!(g.fighters[1].e.combo,1);assert_eq!(g.fighters[1].e.energy,14);
        assert!(moves(FighterStyle::Bamboo).guard_divisor>moves(FighterStyle::Vermilion).guard_divisor);
    }

    fn team_started(pattern:u8)->(FighterGame,Vec<PlayerId>){
        let seats=(0..4).map(|i|format!("p{i}")).collect::<Vec<_>>();
        let mut g=FighterGame::new();
        g.handle(&seats,&seats[0],&seats[0],GameAction::SetFighterMode{mode:FighterMode::Teams,team_pattern:pattern},100).unwrap();
        g.handle(&seats,&seats[0],&seats[0],GameAction::Start,1000).unwrap();
        (g,seats)
    }
    #[test]
    fn team_mode_requires_four_and_host_controls_pairing(){
        let seats=vec!["a".into(),"b".into(),"c".into()];
        let mut g=FighterGame::new();
        assert!(g.handle(&seats,&seats[0],&seats[1],GameAction::SetFighterMode{mode:FighterMode::Teams,team_pattern:0},100).is_err());
        g.handle(&seats,&seats[0],&seats[0],GameAction::SetFighterMode{mode:FighterMode::Teams,team_pattern:2},100).unwrap();
        assert_eq!(g.minimum_players(),4);
        assert_eq!(g.handle(&seats,&seats[0],&seats[0],GameAction::Start,1000).unwrap_err().code,"not_enough_players");
        for pattern in 0..3 {
            let(g,s)=team_started(pattern);
            let partner=match pattern{1=>1,2=>3,_=>2};
            assert_eq!(g.fighters[partner].e.team,g.fighters[0].e.team);
            assert_eq!(g.fighters.iter().filter(|f|f.e.team==Some(FighterTeam::Crimson)).count(),2);
            assert!(!s.is_empty());
        }
    }
    #[test]
    fn teammates_ignore_attack_and_team_wins_as_a_unit(){
        let(mut g,s)=team_started(0);
        g.fighters[0].e.x=400.;g.fighters[2].e.x=445.;g.fighters[1].e.x=460.;g.fighters[3].e.x=850.;
        g.fighter_input(&s[0],FighterInput{punch:true,..Default::default()},1000);
        g.step(1033);let frame=g.step(1160).fighter_tick.unwrap();
        assert!(frame.hits.iter().any(|h|h.target==s[1]));
        assert!(frame.hits.iter().all(|h|h.target!=s[2]));
        assert_eq!(g.fighters[2].e.hp,100);
        g.on_player_removed(&s,&s[1],1200);
        assert!(g.needs_realtime());
        g.on_player_removed(&s,&s[3],1300);
        let result=g.take_outcome().unwrap();
        assert_eq!(result.winner_label.as_deref(),Some("朱砂队"));
        assert!(result.winner.is_none());
        assert_eq!(result.awards.iter().map(|p|p.points).collect::<Vec<_>>(),vec![30,10,30,10]);
        assert!(g.take_outcome().is_none());
    }
    #[test]
    fn timeout_sums_whole_team_and_mode_change_preserves_previous_result(){
        let(mut g,s)=team_started(1);
        // Red's strongest fighter is weaker than Blue's, but red's total is higher.
        g.fighters[0].e.hp=60;g.fighters[1].e.hp=60;g.fighters[2].e.hp=100;g.fighters[3].e.hp=10;
        g.step(91000);
        assert_eq!(g.winning_team,Some(FighterTeam::Crimson));
        g.handle(&s,&s[0],&s[0],GameAction::SetFighterMode{mode:FighterMode::Solo,team_pattern:0},92000).unwrap();
        assert_eq!(g.round_mode,FighterMode::Teams);
        assert_eq!(g.take_outcome().unwrap().winner_label.as_deref(),Some("朱砂队"));
        let(mut draw,_)=team_started(2);
        draw.step(91000);
        assert!(draw.take_outcome().unwrap().awards.iter().all(|p|p.points==POINTS_DRAW));
    }

}
