//! 大厅只读请求：房间列表、积分榜及个人/最近战绩。
use protocol::{sanitize_name, GameKind, ServerMsg};
use super::{err, RequestCtx};

pub(super) fn list_matches(req: RequestCtx<'_>) {
    let RequestCtx { state, out, .. } = req;
    match state.store.recent_matches(20) {
        Ok(matches) => out.send(ServerMsg::MatchList { matches }),
        Err(e) => { tracing::warn!("{e}"); out.send(err("store_error", "战绩暂不可用，请稍后重试")); }
    }
}

pub(super) fn list_leaderboard(req: RequestCtx<'_>) {
    let RequestCtx { state, out, .. } = req;
    match state.store.leaderboard(20) {
        Ok(entries) => out.send(ServerMsg::Leaderboard { entries }),
        Err(e) => { tracing::warn!("{e}"); out.send(err("store_error", "积分榜暂不可用，请稍后重试")); }
    }
}

pub(super) fn list_player_matches(req: RequestCtx<'_>, nickname: String, game: Option<GameKind>, page: u32) {
    let RequestCtx { state, out, .. } = req;
    let clean = sanitize_name(&nickname).unwrap_or_default();
    match state.store.player_archive(&clean, game, page) {
        Ok(archive) => out.send(ServerMsg::PlayerMatches {
            nickname:clean, matches:archive.matches, profile:Some(archive.profile),
            results:archive.results, game, page, has_more:archive.has_more,
        }),
        Err(e) => { tracing::warn!("{e}"); out.send(err("store_error", "个人战绩暂不可用，请稍后重试")); }
    }
}

pub(super) async fn list_rooms(req: RequestCtx<'_>, game: Option<GameKind>) {
    let RequestCtx { state, out, .. } = req;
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
