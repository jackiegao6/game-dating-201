//! 房间管理、结算一致性与投递行为的回归测试。
use super::*;
use engine::gomoku::Gomoku;
use protocol::{DrawEvent, GameAction, GameView};
use std::time::Duration;
use tokio::sync::mpsc;

/// 造一个座位；返回额外持有的发送端（用于抢先塞满队列）与接收端。
fn seat(id: &str, cap: usize) -> (PlayerSlot, mpsc::Sender<OutMsg>, mpsc::Receiver<OutMsg>) {
    let (tx, rx) = mpsc::channel::<OutMsg>(cap);
    let slot = PlayerSlot {
        id: id.to_string(),
        name: id.to_string(),
        token: format!("tok-{id}"),
        user_id: format!("u-{id}"),
        auth_epoch:0,
        points: 0,
        ready: false,
        conn: Some(Conn { id: 1, out: Outbox(tx.clone()), synced_strokes_rev: None }),
        offline_since: None,
    };
    (slot, tx, rx)
}

#[test]
fn room_management_permissions_and_offline_seats() {
    let mut room = Room::new("MANAGE".into(), Box::new(engine::tank::TankGame::new(5)));
    let (a, _, _rx1) = seat("p1", 8);
    let (b, _, _rx2) = seat("p2", 8);
    let (c, _, _rx3) = seat("p3", 8);
    room.players.extend([a, b, c]);
    room.host = "p1".into();
    room.set_ready("p1", true, 0).unwrap();
    assert_eq!(room.set_ready_gate("p2", true, 1).unwrap_err().code, "not_host");
    assert_eq!(room.transfer_host("p2", "p3", 1).unwrap_err().code, "not_host");
    assert_eq!(room.remove_offline("p2", "p3", 1).unwrap_err().code, "not_host");
    room.set_ready_gate("p1", true, 2).unwrap();
    assert!(room.wait_ready);
    assert_eq!(room.readiness().ready_count, 0);
    assert_eq!(room.remove_offline("p1", "p2", 3).unwrap_err().code, "target_online");
    room.slot_mut("p3").unwrap().conn = None;
    assert_eq!(room.transfer_host("p1", "p3", 3).unwrap_err().code, "target_offline");
    room.transfer_host("p1", "p2", 4).unwrap();
    assert_eq!(room.host, "p2");
    assert!(room.switch_options("p1").is_empty());
    assert_eq!(room.remove_offline("p1", "p3", 5).unwrap_err().code, "not_host");
    room.remove_offline("p2", "p3", 6).unwrap();
    assert_eq!(room.seats(), vec!["p1", "p2"]);
    assert_eq!(room.summary().online_players, 2);
    room.set_ready_gate("p2", false, 7).unwrap();
    let seats = room.seats();
    room.game.handle(&seats, &"p2".into(), &"p2".into(), GameAction::Start, 8).unwrap();
    assert_eq!(room.transfer_host("p2", "p1", 9).unwrap_err().code, "wrong_phase");
    assert_eq!(room.remove_offline("p2", "p1", 9).unwrap_err().code, "wrong_phase");
    assert_eq!(room.set_ready_gate("p2", true, 9).unwrap_err().code, "wrong_phase");
}

#[test]
fn host_grace_is_room_scoped_and_validated() {
    let mut room = Room::new("MANAGE".into(), Box::new(engine::undercover::Undercover::new(5)));
    let (a, _, _rx1) = seat("p1", 8);
    let (b, _, _rx2) = seat("p2", 8);
    room.players.extend([a, b]);
    room.host = "p1".into();
    assert_eq!(room.set_host_grace("p2", 90, 0).unwrap_err().code, "not_host");
    assert_eq!(room.set_host_grace("p1", 29, 0).unwrap_err().code, "bad_host_grace");
    assert_eq!(room.set_host_grace("p1", 121, 0).unwrap_err().code, "bad_host_grace");
    room.set_host_grace("p1", 90, 0).unwrap();
    assert_eq!(room.state_for("p2", 0, false).host_grace_secs, 90);
    let other = Room::new("OTHER".into(), Box::new(engine::undercover::Undercover::new(5)));
    assert_eq!(other.host_grace_secs, 60);
    room.configure_host_grace_limit(40);
    assert_eq!(room.host_grace_secs, 40);
    assert_eq!(room.set_host_grace("p1", 60, 0).unwrap_err().code, "bad_host_grace");
    room.set_host_grace("p1", 30, 0).unwrap();
    room.slot_mut("p1").unwrap().conn = None;
    room.slot_mut("p1").unwrap().offline_since = Some(Instant::now() - Duration::from_secs(29));
    assert!(!room.transfer_offline_host(0));
    room.slot_mut("p1").unwrap().offline_since = Some(Instant::now() - Duration::from_secs(30));
    room.slot_mut("p2").unwrap().conn = None;
    assert!(!room.transfer_offline_host(0), "没有在线接管者");
}

#[test]
fn host_offline_grace_preserves_seat_and_token() {
    let mut room = Room::new("MANAGE".into(), Box::new(engine::undercover::Undercover::new(5)));
    let (a, _, _rx1) = seat("p1", 8);
    let (b, _, _rx2) = seat("p2", 8);
    room.players.extend([a, b]);
    room.host = "p1".into();
    let p = room.slot_mut("p1").unwrap();
    p.conn = None;
    p.offline_since = Some(Instant::now());
    assert!(!room.transfer_offline_host(0));
    assert_eq!(room.host, "p1");
    assert_eq!(room.host_grace_secs, 60);
    room.slot_mut("p1").unwrap().offline_since = Some(Instant::now() - Duration::from_secs(59));
    assert!(!room.transfer_offline_host(0));
    room.slot_mut("p1").unwrap().offline_since = Some(Instant::now() - Duration::from_secs(60));
    assert!(room.transfer_offline_host(1));
    assert_eq!(room.host, "p2");
    assert_eq!(room.players.len(), 2);
    assert_eq!(room.slot("p1").unwrap().token, "tok-p1");
    assert!(!room.transfer_offline_host(2));
    assert!(room.log.iter().any(|l| l.text.contains("自动移交")));
}

#[test]
fn changing_gomoku_ready_rule_never_accidentally_starts() {
    let mut room = Room::new("MANAGE".into(), Box::new(Gomoku::new()));
    let (a, _, _rx1) = seat("p1", 8);
    room.players.push(a);
    room.host = "p1".into();
    room.set_ready_gate("p1", true, 0).unwrap();
    let (b, _, _rx2) = seat("p2", 8);
    room.players.push(b);
    let seats = room.seats();
    room.game.on_seats_changed(&seats, 1);
    assert_eq!(room.game.phase_label(), "waiting");
    room.set_ready("p1", true, 2).unwrap();
    room.set_ready_gate("p1", false, 3).unwrap();
    assert_eq!(room.readiness().ready_count, 0);
    assert_eq!(room.game.phase_label(), "waiting");
    let GameView::Gomoku(g) = room.game.view_for(&seats, &"p1".into(), &"p1".into()) else { panic!() };
    assert!(g.manual_start);
    room.game.handle(&seats, &"p1".into(), &"p1".into(), GameAction::Start, 4).unwrap();
    assert_eq!(room.game.phase_label(), "playing");
}

#[test]
fn switch_keeps_room_and_seats_and_resets_game_state() {
    let mut room = Room::new("SWITCH".into(), Box::new(engine::undercover::Undercover::new(5)));
    room.host = "p1".into();
    room.password = Some("secret".into());
    room.wait_ready = true;
    let mut receivers = Vec::new();
    for i in 1..=5 {
        let (mut p, _, rx) = seat(&format!("p{i}"), 8);
        p.points = i as i64;
        p.ready = true;
        p.conn.as_mut().unwrap().synced_strokes_rev = Some(0);
        room.players.push(p);
        receivers.push(rx);
    }
    room.push_log("hello table", 0);
    let before = room.seats();
    assert_eq!(room.switch_options("p1").len(), 4);
    assert!(room.switch_options("p2").is_empty());
    let tank = Box::new(engine::tank::TankGame::new(5));
    assert_eq!(room.switch_game("p1", GameKind::Undercover, tank, 1).unwrap_err().code, "switch_capacity");
    let new_dg = || Box::new(engine::draw_guess::DrawGuess::new(5));
    assert_eq!(room.switch_game("p2", GameKind::Undercover, new_dg(), 2).unwrap_err().code, "not_host");
    assert_eq!(room.switch_game("p1", GameKind::Tank, new_dg(), 3).unwrap_err().code, "stale_game");
    room.switch_game("p1", GameKind::Undercover, new_dg(), 4).unwrap();
    assert_eq!(room.kind(), GameKind::DrawGuess);
    assert_eq!(room.id, "SWITCH");
    assert_eq!(room.host, "p1");
    assert_eq!(room.password.as_deref(), Some("secret"));
    assert!(room.wait_ready);
    assert_eq!(room.seats(), before);
    assert_eq!(room.players[1].token, "tok-p2");
    assert_eq!(room.players[1].points, 2);
    assert_eq!(room.readiness().ready_count, 0);
    assert!(room.players.iter().all(|p| p.conn.as_ref().unwrap().synced_strokes_rev.is_none()));
    assert!(room.log.iter().any(|l| l.text == "hello table"));
    assert!(room.log.iter().any(|l| l.text.contains("切换")));
    assert_eq!(room.switch_game("p1", GameKind::DrawGuess, new_dg(), 5).unwrap_err().code, "same_game");
    let seats = room.seats();
    room.game.handle(&seats, &"p1".into(), &"p1".into(), GameAction::Start, 6).unwrap();
    assert!(room.switch_options("p1").is_empty());
    assert_eq!(room.switch_game("p1", GameKind::DrawGuess, Box::new(Gomoku::new()), 7).unwrap_err().code, "wrong_phase");
}

#[test]
fn failed_settlement_keeps_snapshot_through_game_switch_and_recovers() {
    let dir = std::env::temp_dir().join(format!("party-room-settlement-{}", crate::state::gen_token()));
    let store = Arc::new(Store::open(&dir).unwrap());
    let a = store.login_nickname("Alice", 0).unwrap();
    let b = store.login_nickname("Bob", 0).unwrap();
    let mut room = Room::with_store("RETRY1".into(), Box::new(Gomoku::new()), store.clone());
    let (mut p1, _, _rx1) = seat("p1", 8);
    let (mut p2, _, _rx2) = seat("p2", 8);
    p1.user_id=a.id.clone(); p1.name=a.nickname.clone();
    p2.user_id=b.id.clone(); p2.name=b.nickname.clone();
    room.players.extend([p1,p2]);
    room.host="p1".into();
    let db = rusqlite::Connection::open(dir.join("party.db")).unwrap();
    db.execute_batch("CREATE TRIGGER fail_second BEFORE UPDATE OF points ON users
        WHEN OLD.nickname='Bob' BEGIN SELECT RAISE(ABORT,'test'); END;").unwrap();
    let seats=room.seats();
    room.game.on_seats_changed(&seats,0);
    room.game.handle(&seats,&"p1".into(),&"p1".into(),GameAction::Resign,1).unwrap();
    assert!(room.settle_if_needed(2));
    assert!(room.state_for("p2",2,false).settlement_pending);
    assert_eq!(room.players.iter().map(|p|p.points).collect::<Vec<_>>(),[0,0]);
    assert_eq!(store.user_by_id(&a.id).unwrap().points,0);
    assert!(store.recent_matches(10).unwrap().is_empty());
    assert!(room.log.iter().any(|l|l.text.contains("暂未入账")));
    assert!(!room.log.iter().any(|l|l.text.contains("本局积分：")));
    room.switch_game("p1",GameKind::Gomoku,Box::new(engine::draw_guess::DrawGuess::new(5)),3).unwrap();
    assert!(room.has_pending_settlements());
    let key=room.pending_settlements.front().unwrap().id.clone();
    crate::state::remove_player(&mut room,"p1",4);
    assert_eq!(room.pending_settlements.front().unwrap().id,key);
    db.execute_batch("DROP TRIGGER fail_second;").unwrap();
    room.last_settlement_failure=Some(Instant::now()-Duration::from_secs(5));
    assert!(room.settle_if_needed(5));
    assert!(!room.has_pending_settlements());
    assert_eq!(room.players[0].points,engine::POINTS_WIN);
    assert_eq!(store.user_by_id(&a.id).unwrap().points,engine::POINTS_LOSE);
    assert_eq!(store.user_by_id(&b.id).unwrap().points,engine::POINTS_WIN);
    let recent=store.recent_matches(10).unwrap();
    assert_eq!(recent.len(),1);
    assert_eq!(recent[0].game,GameKind::Gomoku);
    assert_eq!(recent[0].winner.as_deref(),Some("Bob"));
    assert_eq!(recent[0].players,["Alice","Bob"]);
    assert!(!room.settle_if_needed(6));
    assert_eq!(store.recent_matches(10).unwrap().len(),1);
    drop(room); drop(db); drop(store);
    let _=std::fs::remove_dir_all(dir);
}

#[test]
fn switch_settles_finished_game_before_replacing_it() {
    let mut room = Room::new("SWITCH".into(), Box::new(Gomoku::new()));
    let (a, _, _rx1) = seat("p1", 8);
    let (b, _, _rx2) = seat("p2", 8);
    room.players.extend([a, b]);
    room.host = "p1".into();
    let seats = room.seats();
    room.game.on_seats_changed(&seats, 0);
    room.game.handle(&seats, &"p1".into(), &"p1".into(), GameAction::Resign, 1).unwrap();
    assert_eq!(room.game.phase_label(), "ended");
    room.switch_game("p1", GameKind::Gomoku, Box::new(engine::draw_guess::DrawGuess::new(5)), 2).unwrap();
    assert_eq!(room.players[0].points, engine::POINTS_LOSE);
    assert_eq!(room.players[1].points, engine::POINTS_WIN);
    room.settle_if_needed(3);
    assert_eq!(room.players[1].points, engine::POINTS_WIN);
}

#[test]
fn ready_gomoku_waits_for_two_and_excludes_spectators() {
    let mut game = Gomoku::new();
    game.set_auto_start(false);
    let mut room = Room::new("READY1".into(), Box::new(game));
    room.wait_ready = true;
    let (a, _, _rx1) = seat("p1", 8);
    let (b, _, _rx2) = seat("p2", 8);
    let (c, _, _rx3) = seat("p3", 8);
    room.players.extend([a, b, c]);
    room.host = "p1".into();
    let seats = room.seats();
    room.game.on_seats_changed(&seats, 0);
    assert_eq!(room.game.phase_label(), "waiting");
    assert_eq!(room.readiness().required, 2);
    assert_eq!(room.player_views()[2].ready, None);
    assert_eq!(room.set_ready("p3", true, 0).unwrap_err().code, "spectator");
    room.set_ready("p1", true, 0).unwrap();
    assert_eq!(room.readiness().ready_count, 1);
    room.set_ready("p1", true, 1).unwrap();
    assert_eq!(room.readiness().ready_count, 1);
    room.set_ready("p1", false, 2).unwrap();
    assert_eq!(room.readiness().ready_count, 0);
    room.set_ready("p2", true, 3).unwrap();
    assert_eq!(room.game.phase_label(), "waiting");
    room.set_ready("p1", true, 4).unwrap();
    assert_eq!(room.game.phase_label(), "playing");
    assert!(!room.readiness().open);
    assert!(room.players.iter().all(|p| !p.ready));
    assert_eq!(room.set_ready("p1", true, 5).unwrap_err().code, "wrong_phase");
}

#[test]
fn readiness_counts_only_online_players_and_clears_for_new_round() {
    let mut room = Room::new("READY2".into(), Box::new(engine::draw_guess::DrawGuess::new(123)));
    let (a, _, _rx1) = seat("p1", 8);
    let (b, _, _rx2) = seat("p2", 8);
    let (c, _, _rx3) = seat("p3", 8);
    room.players.extend([a, b, c]);
    for p in ["p1", "p2", "p3"] {
        room.set_ready(p, true, 0).unwrap();
    }
    assert!(room.readiness().all_ready);
    room.slot_mut("p2").unwrap().conn = None;
    assert!(!room.readiness().all_ready);
    assert_eq!(room.readiness().ready_count, 2);
    assert_eq!(room.player_views()[1].ready, Some(false));
    room.clear_ready();
    assert_eq!(room.readiness().ready_count, 0);
}

#[tokio::test]
async fn draw_increment_kicks_full_client_and_still_delivers_to_fast_client() {
    let mut room = Room::new("TEST01".to_string(), Box::new(Gomoku::new()));
    let (slow, slow_tx, _slow_rx) = seat("p1", 1);
    slow_tx.try_send(OutMsg::Close(1000)).unwrap(); // 队列容量 1，已满
    let (fast, _fast_tx, mut fast_rx) = seat("p2", 8);
    let (drawer, _drawer_tx, mut drawer_rx) = seat("p3", 8);
    room.players.push(slow);
    room.players.push(fast);
    room.players.push(drawer);

    let event = DrawEvent { clear: false, undo: false, stroke: None };
    let kicked = room.send_others("p3", ServerMsg::Draw { event });
    assert_eq!(kicked, 1, "只有队列满的慢客户端被踢");

    let p1 = room.slot("p1").unwrap();
    assert!(p1.conn.is_none(), "满队列连接被移除");
    assert!(p1.offline_since.is_some(), "被踢玩家标记离线时间，供重连窗口计算");

    assert!(room.slot("p2").unwrap().conn.is_some(), "正常客户端保持在线");
    match fast_rx.try_recv() {
        Ok(OutMsg::Msg(ServerMsg::Draw { .. })) => {}
        other => panic!("快客户端应收到画笔增量，实际: {other:?}"),
    }
    // 画手本人不收自己的增量
    assert!(drawer_rx.try_recv().is_err(), "画手不应收到自己的 draw");
    assert!(room.slot("p3").unwrap().conn.is_some());
}

#[tokio::test]
async fn broadcast_kicks_slow_client_without_blocking_others() {
    let mut room = Room::new("TEST02".to_string(), Box::new(Gomoku::new()));
    let (slow, slow_tx, _slow_rx) = seat("p1", 1);
    slow_tx.try_send(OutMsg::Close(1000)).unwrap();
    let (fast, _fast_tx, mut fast_rx) = seat("p2", 4);
    room.players.push(slow);
    room.players.push(fast);
    room.host = "p1".to_string();

    room.broadcast(1_234);
    assert!(room.slot("p1").unwrap().conn.is_none(), "慢客户端被踢");
    match fast_rx.try_recv() {
        Ok(OutMsg::Msg(ServerMsg::RoomState { state })) => {
            assert_eq!(state.room, "TEST02");
            assert_eq!(state.now_ms, 1_234);
        }
        other => panic!("正常客户端应收到全量快照，实际: {other:?}"),
    }
    // 已被踢的玩家不再参与后续广播
    room.broadcast(2_000);
    assert!(fast_rx.try_recv().is_ok());
    assert!(fast_rx.try_recv().is_err());
}

#[tokio::test]
async fn broadcast_sends_full_strokes_only_to_stale_conns() {
    use engine::draw_guess::DrawGuess;
    use protocol::{GameAction, Stroke};

    let mut room = Room::new("DG0001".to_string(), Box::new(DrawGuess::new(42)));
    let (s1, _t1, mut rx1) = seat("p1", 16);
    let (s2, _t2, mut rx2) = seat("p2", 16);
    let (s3, _t3, mut rx3) = seat("p3", 16);
    room.players.extend([s1, s2, s3]);
    room.host = "p1".to_string();
    let seats = room.seats();
    let host = room.host.clone();
    room.game.handle(&seats, &host, &"p1".into(), GameAction::Start, 1_000).unwrap();
    room.game.handle(&seats, &host, &"p1".into(), GameAction::PickWord { index: 0 }, 2_000).unwrap();
    let drain = |rx: &mut mpsc::Receiver<OutMsg>| while rx.try_recv().is_ok() {};
    let expect_draw = |rx: &mut mpsc::Receiver<OutMsg>, full: bool, n: usize, msg: &str| match rx.try_recv() {
        Ok(OutMsg::Msg(ServerMsg::RoomState { state })) => match state.game {
            GameView::DrawGuess(v) => {
                assert_eq!(v.strokes_complete, full, "{msg}");
                assert_eq!(v.strokes.len(), n, "{msg}");
            }
            other => panic!("{msg}: 不是你画我猜视图: {other:?}"),
        },
        other => panic!("{msg}: 期望 RoomState，实际 {other:?}"),
    };

    // 首次广播：所有连接从未同步过 → 都带完整笔画
    room.broadcast(3_000);
    expect_draw(&mut rx1, true, 0, "首次广播 p1 完整");
    expect_draw(&mut rx2, true, 0, "首次广播 p2 完整");
    expect_draw(&mut rx3, true, 0, "首次广播 p3 完整");

    // 再次广播：全部已同步 → 轻量快照，不带笔画
    room.broadcast(3_500);
    expect_draw(&mut rx1, false, 0, "常规广播 p1 轻量");
    expect_draw(&mut rx2, false, 0, "常规广播 p2 轻量");
    expect_draw(&mut rx3, false, 0, "常规广播 p3 轻量");

    // 画手落一笔：mark + send_others 后所有人都同步到新版本 → 广播仍是轻量
    let ev = DrawEvent {
        clear: false,
        undo: false,
        stroke: Some(Stroke {
            points: vec![[0.1, 0.1], [0.2, 0.2]],
            color: "#111111".into(),
            width: 4.0,
            sid: 1,
        }),
    };
    assert!(room.game.draw(&"p1".into(), ev.clone()));
    room.mark_strokes_synced("p1");
    assert_eq!(room.send_others("p1", ServerMsg::Draw { event: ev }), 0);
    drain(&mut rx1);
    drain(&mut rx2);
    drain(&mut rx3);
    room.broadcast(4_000);
    expect_draw(&mut rx1, false, 0, "落笔后 p1 轻量");
    expect_draw(&mut rx2, false, 0, "落笔后 p2 轻量");
    expect_draw(&mut rx3, false, 0, "落笔后 p3 轻量");

    // 新连接（加入/重连）从未同步 → 只有它拿到完整笔画（1 笔）；其余人仍是轻量
    let (s4, _t4, mut rx4) = seat("p4", 8);
    room.players.push(s4);
    room.broadcast(5_000);
    expect_draw(&mut rx4, true, 1, "新连接 p4 拿到完整笔画");
    expect_draw(&mut rx2, false, 0, "已有连接 p2 仍为轻量");
    drain(&mut rx1);
    drain(&mut rx3);

    // 主动 Sync：只给请求者一份完整快照，不广播、不影响其他人
    room.send_full_state("p2", 5_500);
    expect_draw(&mut rx2, true, 1, "Sync 后 p2 拿到完整笔画");
    assert!(rx1.try_recv().is_err(), "Sync 不发给其他人");
    assert!(rx2.try_recv().is_err(), "Sync 只发一份");

    // 撤销：版本推进；p1 标记同步、送 others 后 p2/p3/p4 也同步 → 广播仍全员轻量
    assert!(room.game.draw(&"p1".into(), DrawEvent { clear: false, undo: true, stroke: None }));
    room.mark_strokes_synced("p1");
    room.send_others("p1", ServerMsg::Draw { event: DrawEvent { clear: false, undo: true, stroke: None } });
    drain(&mut rx1);
    drain(&mut rx2);
    drain(&mut rx3);
    drain(&mut rx4);
    room.broadcast(6_000);
    expect_draw(&mut rx1, false, 0, "撤销后 p1 轻量");
    expect_draw(&mut rx2, false, 0, "撤销后 p2 轻量");
    expect_draw(&mut rx3, false, 0, "撤销后 p3 轻量");
    expect_draw(&mut rx4, false, 0, "撤销后 p4 轻量");

    // 撤销之后才加入的新连接 → 收到完整快照（空画布）
    let (s5, _t5, mut rx5) = seat("p5", 4);
    room.players.push(s5);
    room.broadcast(7_000);
    expect_draw(&mut rx5, true, 0, "撤销后新连接拿到完整空画布");
    drain(&mut rx1);
}


#[test]
fn shared_realtime_frame_encodes_once_and_does_not_drop_delta_for_fast_client() {
    let mut room=Room::new("TICK".into(),Box::new(engine::fighter::FighterGame::new()));
    let (a,_,mut a_rx)=seat("p1",8);
    let (b,_,mut b_rx)=seat("p2",8);
    let (c,c_tx,_c_rx)=seat("p3",1);
    room.players.extend([a,b,c]);room.host="p1".into();
    c_tx.try_send(OutMsg::Close(1000)).unwrap();
    let message=ServerMsg::FighterTick{tick:protocol::FighterTick{seq:1,now_ms:1000,wind:0,fighters:vec![],hits:vec![]}};
    let stats=room.send_realtime(message);
    assert_eq!(stats.encoded_frames,1);assert_eq!(stats.frame_recipients,2);assert_eq!(stats.slow_disconnects,1);
    let OutMsg::Realtime(a)=a_rx.try_recv().unwrap()else{panic!("expected shared frame")};
    let OutMsg::Realtime(b)=b_rx.try_recv().unwrap()else{panic!("expected shared frame")};
    assert_eq!(a.as_str(),b.as_str());assert_eq!(a.as_str().as_ptr(),b.as_str().as_ptr());
    assert!(matches!(serde_json::from_str::<ServerMsg>(a.as_str()).unwrap(),ServerMsg::FighterTick{..}));
    assert!(!room.slot("p3").unwrap().online());
}

#[test]
fn room_emits_only_scheduled_network_frames_with_contiguous_sequences() {
    for kind in [GameKind::Tank,GameKind::Fighter] {
        let mut room=Room::new("SIM".into(),crate::state::new_game(kind,None,false));
        let (a,_,mut a_rx)=seat("p1",8);let (b,_,mut b_rx)=seat("p2",8);
        room.players.extend([a,b]);room.host="p1".into();
        let seats=room.seats();room.game.handle(&seats,&seats[0],&seats[0],GameAction::Start,1000).unwrap();
        let a=room.advance_realtime(1017,false);assert_eq!(a.simulation_steps,1);
        assert_eq!(a.encoded_frames,0);assert!(a_rx.try_recv().is_err());
        let b=room.advance_realtime(1033,true);assert_eq!(b.encoded_frames,1);assert_eq!(b.frame_recipients,2);
        let c=room.advance_realtime(1050,false);assert_eq!(c.encoded_frames,0);
        room.advance_realtime(1066,true);
        for (i,rx) in [&mut a_rx,&mut b_rx].into_iter().enumerate() {
            for seq in 1..=2 {
                let OutMsg::Realtime(bytes)=rx.try_recv().unwrap()else{panic!("not a frame")};
                let m:ServerMsg=serde_json::from_str(bytes.as_str()).unwrap();
                match m {
                    ServerMsg::TankTick{tick}=>assert_eq!(tick.seq,seq),
                    ServerMsg::FighterTick{tick}=>assert_eq!(tick.seq,seq),
                    _=>panic!("unexpected network frame for receiver {i}"),
                }
            }
            assert!(rx.try_recv().is_err());
        }
    }
}
