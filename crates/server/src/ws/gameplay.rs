//! 房间内请求：房主管理、准备、切换游戏以及各游戏动作与同步。
use std::time::{Duration, Instant};
use protocol::{DrawEvent, GameAction, GameKind, ServerMsg, MAX_CHAT_LEN};
use crate::state::{now_ms, new_game};
use super::membership::{current_room, is_current_conn};
use super::{err, RequestCtx};

/// 同一连接两次「猜词 / 聊天」的最小间隔（毫秒），防止刷屏放大广播。
const GUESS_MIN_INTERVAL_MS: u64 = 250;


pub(super) async fn manage_player(req: RequestCtx<'_>, target: &str, transfer: bool) {
    let RequestCtx { state, conn_id, out, session } = req;
    let Some(arc) = current_room(state, session, out).await else { return };
    let pid = session.as_ref().unwrap().player.clone();
    let now = now_ms();
    let mut r = arc.lock().await;
    if !is_current_conn(&r, &pid, conn_id) { return; }
    let result = if transfer {
        r.transfer_host(&pid, target, now)
    } else {
        r.remove_offline(&pid, target, now)
    };
    match result {
        Ok(()) => r.broadcast(now),
        Err(e) => out.send(err(e.code, &e.message)),
    }
}

pub(super) async fn set_ready_gate(req: RequestCtx<'_>, wait_ready: bool) {
    let RequestCtx { state, conn_id, out, session } = req;
    let Some(arc) = current_room(state, session, out).await else { return };
    let pid = session.as_ref().unwrap().player.clone();
    let now = now_ms();
    let mut r = arc.lock().await;
    if !is_current_conn(&r, &pid, conn_id) { return; }
    match r.set_ready_gate(&pid, wait_ready, now) {
        Ok(()) => r.broadcast(now),
        Err(e) => out.send(err(e.code, &e.message)),
    }
}

pub(super) async fn set_host_grace(req: RequestCtx<'_>, secs: u64) {
    let RequestCtx { state, conn_id, out, session } = req;
    let Some(arc) = current_room(state, session, out).await else { return };
    let pid = session.as_ref().unwrap().player.clone();
    let now = now_ms();
    let mut r = arc.lock().await;
    if !is_current_conn(&r, &pid, conn_id) { return; }
    match r.set_host_grace(&pid, secs, now) {
        Ok(()) => r.broadcast(now),
        Err(e) => out.send(err(e.code, &e.message)),
    }
}

pub(super) async fn switch_game(req: RequestCtx<'_>, from: GameKind, game: GameKind) {
    let RequestCtx { state, conn_id, out, session } = req;
    let Some(arc) = current_room(state, session, out).await else { return };
    let pid = session.as_ref().unwrap().player.clone();
    let now = now_ms();
    let mut r = arc.lock().await;
    if !is_current_conn(&r, &pid, conn_id) { return; }
    // 切换到五子棋时也先等待，避免同桌两人即刻开局而不能再换游戏。
    let replacement = new_game(game, None, r.wait_ready || game == GameKind::Gomoku);
    match r.switch_game(&pid, from, replacement, now) {
        Ok(()) => r.broadcast(now),
        Err(e) => out.send(err(e.code, &e.message)),
    }
}

pub(super) async fn party(req:RequestCtx<'_>, games:Option<Vec<GameKind>>, end:bool) {
    let RequestCtx { state, conn_id, out, session } = req;
    let Some(arc)=current_room(state,session,out).await else{return};
    let pid=session.as_ref().unwrap().player.clone();
    let now=now_ms();
    let mut r=arc.lock().await;
    if !is_current_conn(&r,&pid,conn_id){return;}
    let result=if let Some(games)=games {r.start_party(&pid,games,now)}
    else if end {r.end_party(&pid,now)}
    else {r.next_party(&pid,now)};
    match result {Ok(())=>r.broadcast(now),Err(e)=>out.send(err(e.code,&e.message))}
}

pub(super) async fn ready(req: RequestCtx<'_>, ready: bool) {
    let RequestCtx { state, conn_id, out, session } = req;
    let Some(arc) = current_room(state, session, out).await else { return };
    let pid = session.as_ref().unwrap().player.clone();
    let now = now_ms();
    let mut r = arc.lock().await;
    if !is_current_conn(&r, &pid, conn_id) { return; }
    r.last_active = Instant::now();
    match r.set_ready(&pid, ready, now) {
        Ok(()) => r.broadcast(now),
        Err(e) => out.send(err(e.code, &e.message)),
    }
}

pub(super) async fn action(req: RequestCtx<'_>, action: GameAction) {
    let RequestCtx { state, conn_id, out, session } = req;
    let Some(arc) = current_room(state, session, out).await else { return };
    let pid = session.as_ref().unwrap().player.clone();
    let now = now_ms();
    let mut r = arc.lock().await;
    r.last_active = Instant::now();
    if !is_current_conn(&r, &pid, conn_id) {
        return;
    }
    let seats = r.seats();
    let host = r.host.clone();
    let readiness = r.readiness();
    if r.party_between() {
        out.send(err("party_between","本站已结束，请等待派对赛下一站"));
        return;
    }
    if r.party_active() && matches!(&action,GameAction::SetFighterMode{mode:protocol::FighterMode::Teams,..}) && seats.len()!=4{
        out.send(err("party_mode","只有四人派对赛可以切换 2v2 模式"));
        return;
    }
    if matches!(&action, GameAction::Start) && pid != host {
        out.send(err("not_host", "只有房主可以开始游戏"));
        return;
    }
    if matches!(&action, GameAction::Start) && readiness.enforced && readiness.open && !readiness.all_ready {
        out.send(err("players_not_ready", "请等全部参与玩家在线且准备后再开始"));
        return;
    }
    if matches!(&action, GameAction::Start) && r.kind()==GameKind::Fighter &&
        r.game.minimum_players()==4 && r.players.iter().filter(|p|p.online()).count()<4 {
        out.send(err("not_enough_online", "2v2 需要四名在线玩家"));
        return;
    }
    let reset_ready=matches!(&action,GameAction::SetFighterMode{..}|GameAction::SetFighterArena{..});
    let capture_replay = matches!(&action, GameAction::Start) && matches!(r.kind(),GameKind::Undercover|GameKind::Fighter);
    match r.game.handle(&seats, &host, &pid, action, now) {
        Ok(logs) => {
            if capture_replay { r.capture_replay_names(); }
            if reset_ready || r.game.phase_label() == "playing" { r.clear_ready(); }
            r.push_logs(logs, now);
            r.broadcast(now);
        }
        Err(e) => out.send(err(e.code, &e.message)),
    }
}

pub(super) async fn draw(req: RequestCtx<'_>, event: DrawEvent) {
    let RequestCtx { state, conn_id, out, session } = req;
    let Some(arc) = current_room(state, session, out).await else { return };
    let pid = session.as_ref().unwrap().player.clone();
    let now = now_ms();
    let mut r = arc.lock().await;
    r.last_active = Instant::now();
    if !is_current_conn(&r, &pid, conn_id) {
        return;
    }
    let accepted = r.game.draw(&pid, event.clone());
    if accepted {
        // 画手本人本地就是新版本；其他人的增量送达后也标记同步
        r.mark_strokes_synced(&pid);
    }
    if !accepted {
        // 被拒（超出笔画预算 / 坏数据 / 不在作画阶段）：画手本地可能多画了一笔或已落后，
        // 只给他补一份完整笔画快照让它回滚校准，不打扰其他人
        r.send_full_state(&pid, now);
        return;
    }
    // 慢客户端不会静默漏笔画：队列满会被踢下线，重连后通过 room_state 补全 strokes
    if r.send_others(&pid, ServerMsg::Draw { event }) > 0 {
        r.broadcast(now);
    }
}

pub(super) async fn tank_input(req: RequestCtx<'_>, dir: Option<u8>, fire: bool) {
    let RequestCtx { state, conn_id, out, session } = req;
    let Some(arc) = current_room(state, session, out).await else { return };
    let pid = session.as_ref().unwrap().player.clone();
    let mut r = arc.lock().await;
    r.last_active = Instant::now();
    if !is_current_conn(&r, &pid, conn_id) {
        return;
    }
    // 只更新意图（方向 + 是否按住开火），不触发全量广播；位置由 30Hz 实时循环权威模拟
    r.game.tank_input(&pid, dir, fire);
}

pub(super) async fn fighter_input(req: RequestCtx<'_>, input: protocol::FighterInput) {
    let RequestCtx { state, conn_id, out, session } = req;
    let Some(arc) = current_room(state, session, out).await else { return };
    let pid = session.as_ref().unwrap().player.clone();
    let mut r = arc.lock().await;
    if !is_current_conn(&r, &pid, conn_id) { return; }
    r.last_active = Instant::now();
    r.game.fighter_input(&pid, input, now_ms());
}

pub(super) async fn guess(req: RequestCtx<'_>, last_guess: &mut Option<Instant>, text: String) {
    let RequestCtx { state, conn_id, out, session } = req;
    // 同一连接 250ms 内只接受一条猜词/聊天：超限直接提示，不进日志也不广播
    if let Some(t) = *last_guess {
        if t.elapsed() < Duration::from_millis(GUESS_MIN_INTERVAL_MS) {
            out.send(err("throttled", "发得太快了，稍等一下再发"));
            return;
        }
    }
    *last_guess = Some(Instant::now());
    let Some(arc) = current_room(state, session, out).await else { return };
    let pid = session.as_ref().unwrap().player.clone();
    let now = now_ms();
    let mut r = arc.lock().await;
    r.last_active = Instant::now();
    if !is_current_conn(&r, &pid, conn_id) {
        return;
    }
    match r.game.kind() {
        // 你画我猜（猜词）与谁是卧底（描述发言/讨论聊天）都交给引擎处理
        GameKind::DrawGuess | GameKind::Undercover => match r.game.guess(&pid, &text, now) {
            Ok(logs) => {
                r.push_logs(logs, now);
                r.broadcast(now);
            }
            Err(e) => out.send(err(e.code, &e.message)),
        },
        _ => {
            let clean: String = text
                .trim()
                .chars()
                .filter(|c| !c.is_control())
                .take(MAX_CHAT_LEN)
                .collect();
            if clean.is_empty() {
                return;
            }
            let name = r.name_of(&pid).unwrap_or("?").to_string();
            r.push_log(format!("{name}：{clean}"), now);
            r.broadcast(now);
        }
    }
}

pub(super) async fn sync(req: RequestCtx<'_>) {
    let RequestCtx { state, conn_id, out, session } = req;
    let Some(arc) = current_room(state, session, out).await else { return };
    let pid = session.as_ref().unwrap().player.clone();
    let now = now_ms();
    let mut r = arc.lock().await;
    r.last_active = Instant::now();
    if !is_current_conn(&r, &pid, conn_id) {
        return;
    }
    r.send_full_state(&pid, now);
}
