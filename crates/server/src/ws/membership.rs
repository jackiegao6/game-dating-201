//! 房间接入：创建、加入/重连、快速加入、主动离开及断线保留座位。
use std::sync::Arc;
use std::time::Instant;
use protocol::{sanitize_name, GameKind, PlayerId, ServerMsg, TimeControl};
use crate::auth::AuthError;
use crate::room::{Conn, Outbox, PlayerSlot, Room};
use crate::state::{gen_room_code, gen_token, now_ms, remove_player, new_game, AppState};
use crate::store::UserRow;
use super::account::{auth_err, resolve_user};
use super::{err, RequestCtx, Session};

pub(super) async fn create_room(req: RequestCtx<'_>, game: GameKind, name: String, time: Option<TimeControl>, password: Option<String>, user_token: Option<String>, wait_ready: bool) {
    let RequestCtx { state, conn_id, out, session } = req;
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

pub(super) async fn quick_join(req: RequestCtx<'_>, name: String, game: Option<GameKind>, user_token: Option<String>) {
    let RequestCtx { state, conn_id, out, session } = req;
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
        if r.party_active() || r.password.is_some() || r.players.is_empty() || !r.has_online() {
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
    join_room(RequestCtx { state, conn_id, out, session }, code, name, None, None, user_token).await;
}

pub(super) async fn leave(req: RequestCtx<'_>) {
    let RequestCtx { state, conn_id, out, session } = req;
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

/// 连接断开：把该连接对应的玩家标记为离线（保留座位等待重连）。
/// 若该玩家已被新连接顶替或已被移除，则什么都不做。
pub(super) async fn detach(state: &AppState, s: &Session) {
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

/// 房间密码规整：去首尾空白、截断到 32 个字符；空串视为未设置。
fn normalize_password(raw: Option<&str>) -> Option<String> {
    let cleaned: String = raw?.trim().chars().filter(|c| !c.is_control()).take(32).collect();
    if cleaned.is_empty() { None } else { Some(cleaned) }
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
pub(super) async fn join_room(
    req: RequestCtx<'_>,
    code: String,
    name: String,
    token: Option<String>,
    password: Option<String>,
    user_token: Option<String>,
) {
    let RequestCtx { state, conn_id, out, session } = req;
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

    if r.party_active(){out.send(err("party_locked","派对赛进行中，仅原参赛者可重连"));return;}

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

pub(super) fn is_current_conn(r: &Room, pid: &str, conn_id: u64) -> bool {
    r.slot(pid).is_some_and(|p|p.conn.as_ref().is_some_and(|c|c.id==conn_id)&&
        r.store.as_ref().is_none_or(|store|store.is_epoch_current(&p.user_id,p.auth_epoch)))
}

/// 取当前会话所在房间，并校验该连接仍是该玩家的当前连接。
pub(super) async fn current_room(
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
