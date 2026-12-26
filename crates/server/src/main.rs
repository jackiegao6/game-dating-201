//! party-server：HTTP 静态资源 + WebSocket 游戏厅，单进程部署。

mod room;
mod profile;
mod auth;
mod state;
mod store;
mod ws;

use std::time::{Duration, Instant};

use axum::extract::Request;
use axum::http::{header, HeaderValue};
use axum::middleware::{self, Next};
use axum::response::Response;
use axum::routing::get;
use axum::Router;
use protocol::ServerMsg;
use tower_http::services::{ServeDir, ServeFile};
use tracing_subscriber::EnvFilter;

use crate::state::{now_ms, remove_player, AppState, Config};

#[tokio::main]
async fn main() {
    tracing_subscriber::fmt()
        .with_env_filter(EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info,tower_http=warn")))
        .init();

    let config = Config::from_env();
    let web_dir = config.web_dir.clone();
    let port = config.port;
    let state = AppState::new(config).unwrap_or_else(|e| {
        eprintln!("数据存储初始化失败: {e}");
        std::process::exit(1);
    });

    tokio::spawn(cleanup_loop(state.clone()));
    tokio::spawn(tick_loop(state.clone()));
    tokio::spawn(realtime_loop(state.clone()));

    let index = web_dir.join("index.html");
    let static_files = ServeDir::new(&web_dir).fallback(ServeFile::new(&index));

    let app = Router::new()
        .route("/ws", get(ws::ws_handler))
        .route("/healthz", get(|| async { "ok" }))
        // Capabilities describe the running binary rather than the static files
        // on disk, which can be newer when a server has not been rebuilt.
        .route("/api/capabilities", get(|| async {
            axum::Json(serde_json::json!({
                "games": protocol::GameKind::ALL,
                "fighter_rules": 3
            }))
        }))
        .fallback_service(static_files)
        .layer(middleware::from_fn(no_cache))
        .with_state(state);

    let addr = std::net::SocketAddr::from(([0, 0, 0, 0], port));
    let listener = match tokio::net::TcpListener::bind(addr).await {
        Ok(l) => l,
        Err(e) => {
            eprintln!("无法监听 {addr}: {e}");
            std::process::exit(1);
        }
    };
    tracing::info!("party-server listening on http://127.0.0.1:{port} (web: {})", web_dir.display());
    if let Err(e) = axum::serve(listener, app).await {
        eprintln!("server error: {e}");
    }
}

/// 所有响应（尤其静态资源）带 `Cache-Control: no-cache`：浏览器每次复用前都会向服务端校验，
/// 发版后普通刷新即可拿到新的 JS/CSS，不需要手动强刷或加版本号。
async fn no_cache(req: Request, next: Next) -> Response {
    let mut res = next.run(req).await;
    res.headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-cache, must-revalidate"));
    res
}

/// 每 500ms 推进需要计时的游戏（你画我猜的选词 / 作画 / 揭晓阶段）。
async fn tick_loop(state: AppState) {
    let mut interval = tokio::time::interval(Duration::from_millis(500));
    loop {
        interval.tick().await;
        let now = now_ms();
        for (_, arc) in state.room_list().await {
            let needs = { arc.lock().await.game.needs_tick() };
            if !needs {
                continue;
            }
            let mut r = arc.lock().await;
            if !r.game.needs_tick() {
                continue;
            }
            let seats = r.seats();
            let logs = r.game.tick(&seats, now);
            if !logs.is_empty() {
                r.push_logs(logs, now);
                r.broadcast(now);
            }
        }
    }
}

/// 每 33ms 推进坦克大战等实时游戏：调用引擎 `tick_realtime` 拿到紧凑帧广播给房间所有在线连接；
/// 发生击毁/结束等状态变化时再广播一次 `room_state`（视图命数/阶段/胜者 + 日志）。
async fn realtime_loop(state: AppState) {
    let mut interval = tokio::time::interval(Duration::from_millis(33));
    interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        interval.tick().await;
        let now = now_ms();
        for (_, arc) in state.room_list().await {
            let needs = { arc.lock().await.game.needs_realtime() };
            if !needs {
                continue;
            }
            let mut r = arc.lock().await;
            if !r.game.needs_realtime() {
                continue;
            }
            let seats = r.seats();
            let step = r.game.tick_realtime(&seats, now);
            if !step.logs.is_empty() {
                r.push_logs(step.logs, now);
            }
            if let Some(tick) = step.tick {
                r.send_all(ServerMsg::TankTick { tick });
            }
            if let Some(tick) = step.fighter_tick {
                r.send_all(ServerMsg::FighterTick { tick });
            }
            if step.state_changed {
                r.broadcast(now);
            }
        }
    }
}

/// 每 5 秒：移除断线超时的玩家、回收空房与长期无人房间。
async fn cleanup_loop(state: AppState) {
    let mut interval = tokio::time::interval(Duration::from_secs(5));
    loop {
        interval.tick().await;
        let now = now_ms();
        let keep = state.config.offline_keep_secs;
        let idle = state.config.room_idle_secs;
        let mut gc: Vec<String> = Vec::new();
        for (id, arc) in state.room_list().await {
            let mut r = arc.lock().await;
            let expired: Vec<String> = r
                .players
                .iter()
                .filter(|p| {
                    p.conn.is_none()
                        && p.offline_since
                            .map(|t| t.elapsed() >= Duration::from_secs(keep))
                            .unwrap_or(false)
                })
                .map(|p| p.id.clone())
                .collect();
            let mut changed = r.settle_if_needed(now);
            for pid in expired {
                tracing::info!("room {id}: 移除断线超时玩家 {pid}");
                remove_player(&mut r, &pid, now);
                changed = true;
            }
            if r.players.is_empty() {
                if !r.has_pending_settlements() { gc.push(id); }
                continue;
            }
            if !r.has_online() && r.last_active.elapsed() >= Duration::from_secs(idle) && !r.has_pending_settlements() {
                gc.push(id);
                continue;
            }
            changed |= r.transfer_offline_host(now);
            changed |= r.refresh_points();
            if changed {
                r.broadcast(now);
            }
        }
        if !gc.is_empty() {
            let mut rooms = state.rooms.lock().await;
            for id in &gc {
                rooms.remove(id);
                tracing::info!("room {id}: 已回收");
            }
        }
    }
}

#[allow(dead_code)]
fn _unused(_: Instant) {}
