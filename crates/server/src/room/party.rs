//! Room-level multi-game party. Global match settlement stays independent.
use engine::{GameError, MatchOutcome};
use protocol::{GameKind, PartyAward, PartyPhase, PartyRound, PartyScore, PartyView, PARTY_BREAK_MS};
use super::Room;

pub(super) struct PartySeries {
    view: PartyView,
    previous_wait_ready:bool,
}

fn eligible(count:usize)->Vec<GameKind>{
    [GameKind::Gomoku,GameKind::DrawGuess,GameKind::Undercover,GameKind::Tank,GameKind::Fighter]
        .into_iter().filter(|g|count>=g.min_players()&&count<=g.max_players()&&(*g!=GameKind::Gomoku||count==2)).collect()
}
fn station_points(points:i64)->u32{
    if points>=30 {3}else if points>=15 {2}else if points>0 {1}else{0}
}

impl Room {
    pub fn party_active(&self)->bool{
        self.party.as_ref().is_some_and(|p|matches!(p.view.phase,PartyPhase::Active|PartyPhase::Between))
    }
    pub fn party_between(&self)->bool{
        self.party.as_ref().is_some_and(|p|p.view.phase==PartyPhase::Between)
    }
    pub(super) fn party_view(&self)->Option<PartyView>{self.party.as_ref().map(|p|p.view.clone())}
    pub(super) fn party_plan(&self)->Vec<GameKind>{eligible(self.players.len())}

    fn verify_party_host(&self,actor:&str)->Result<(),GameError>{
        if actor!=self.host||!self.slot(actor).is_some_and(|p|p.online()){
            return Err(GameError::new("not_host","只有在线房主可以管理派对赛"));
        }
        Ok(())
    }

    pub fn start_party(&mut self,actor:&str,games:Vec<GameKind>,now:u64)->Result<(),GameError>{
        self.verify_party_host(actor)?;
        if self.party_active(){return Err(GameError::new("party_active","派对赛已经在进行中"));}
        if !self.can_manage_room(actor){return Err(GameError::new("wrong_phase","请在等待或结算阶段开启派对赛"));}
        let available=self.party_plan();
        let route=if games.is_empty(){available.clone()}else{games};
        if route.len()<2||route.len()>available.len()||route.iter().any(|g|!available.contains(g))||
            route.iter().enumerate().any(|(i,g)|route[..i].contains(g)){
            return Err(GameError::new("party_route","请选择至少两款适合当前人数、不重复的游戏"));
        }
        if self.players.iter().any(|p|!p.online()){
            return Err(GameError::new("party_offline","请先等所有参赛者在线再开启派对赛"));
        }
        // Drain any ordinary match before creating a series, so it cannot count.
        self.settle_if_needed(now);
        if self.has_pending_settlements(){return Err(GameError::new("party_settlement","上一局积分待入账，请稍后再开启"));}
        let first=route[0];
        let scores=self.players.iter().map(|p|PartyScore{player:p.id.clone(),name:p.name.clone(),total:0}).collect();
        self.party=Some(PartySeries{
            view:PartyView{phase:PartyPhase::Active,games:route,station:0,scores,rounds:vec![],next_at_ms:0,champions:vec![],reason:None},
            previous_wait_ready:self.wait_ready,
        });
        // Fixed seats and explicit readiness across each station avoid a new
        // game starting while somebody is still reading the previous result.
        self.wait_ready=true;
        self.replace_game(crate::state::new_game(first,None,true),format!("好友派对赛开启！第 1 站：{}",first.title()),now);
        Ok(())
    }

    /// Called exactly once when the engine yields its one-time MatchOutcome.
    /// It never adds account points; the normal SQLite transaction handles that.
    pub(super) fn record_party_round(&mut self,outcome:&MatchOutcome,now:u64){
        let kind=self.kind();
        let Some(p)=self.party.as_mut()else{return};
        let v=&mut p.view;
        if v.phase!=PartyPhase::Active||v.games.get(v.station)!=Some(&kind)||v.rounds.len()!=v.station{return;}
        let awards:Vec<_>=v.scores.iter_mut().map(|score|{
            let points=outcome.awards.iter().find(|a|a.player==score.player).map(|a|station_points(a.points)).unwrap_or(0);
            score.total+=points;
            PartyAward{player:score.player.clone(),points}
        }).collect();
        v.rounds.push(PartyRound{game:kind,awards});
        let label;
        if v.station+1==v.games.len(){
            v.phase=PartyPhase::Finished;v.next_at_ms=0;
            let max=v.scores.iter().map(|s|s.total).max().unwrap_or(0);
            v.champions=v.scores.iter().filter(|s|s.total==max).map(|s|s.player.clone()).collect();
            let names=v.scores.iter().filter(|s|v.champions.contains(&s.player)).map(|s|s.name.as_str()).collect::<Vec<_>>().join("、");
            label=format!("派对赛完成！总冠军：{names}（{max} 分）");
            self.wait_ready=p.previous_wait_ready;
        }else{
            v.phase=PartyPhase::Between;v.next_at_ms=now+PARTY_BREAK_MS;
            label=format!("本站派对积分已结算，10 秒后进入 {}",v.games[v.station+1].title());
        }
        self.push_log(label,now);
    }

    fn move_party(&mut self,now:u64)->Result<(),GameError>{
        if !self.party_between(){return Err(GameError::new("party_phase","当前还不能进入下一站"));}
        self.settle_if_needed(now);
        if self.has_pending_settlements(){return Err(GameError::new("party_settlement","本站积分待入账，稍后自动换站"));}
        let p=self.party.as_mut().expect("between");
        p.view.station+=1;p.view.phase=PartyPhase::Active;p.view.next_at_ms=0;
        let game=p.view.games[p.view.station];
        let station=p.view.station+1;
        self.replace_game(crate::state::new_game(game,None,true),format!("好友派对赛第 {station} 站：{}，请全员重新准备",game.title()),now);
        Ok(())
    }
    pub fn next_party(&mut self,actor:&str,now:u64)->Result<(),GameError>{
        self.verify_party_host(actor)?;
        self.move_party(now)
    }
    pub fn advance_party(&mut self,now:u64)->bool{
        if self.party.as_ref().is_some_and(|p|p.view.phase==PartyPhase::Between&&now>=p.view.next_at_ms){
            self.move_party(now).is_ok()
        }else{false}
    }
    fn cancel_party(&mut self,reason:String,now:u64){
        if !self.party_active(){return;}
        let p=self.party.as_mut().expect("active");
        p.view.phase=PartyPhase::Cancelled;p.view.next_at_ms=0;p.view.reason=Some(reason.clone());
        p.view.champions.clear();self.wait_ready=p.previous_wait_ready;
        self.clear_ready();
        self.push_log(format!("派对赛已结束：{reason}；已完成单局战绩不受影响"),now);
    }
    pub fn cancel_party_for_departure(&mut self,name:&str,now:u64){
        self.cancel_party(format!("{name} 离开了房间"),now);
    }
    pub fn end_party(&mut self,actor:&str,now:u64)->Result<(),GameError>{
        self.verify_party_host(actor)?;
        if !self.party_active(){return Err(GameError::new("party_phase","没有进行中的派对赛"));}
        self.cancel_party("房主提前结束".into(),now);
        Ok(())
    }
}

#[cfg(test)]
mod tests{
    use super::*;
    #[test]
    fn route_requires_everyone_to_participate(){
        assert_eq!(eligible(2),vec![GameKind::Gomoku,GameKind::Tank,GameKind::Fighter]);
        assert_eq!(eligible(4),vec![GameKind::DrawGuess,GameKind::Undercover,GameKind::Tank,GameKind::Fighter]);
        assert_eq!(eligible(5),vec![GameKind::DrawGuess,GameKind::Undercover]);
        assert!(eligible(1).is_empty());
    }
    #[test]
    fn normalized_scoring(){
        assert_eq!([30,20,15,10,5,0].map(station_points),[3,2,2,1,1,0]);
    }
}
