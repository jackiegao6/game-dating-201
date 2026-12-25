//! WebSocket 连接：读循环、写循环（同一任务 select）、消息分发、断线清理。

use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::extract::ws::{CloseFrame, Message, Utf8Bytes, WebSocket, WebSocketUpgrade};
use axum::extract::State;
use axum::response::Response;
use futures_util::{SinkExt, StreamExt};
use protocol::*;
use tokio::sync::mpsc;

use crate::room::{Conn, Outbox, OutMsg, PlayerSlot, Room};
use crate::state::{gen_room_code, gen_token, next_conn_id, now_ms, random_u64, remove_player, AppState};
use crate::store::{Store,UserRow};
use crate::auth::AuthError;
use engine::draw_guess::DrawGuess;
use engine::gomoku::Gomoku;
use engine::tank::TankGame;
use engine::undercover::Undercover;
use engine::Game;

/// 单条 WS 消息上限（默认 64MiB 太大）。出站最大的是你画我猜全量快照：
/// 引擎侧把一轮笔画点数预算限制在 18000 点（JSON 约 360KB），512KB 足够容纳
/// 合法快照，同时挡住恶意大帧占内存。
const WS_MAX_MESSAGE_BYTES: usize = 512 * 1024;
/// 同一连接两次「猜词 / 聊天」的最小间隔（毫秒），防止刷屏放大广播。
const GUESS_MIN_INTERVAL_MS: u64 = 250;

pub async fn ws_handler(ws: WebSocketUpgrade, State(state): State<AppState>) -> Response {
    let ws = ws
        .max_message_size(WS_MAX_MESSAGE_BYTES)
        .max_frame_size(WS_MAX_MESSAGE_BYTES);
    ws.on_upgrade(move |socket| handle_socket(socket, state))
}

struct Session {
    room: String,
    player: PlayerId,
    conn_id: u64,
    user_id:String,
    auth_epoch:u64,
}

fn revoked(state:&AppState,session:&Option<Session>)->bool{
    session.as_ref().is_some_and(|s|!state.store.is_epoch_current(&s.user_id,s.auth_epoch))
}
fn auth_err(e:AuthError)->ServerMsg{
    if let AuthError::Store(ref detail)=e{tracing::error!("账号存储失败: {detail}");}
    err(e.code(),e.message())
}

async fn pin_job(state:&AppState, job:impl FnOnce(&Store)->Result<UserRow,AuthError>+Send+'static)->Result<UserRow,AuthError>{
    let permit=state.auth_permits.clone().try_acquire_owned().map_err(|_|AuthError::Busy)?;
    let store=state.store.clone();
    tokio::task::spawn_blocking(move||{let _permit=permit;job(&store)}).await
        .map_err(|_|AuthError::Store("PIN worker 异常".into()))?
}

fn err(code: &str, message: &str) -> ServerMsg {
    ServerMsg::Error { code: code.to_string(), message: message.to_string() }
}

async fn handle_socket(socket: WebSocket, state: AppState) {
    let (mut sink, mut stream) = socket.split();
    let (tx, mut rx) = mpsc::channel::<OutMsg>(256);
    let out = Outbox(tx);
    let conn_id = next_conn_id();
    let mut session: Option<Session> = None;
    let mut last_guess: Option<Instant> = None;
    let mut last_seen = Instant::now();
    let mut ping_timer = tokio::time::interval(Duration::from_secs(15));
    ping_timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

    loop {
        if revoked(&state,&session){
            let _=sink.send(Message::Close(Some(CloseFrame{code:4002,reason:Utf8Bytes::from_static("account credentials changed")}))).await;
            break;
        }
        tokio::select! {
            biased;
            _ = ping_timer.tick() => {
                // 45 秒内没收到任何帧（含 Pong）视为死连接
                if last_seen.elapsed() > Duration::from_secs(45) {
                    break;
                }
                if sink.send(Message::Ping(Default::default())).await.is_err() {
                    break;
                }
            }
            outgoing = rx.recv() => {
                if revoked(&state,&session){
                    let _=sink.send(Message::Close(Some(CloseFrame{code:4002,reason:Utf8Bytes::from_static("account credentials changed")}))).await;
                    break;
                }
                match outgoing {
                    Some(OutMsg::Msg(msg)) => {
                        let Ok(text) = serde_json::to_string(&msg) else { continue };
                        if sink.send(Message::Text(text.into())).await.is_err() {
                            break;
                        }
                    }
                    Some(OutMsg::Close(code)) => {
                        // 带关闭码通知对端原因：4001 = 被同账号的另一个连接顶替，前端据此不再自动重连
                        let frame = CloseFrame { code, reason: Utf8Bytes::from_static("replaced") };
                        let _ = sink.send(Message::Close(Some(frame))).await;
                        break;
                    }
                    None => {
                        let _ = sink.send(Message::Close(None)).await;
                        break;
                    }
                }
            }
            incoming = stream.next() => {
                last_seen = Instant::now();
                match incoming {
                    Some(Ok(Message::Text(text))) => {
                        let text = text.to_string();
                        handle_text(&state, conn_id, &out, &mut session, &mut last_guess, &text).await;
                    }
                    Some(Ok(Message::Ping(payload))) => {
                        let _ = sink.send(Message::Pong(payload)).await;
                    }
                    Some(Ok(Message::Pong(_))) => {}
                    Some(Ok(Message::Binary(_))) => {}
                    Some(Ok(Message::Close(_))) | None => break,
                    Some(Err(_)) => break,
                }
            }
        }
    }

    if let Some(s) = session.take() {
        detach(&state, &s).await;
    }
}

/// 连接断开：把该连接对应的玩家标记为离线（保留座位等待重连）。
/// 若该玩家已被新连接顶替或已被移除，则什么都不做。
async fn detach(state: &AppState, s: &Session) {
    let Some(arc) = state.get_room(&s.room).await else { return };
    let now = now_ms();
    let mut r = arc.lock().await;
    let is_current = r
        .slot(&s.player)
        .and_then(|p| p.conn.as_ref())
        .map(|c| c.id == s.conn_id)
        .unwrap_or(false);
    if !is_current {
        return;
    }
    if let Some(slot) = r.slot_mut(&s.player) {
        slot.conn = None;
        slot.ready = false;
        slot.offline_since = Some(Instant::now());
    }
    r.push_log(format!("@{} 掉线了，等待重连", s.player), now);
    r.broadcast(now);
}

fn new_game(kind: GameKind, time: Option<TimeControl>, wait_ready: bool) -> Box<dyn Game> {
    match kind {
        GameKind::Gomoku => {
            let mut g = Gomoku::new();
            g.set_auto_start(!wait_ready);
            if let Some(t) = time {
                g.configure(t.total_secs, t.move_secs);
            }
            Box::new(g)
        }
        GameKind::DrawGuess => Box::new(DrawGuess::new(random_u64())),
        GameKind::Tank => Box::new(TankGame::new(random_u64())),
        GameKind::Undercover => Box::new(Undercover::new(random_u64())),
    }
}

async fn handle_text(
    state: &AppState,
    conn_id: u64,
    out: &Outbox,
    session: &mut Option<Session>,
    last_guess: &mut Option<Instant>,
    text: &str,
) {
    let msg: ClientMsg = match serde_json::from_str(text) {
        Ok(m) => m,
        Err(_) => {
            // Never log malformed login input: it may contain plaintext PIN or token.
            tracing::debug!("bad client json");
            out.send(err("bad_json", "消息格式错误"));
            return;
        }
    };

    match msg {
        ClientMsg::Create { game, name, time, password, user_token, wait_ready } => {
            if session.is_some() {
                out.send(err("already_in_room", "你已经在房间里了"));
                return;
            }
            let user = match resolve_user(state, user_token.as_deref(), &name) {
                Ok(u) => u,
                Err(m) => {
                    out.send(m);
                    return;
                }
            };
            if !state.store.is_epoch_current(&user.id,user.auth_epoch){
                out.send(auth_err(AuthError::InvalidToken));return;
            }
            let name = user.nickname.clone();
            let password = normalize_password(password.as_deref());
            let now = now_ms();
            let mut rooms = state.rooms.lock().await;
            let mut code = gen_room_code();
            for _ in 0..32 {
                if !rooms.contains_key(&code) {
                    break;
                }
                code = gen_room_code();
            }
            let mut room = Room::with_store(code.clone(), new_game(game, time, wait_ready), state.store.clone());
            room.wait_ready = wait_ready;
            room.configure_host_grace_limit(state.config.offline_keep_secs);
            let locked = password.is_some();
            room.password = password;
            let pid: PlayerId = format!("p{}", room.next_pid);
            room.next_pid += 1;
            let token = gen_token();
            room.players.push(PlayerSlot {
                id: pid.clone(),
                name,
                token: token.clone(),
                user_id: user.id.clone(),
                auth_epoch:user.auth_epoch,
                points: user.points,
                ready: false,
                conn: Some(Conn { id: conn_id, out: out.clone(), synced_strokes_rev: None }),
                offline_since: None,
            });
            room.host = pid.clone();
            let seats = room.seats();
            let logs = room.game.on_seats_changed(&seats, now);
            room.push_log(format!("@{pid} 创建了房间{}", if locked { "（已设房间密码）" } else { "" }), now);
            room.push_logs(logs, now);
            // 先把 welcome 放进本连接的发送队列，再把房间挂进注册表，保证客户端先收到凭证再收到快照
            *session = Some(Session { room: code.clone(), player: pid.clone(), conn_id, user_id:user.id.clone(),auth_epoch:user.auth_epoch });
            out.send(ServerMsg::Welcome {
                room: code.clone(),
                player_id: pid,
                token,
                resumed: false,
                user: Some(user.profile()),
                user_token: Some(user.token.clone()),
            });
            let arc = Arc::new(tokio::sync::Mutex::new(room));
            rooms.insert(code, arc.clone());
            drop(rooms);
            let mut r = arc.lock().await;
            r.last_active = Instant::now();
            r.broadcast(now);
        }

        ClientMsg::Join { room: room_code, name, token, password, user_token } => {
            let code = normalize_room_code(&room_code);
            join_room(state, conn_id, out, session, code, name, token, password, user_token).await;
        }

        ClientMsg::Login { nickname, token, pin } => {
            let user = if let Some(u)=token.as_deref().map(str::trim).filter(|t|!t.is_empty()).and_then(|t|state.store.user_by_token(t)){
                Ok(u)
            } else if let Some(name)=nickname.as_deref().and_then(sanitize_name){
                if let Some(pin)=pin {
                    let now=now_ms();
                    pin_job(state,move|store|store.login_with_pin(&name,&pin,now)).await
                } else { state.store.login_nickname(&name,now_ms()) }
            } else {
                out.send(err("unknown_user","用户不存在或凭证失效，请重新输入昵称"));return;
            };
            match user{
                Ok(u) if state.store.is_epoch_current(&u.id,u.auth_epoch)=>out.send(ServerMsg::LoggedIn{user:u.profile(),token:u.token}),
                Ok(_)=>out.send(auth_err(AuthError::InvalidToken)),
                Err(e)=>out.send(auth_err(e)),
            }
        }

        ClientMsg::SetAccountPin { token, current_pin, new_pin, disable } => {
            if session.is_some(){out.send(err("wrong_phase","请先返回大厅再修改账号 PIN"));return;}
            let now=now_ms();
            let result=pin_job(state,move|store|store.set_account_pin(&token,current_pin.as_deref(),new_pin.as_deref(),disable,now)).await;
            match result {
                Ok(user)=>{
                    // Revoke existing game sockets but keep their seats for authenticated recovery.
                    for (_,arc) in state.room_list().await{
                        let mut room=arc.lock().await;
                        if room.revoke_stale_connections(){room.broadcast(now_ms());}
                    }
                    if state.store.is_epoch_current(&user.id,user.auth_epoch){
                        out.send(ServerMsg::AccountPinChanged{user:user.profile(),token:user.token});
                    } else { out.send(auth_err(AuthError::InvalidToken)); }
                }
                Err(e)=>out.send(auth_err(e)),
            }
        }

        ClientMsg::ListMatches => {
            match state.store.recent_matches(20) {
                Ok(matches) => out.send(ServerMsg::MatchList { matches }),
                Err(e) => { tracing::warn!("{e}"); out.send(err("store_error", "战绩暂不可用，请稍后重试")); }
            }
        }

        ClientMsg::ListLeaderboard => {
            match state.store.leaderboard(20) {
                Ok(entries) => out.send(ServerMsg::Leaderboard { entries }),
                Err(e) => { tracing::warn!("{e}"); out.send(err("store_error", "积分榜暂不可用，请稍后重试")); }
            }
        }

        ClientMsg::ListPlayerMatches { nickname, game, page } => {
            let clean = sanitize_name(&nickname).unwrap_or_default();
            match state.store.player_archive(&clean, game, page) {
                Ok(archive) => out.send(ServerMsg::PlayerMatches {
                    nickname:clean, matches:archive.matches, profile:Some(archive.profile),
                    results:archive.results, game, page, has_more:archive.has_more,
                }),
                Err(e) => { tracing::warn!("{e}"); out.send(err("store_error", "个人战绩暂不可用，请稍后重试")); }
            }
        }

        ClientMsg::ListRooms { game } => {
            let arcs = state.room_list().await;
            let mut rooms = Vec::new();
            for (_, arc) in arcs {
                let r = arc.lock().await;
                // 空房、以及全员离线（等待回收）的房间不展示，避免列表里出现"鬼房"
                if r.players.is_empty() || !r.has_online() || game.is_some_and(|g| g != r.kind()) {
                    continue;
                }
                rooms.push(r.summary());
            }
            // 先展示还有座位、尚未开局的房间，再按在线人数与房间码排序。
            rooms.sort_by(|a, b| (a.players >= a.max_players).cmp(&(b.players >= b.max_players))
                .then_with(|| (a.phase == "playing").cmp(&(b.phase == "playing")))
                .then_with(|| b.online_players.cmp(&a.online_players))
                .then_with(|| a.room.cmp(&b.room)));
            rooms.truncate(60);
            out.send(ServerMsg::RoomList { rooms, game });
        }

        ClientMsg::QuickJoin { name, game, user_token } => {
            if session.is_some() {
                out.send(err("already_in_room", "你已经在房间里了"));
                return;
            }
            let has_user_token = user_token
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .is_some_and(|t| state.store.user_by_token(t).is_some());
            if sanitize_name(&name).is_none() && !has_user_token {
                out.send(err("bad_name", "昵称不能为空"));
                return;
            }
            // 候选：公开（无密码）、未满员、游戏匹配；优先还在等开局的房间，其次人数少的
            let mut candidates: Vec<(u8, usize, String)> = Vec::new();
            for (code, arc) in state.room_list().await {
                let r = arc.lock().await;
                if r.password.is_some() || r.players.is_empty() || !r.has_online() {
                    continue;
                }
                if game.is_some_and(|g| g != r.game.kind()) {
                    continue;
                }
                if r.players.len() >= r.game.kind().max_players() {
                    continue;
                }
                let pri = if r.game.phase_label() == "playing" { 1u8 } else { 0u8 };
                candidates.push((pri, r.players.len(), code));
            }
            candidates.sort();
            let Some((_, _, code)) = candidates.into_iter().next() else {
                out.send(err("no_room", "暂时没有可以加入的公开房间，自己建一个吧"));
                return;
            };
            join_room(state, conn_id, out, session, code, name, None, None, user_token).await;
        }

        ClientMsg::TransferHost { ref target } | ClientMsg::RemoveOffline { ref target } => {
            let Some(arc) = current_room(state, session, out).await else { return };
            let pid = session.as_ref().unwrap().player.clone();
            let now = now_ms();
            let mut r = arc.lock().await;
            if !is_current_conn(&r, &pid, conn_id) { return; }
            let result = if matches!(&msg, ClientMsg::TransferHost { .. }) {
                r.transfer_host(&pid, target, now)
            } else {
                r.remove_offline(&pid, target, now)
            };
            match result {
                Ok(()) => r.broadcast(now),
                Err(e) => out.send(err(e.code, &e.message)),
            }
        }

        ClientMsg::SetReadyGate { wait_ready } => {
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

        ClientMsg::SetHostGrace { secs } => {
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

        ClientMsg::SwitchGame { from, game } => {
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

        ClientMsg::Ready { ready } => {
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

        ClientMsg::Action { action } => {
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
            if matches!(&action, GameAction::Start) && pid != host {
                out.send(err("not_host", "只有房主可以开始游戏"));
                return;
            }
            if matches!(&action, GameAction::Start) && readiness.enforced && readiness.open && !readiness.all_ready {
                out.send(err("players_not_ready", "请等全部参与玩家在线且准备后再开始"));
                return;
            }
            let capture_replay = matches!(&action, GameAction::Start) && r.kind() == GameKind::Undercover;
            match r.game.handle(&seats, &host, &pid, action, now) {
                Ok(logs) => {
                    if capture_replay { r.capture_replay_names(); }
                    if r.game.phase_label() == "playing" { r.clear_ready(); }
                    r.push_logs(logs, now);
                    r.broadcast(now);
                }
                Err(e) => out.send(err(e.code, &e.message)),
            }
        }

        ClientMsg::Draw(event) => {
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

        ClientMsg::TankInput { dir, fire } => {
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

        ClientMsg::Guess { text } => {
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

        ClientMsg::Leave => {
            let Some(s) = session.take() else { return };
            let Some(arc) = state.get_room(&s.room).await else { return };
            let now = now_ms();
            let empty;
            {
                let mut r = arc.lock().await;
                if !is_current_conn(&r, &s.player, conn_id) {
                    return;
                }
                remove_player(&mut r, &s.player, now);
                empty = r.players.is_empty() && !r.has_pending_settlements();
                if !empty {
                    r.broadcast(now);
                }
            }
            if empty {
                state.rooms.lock().await.remove(&s.room);
            }
            out.send(ServerMsg::Notice { text: "已离开房间".to_string() });
        }

        ClientMsg::Sync => {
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

        ClientMsg::Ping => {
            out.send(ServerMsg::Pong);
        }
    }
}

/// 房间密码规整：去首尾空白、截断到 32 个字符；空串视为未设置。
fn normalize_password(raw: Option<&str>) -> Option<String> {
    let cleaned: String = raw?.trim().chars().filter(|c| !c.is_control()).take(32).collect();
    if cleaned.is_empty() { None } else { Some(cleaned) }
}

/// 解析用户身份：优先用 `user_token`（浏览器缓存的登录凭证）；否则按昵称查找或创建（昵称全局唯一）。
/// 带有效 user_token 时忽略客户端传来的昵称（以账户昵称为准）。
fn resolve_user(state: &AppState, user_token: Option<&str>, name: &str) -> Result<UserRow, ServerMsg> {
    if let Some(t) = user_token.map(str::trim).filter(|s| !s.is_empty()) {
        if let Some(u) = state.store.user_by_token(t) {
            return Ok(u);
        }
    }
    let Some(clean) = sanitize_name(name) else {
        return Err(err("bad_name", "昵称不能为空"));
    };
    state.store.login_nickname(&clean, now_ms()).map_err(auth_err)
}

/// 把已有座位（按房间 token 或同一用户身份）恢复到新连接上：顶掉旧连接、返回 resumed 的 Welcome 并广播。
#[allow(clippy::too_many_arguments)]
fn resume_slot(
    r: &mut Room,
    idx: usize,
    user: UserRow,
    state: &AppState,
    conn_id: u64,
    out: &Outbox,
    code: &str,
    session: &mut Option<Session>,
    now: u64,
) {
    if !state.store.is_epoch_current(&user.id,user.auth_epoch){
        out.send(auth_err(AuthError::InvalidToken));return;
    }
    let pid = r.players[idx].id.clone();
    if r.players[idx].auth_epoch!=user.auth_epoch{
        r.players[idx].token=gen_token();
        r.players[idx].auth_epoch=user.auth_epoch;
    }
    let tok = r.players[idx].token.clone();
    let was_offline = r.players[idx].conn.is_none();
    if let Some(old) = r.players[idx].conn.take() {
        if old.id != conn_id {
            // 4001：座位被同一账号的新连接接管，旧连接不再自动重连
            old.out.close(4001);
        }
    }
    r.players[idx].conn = Some(Conn { id: conn_id, out: out.clone(), synced_strokes_rev: None });
    r.players[idx].offline_since = None;
    // Only return the user credential that was actually authorized in this request.
    r.players[idx].points=user.points;
    if was_offline {
        r.push_log(format!("@{pid} 重连成功"), now);
    }
    *session = Some(Session { room: code.to_string(), player: pid.clone(), conn_id,user_id:user.id.clone(),auth_epoch:user.auth_epoch });
    out.send(ServerMsg::Welcome {
        room: code.to_string(),
        player_id: pid,
        token: tok,
        resumed: true,
        user:Some(user.profile()),
        user_token:Some(user.token),
    });
    r.broadcast(now);
}

/// 加入（或凭 token / 同用户身份恢复）房间。`Join` 与 `QuickJoin` 共用。
#[allow(clippy::too_many_arguments)]
async fn join_room(
    state: &AppState,
    conn_id: u64,
    out: &Outbox,
    session: &mut Option<Session>,
    code: String,
    name: String,
    token: Option<String>,
    password: Option<String>,
    user_token: Option<String>,
) {
    if session.is_some() {
        out.send(err("already_in_room", "你已经在房间里了"));
        return;
    }
    let token = token.unwrap_or_default();
    // 无房间 token 的首次加入先校验昵称（除非带了有效的用户凭证），再查房间；带 token 的重连不需要昵称
    let has_user_token = user_token
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .is_some_and(|t| state.store.user_by_token(t).is_some());
    if token.is_empty() && sanitize_name(&name).is_none() && !has_user_token {
        out.send(err("bad_name", "昵称不能为空"));
        return;
    }
    let Some(arc) = state.get_room(&code).await else {
        out.send(err("room_not_found", "房间不存在或已解散，请核对房间码"));
        return;
    };
    let now = now_ms();
    let mut r = arc.lock().await;
    if r.players.is_empty() && r.has_pending_settlements() {
        out.send(err("room_not_found", "房间已结束，正在完成后台结算"));
        return;
    }
    r.last_active = Instant::now();

    // 1) 凭房间重连 token 恢复原座位（无需密码）
    if !token.is_empty() {
        if let Some(idx) = r.players.iter().position(|p| p.token == token) {
            let Some(user)=state.store.user_by_id(&r.players[idx].user_id) else{
                out.send(auth_err(AuthError::InvalidToken));return;
            };
            // A room token alone must never reveal a protected (or rotated) account token.
            if (user.pin_enabled||r.players[idx].auth_epoch!=user.auth_epoch)&&
                user_token.as_deref()!=Some(user.token.as_str()){
                out.send(auth_err(if user.pin_enabled{AuthError::PinRequired}else{AuthError::InvalidToken}));return;
            }
            resume_slot(&mut r, idx, user,state, conn_id, out, &code, session, now);
            return;
        }
    }

    // 2) 解析用户身份（用户凭证优先，否则按昵称查找/创建）
    let user = match resolve_user(state, user_token.as_deref(), &name) {
        Ok(u) => u,
        Err(m) => {
            out.send(m);
            return;
        }
    };

    if !state.store.is_epoch_current(&user.id,user.auth_epoch){
        out.send(auth_err(AuthError::InvalidToken));return;
    }
    // 3) 同一用户在本房间已有座位（另一标签页 / 换标签页重连）：复用原座位并顶掉旧连接
    if let Some(idx) = r.players.iter().position(|p| p.user_id == user.id) {
        resume_slot(&mut r, idx, user,state, conn_id, out, &code, session, now);
        return;
    }

    // 4) 新玩家：带锁房间必须给出正确密码
    if let Some(expected) = r.password.clone() {
        let given = password.as_deref().unwrap_or("").trim();
        if given != expected {
            out.send(err("bad_password", "房间密码不正确"));
            return;
        }
    }

    let max_players = r.game.kind().max_players();
    if r.players.len() >= max_players {
        out.send(err("room_full", &format!("房间已满（最多 {max_players} 人）")));
        return;
    }
    let name = user.nickname.clone();
    let pid: PlayerId = format!("p{}", r.next_pid);
    r.next_pid += 1;
    let tok = gen_token();
    r.players.push(PlayerSlot {
        id: pid.clone(),
        name,
        token: tok.clone(),
        user_id: user.id.clone(),
        auth_epoch:user.auth_epoch,
        points: user.points,
        ready: false,
        conn: Some(Conn { id: conn_id, out: out.clone(), synced_strokes_rev: None }),
        offline_since: None,
    });
    if r.host.is_empty() {
        r.host = pid.clone();
    }
    r.push_log(format!("@{pid} 加入了房间"), now);
    let seats = r.seats();
    let logs = r.game.on_seats_changed(&seats, now);
    r.push_logs(logs, now);
    *session = Some(Session { room: code.clone(), player: pid.clone(), conn_id,user_id:user.id.clone(),auth_epoch:user.auth_epoch });
    out.send(ServerMsg::Welcome {
        room: code.clone(),
        player_id: pid,
        token: tok,
        resumed: false,
        user: Some(user.profile()),
        user_token: Some(user.token.clone()),
    });
    r.broadcast(now);
}

fn is_current_conn(r: &Room, pid: &str, conn_id: u64) -> bool {
    r.slot(pid).is_some_and(|p|p.conn.as_ref().is_some_and(|c|c.id==conn_id)&&
        r.store.as_ref().is_none_or(|store|store.is_epoch_current(&p.user_id,p.auth_epoch)))
}

/// 取当前会话所在房间，并校验该连接仍是该玩家的当前连接。
async fn current_room(
    state: &AppState,
    session: &Option<Session>,
    out: &Outbox,
) -> Option<Arc<tokio::sync::Mutex<Room>>> {
    let Some(s) = session.as_ref() else {
        out.send(err("not_in_room", "请先创建或加入房间"));
        return None;
    };
    let arc = state.get_room(&s.room).await;
    match arc {
        Some(arc) => Some(arc),
        None => {
            out.send(err("room_not_found", "房间已被回收"));
            None
        }
    }
}

/// 供测试或调试用的连接存活探测周期。
#[allow(dead_code)]
pub const HEARTBEAT_INTERVAL: Duration = Duration::from_secs(15);
