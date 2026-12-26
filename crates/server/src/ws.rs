//! WebSocket 连接：传输、心跳、消息分发及断线清理。
mod account;
mod gameplay;
mod lobby;
mod membership;

use std::time::{Duration, Instant};

use axum::extract::ws::{CloseFrame, Message, Utf8Bytes, WebSocket, WebSocketUpgrade};
use axum::extract::State;
use axum::response::Response;
use futures_util::{SinkExt, StreamExt};
use protocol::{normalize_room_code, ClientMsg, PlayerId, ServerMsg};
use tokio::sync::mpsc;

use crate::room::{Outbox, OutMsg};
use crate::state::{next_conn_id, AppState};

/// 单条 WS 消息上限（默认 64MiB 太大）。出站最大的是你画我猜全量快照：
/// 引擎侧把一轮笔画点数预算限制在 18000 点（JSON 约 360KB），512KB 足够容纳
/// 合法快照，同时挡住恶意大帧占内存。
const WS_MAX_MESSAGE_BYTES: usize = 512 * 1024;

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

/// 单条消息借用当前连接的上下文；会话仍由连接循环独占。
struct RequestCtx<'a> {
    state: &'a AppState,
    conn_id: u64,
    out: &'a Outbox,
    session: &'a mut Option<Session>,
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
                    Some(OutMsg::Realtime(bytes)) => {
                        if sink.send(Message::Text(bytes)).await.is_err() { break; }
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
        membership::detach(&state, &s).await;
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

    let req = RequestCtx { state, conn_id, out, session };
    match msg {
        ClientMsg::Create { game, name, time, password, user_token, wait_ready } =>
            membership::create_room(req, game, name, time, password, user_token, wait_ready).await,
        ClientMsg::Join { room, name, token, password, user_token } =>
            membership::join_room(req, normalize_room_code(&room), name, token, password, user_token).await,
        ClientMsg::QuickJoin { name, game, user_token } =>
            membership::quick_join(req, name, game, user_token).await,
        ClientMsg::Leave => membership::leave(req).await,

        ClientMsg::Login { nickname, token, pin } => account::login(req, nickname, token, pin).await,
        ClientMsg::SetAccountPin { token, current_pin, new_pin, disable } =>
            account::set_pin(req, token, current_pin, new_pin, disable).await,

        ClientMsg::ListMatches => lobby::list_matches(req),
        ClientMsg::ListLeaderboard => lobby::list_leaderboard(req),
        ClientMsg::ListPlayerMatches { nickname, game, page } => lobby::list_player_matches(req, nickname, game, page),
        ClientMsg::ListRooms { game } => lobby::list_rooms(req, game).await,

        ClientMsg::TransferHost { target } => gameplay::manage_player(req, &target, true).await,
        ClientMsg::RemoveOffline { target } => gameplay::manage_player(req, &target, false).await,
        ClientMsg::SetReadyGate { wait_ready } => gameplay::set_ready_gate(req, wait_ready).await,
        ClientMsg::SetHostGrace { secs } => gameplay::set_host_grace(req, secs).await,
        ClientMsg::SwitchGame { from, game } => gameplay::switch_game(req, from, game).await,
        ClientMsg::StartParty { games } => gameplay::party(req,Some(games),false).await,
        ClientMsg::PartyNext => gameplay::party(req,None,false).await,
        ClientMsg::EndParty => gameplay::party(req,None,true).await,
        ClientMsg::Ready { ready } => gameplay::ready(req, ready).await,
        ClientMsg::Action { action } => gameplay::action(req, action).await,
        ClientMsg::Draw(event) => gameplay::draw(req, event).await,
        ClientMsg::TankInput { dir, fire } => gameplay::realtime_input(req, engine::RealtimeInput::Tank { dir, fire }).await,
        ClientMsg::FighterInput { input } => gameplay::realtime_input(req, engine::RealtimeInput::Fighter(input)).await,
        ClientMsg::Guess { text } => gameplay::guess(req, last_guess, text).await,
        ClientMsg::Sync => gameplay::sync(req).await,
        ClientMsg::Ping => out.send(ServerMsg::Pong { performance: state.performance.snapshot() }),
    }
}

/// 供测试或调试用的连接存活探测周期。
#[allow(dead_code)]
pub const HEARTBEAT_INTERVAL: Duration = Duration::from_secs(15);
