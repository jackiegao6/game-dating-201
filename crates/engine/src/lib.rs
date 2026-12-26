//! 游戏状态机（纯逻辑、零 IO、无 async）。
//!
//! 每个游戏实现 [`Game`]，由 server 层在持有房间锁时调用。
//! 所有时间由调用方以"当前毫秒时间戳"传入，方便测试注入假时钟。

pub mod draw_guess;
pub mod gomoku;
pub mod fighter;
pub mod rng;
pub mod tank;
pub mod undercover;
pub mod words;

use protocol::*;

/// Register game constructors in the engine, not in the transport.
/// The caller injects randomness; no dependency on a server clock or IO.
pub fn create_game(kind: GameKind, time: Option<TimeControl>, wait_ready: bool, seed: impl FnOnce() -> u64) -> Box<dyn Game> {
    match kind {
        GameKind::Gomoku => {
            let mut game = gomoku::Gomoku::new();
            game.set_auto_start(!wait_ready);
            if let Some(t) = time { game.configure(t.total_secs, t.move_secs); }
            Box::new(game)
        }
        GameKind::DrawGuess => Box::new(draw_guess::DrawGuess::new(seed())),
        GameKind::Tank => Box::new(tank::TankGame::new(seed())),
        GameKind::Undercover => Box::new(undercover::Undercover::new(seed())),
        GameKind::Fighter => Box::new(fighter::FighterGame::new()),
    }
}

#[derive(Debug, Clone)]
pub struct GameError {
    pub code: &'static str,
    pub message: String,
}

impl GameError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self { code, message: message.into() }
    }
}

/// 通用对局积分（所有游戏共用同一份用户积分）：胜 +30 / 负 +10 / 平局 +15。
pub const POINTS_WIN: i64 = 30;
pub const POINTS_LOSE: i64 = 10;
pub const POINTS_DRAW: i64 = 15;

/// 一名玩家在一局中获得的积分。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PlayerAward {
    pub player: PlayerId,
    pub points: i64,
}

/// 一局结束时的结算结果：引擎在分出胜负的那一刻生成一次，server 层取走后累加积分并写战绩。
#[derive(Debug, Clone, Default)]
pub struct MatchOutcome {
    /// 胜者 / 第一名；None 表示平局、没有胜者或阵营赛（见 `winner_label`）。
    pub winner: Option<PlayerId>,
    /// 阵营赛的获胜方标签（如「平民阵营」「卧底阵营」）；个人赛为 None。
    pub winner_label: Option<String>,
    /// 每位参战者本局获得的积分（顺序即参战顺序）。
    pub awards: Vec<PlayerAward>,
    /// 结果说明（写进战绩，如「黑方五连获胜」）。
    pub detail: Option<String>,
}

/// Game-specific intent stays typed, while every realtime game uses the same entry point.
#[derive(Debug, Clone)]
pub enum RealtimeInput {
    Tank { dir: Option<u8>, fire: bool },
    Fighter(FighterInput),
}

/// A step produces at most one game-specific frame, never two unrelated frames.
#[derive(Debug, Clone)]
pub enum RealtimeFrame {
    Tank(TankTick),
    Fighter(FighterTick),
}

#[derive(Debug, Default)]
pub struct RealtimeStep {
    pub logs: Vec<String>,
    /// A lifecycle change also needs a personalised room snapshot.
    pub state_changed: bool,
    pub frame: Option<RealtimeFrame>,
}

#[cfg(test)]
impl RealtimeStep {
    fn tank_tick(&self) -> Option<&TankTick> {
        match &self.frame { Some(RealtimeFrame::Tank(tick)) => Some(tick), _ => None }
    }
    fn into_tank_tick(self) -> Option<TankTick> {
        match self.frame { Some(RealtimeFrame::Tank(tick)) => Some(tick), _ => None }
    }
    fn into_fighter_tick(self) -> Option<FighterTick> {
        match self.frame { Some(RealtimeFrame::Fighter(tick)) => Some(tick), _ => None }
    }
}

/// 状态机返回的日志文本里用 `@<player_id>` 标记玩家，由 server 层替换成昵称。
pub fn render_log(text: &str, players: &[PlayerView]) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(i) = rest.find('@') {
        out.push_str(&rest[..i]);
        let after = &rest[i + 1..];
        let id_len = after
            .char_indices()
            .take_while(|(_, c)| c.is_ascii_alphanumeric() || *c == '_')
            .map(|(idx, c)| idx + c.len_utf8())
            .last()
            .unwrap_or(0);
        let id = &after[..id_len];
        if id.is_empty() {
            out.push('@');
        } else {
            match players.iter().find(|p| p.id == id) {
                Some(p) => out.push_str(&p.name),
                None => out.push_str("某位玩家"),
            }
        }
        rest = &after[id_len..];
    }
    out.push_str(rest);
    out
}

pub trait Game: Send {
    fn kind(&self) -> GameKind;

    /// A configured game may need more players than its default mode.
    fn minimum_players(&self) -> usize { self.kind().min_players() }

    /// 处理玩家动作。`seats` 是房间当前玩家（按加入顺序），`host` 是房主。
    fn handle(
        &mut self,
        seats: &[PlayerId],
        host: &PlayerId,
        actor: &PlayerId,
        action: GameAction,
        now_ms: u64,
    ) -> Result<Vec<String>, GameError>;

    /// 每秒推进计时器。返回需要记录的日志。
    fn tick(&mut self, seats: &[PlayerId], now_ms: u64) -> Vec<String> {
        let _ = (seats, now_ms);
        Vec::new()
    }

    fn needs_tick(&self) -> bool {
        false
    }

    /// 有玩家加入/房间成员集合变化（不含离开，离开走 `on_player_removed`）。
    fn on_seats_changed(&mut self, seats: &[PlayerId], now_ms: u64) -> Vec<String> {
        let _ = (seats, now_ms);
        Vec::new()
    }

    /// 玩家被移出房间（主动离开或离线超时），`seats` 已不含该玩家。
    fn on_player_removed(&mut self, seats: &[PlayerId], player: &PlayerId, now_ms: u64) -> Vec<String> {
        let _ = (seats, player, now_ms);
        Vec::new()
    }

    /// 生成给 `actor` 的裁剪视图。
    fn view_for(&self, seats: &[PlayerId], host: &PlayerId, actor: &PlayerId) -> GameView;

    /// 房间管理变更后不应意外自动开局（五子棋覆盖此方法）。
    fn require_manual_start(&mut self) {}

    /// 房间列表用的阶段标签："waiting"（等人/等开局）| "playing" | "ended"（一局结束）。
    fn phase_label(&self) -> &'static str {
        "playing"
    }

    /// 画布笔画版本号：每次笔画变化（落笔 / 撤销 / 清空 / 换轮 / 开新局）递增；
    /// 没有画布的游戏恒为 0。
    fn strokes_rev(&self) -> u64 {
        0
    }

    /// 不给画布笔画的轻量视图，用于常规快照（避免每次聊天/猜词都重发整幅画）。
    /// 默认直接复用 `view_for`（无画布的游戏两者等价）。
    fn view_for_light(&self, seats: &[PlayerId], host: &PlayerId, actor: &PlayerId) -> GameView {
        self.view_for(seats, host, actor)
    }

    /// 你画我猜的画手增量。返回是否接受。
    fn draw(&mut self, actor: &PlayerId, event: DrawEvent) -> bool {
        let _ = (actor, event);
        false
    }

    /// 是否处于需要高频权威模拟的阶段。
    fn needs_realtime(&self) -> bool {
        false
    }

    /// Advance authority on every simulation pulse. Only build a network
    /// snapshot when requested (or immediately on a terminal transition).
    fn simulate_realtime(&mut self, seats: &[PlayerId], now_ms: u64, publish: bool) -> RealtimeStep {
        let _ = (seats, now_ms, publish);
        RealtimeStep::default()
    }

    /// Compatibility/test adapter: simulate and publish together.
    fn tick_realtime(&mut self, seats: &[PlayerId], now_ms: u64) -> RealtimeStep {
        self.simulate_realtime(seats, now_ms, true)
    }

    /// Drain unsent delta events before externally removing a player or
    /// replacing the game. Do not advance time or replay previous events.
    fn flush_realtime(&mut self) -> Option<RealtimeFrame> { None }

    /// Receive intent without emitting a room snapshot. A game rejects unrelated inputs.
    fn realtime_input(&mut self, actor: &PlayerId, input: RealtimeInput, now_ms: u64) -> bool {
        let _ = (actor, input, now_ms);
        false
    }

    /// 聊天输入框内容；你画我猜里作为猜词处理，其余游戏由 server 当作普通聊天。
    fn guess(&mut self, actor: &PlayerId, text: &str, now_ms: u64) -> Result<Vec<String>, GameError> {
        let _ = (actor, text, now_ms);
        Err(GameError::new("not_supported", "该游戏不支持猜词"))
    }

    /// 一次性取走本局的结算结果（刚结束的那一局）：
    /// 返回 `Some` 后引擎清空待结算状态，同一局不会重复结算；默认没有结算。
    fn take_outcome(&mut self) -> Option<MatchOutcome> {
        None
    }
}


#[cfg(test)]
mod runtime_tests {
    use super::*;

    #[test]
    fn factory_covers_all_games_and_routes_only_matching_realtime_input() {
        for kind in GameKind::ALL {
            let seats = (0..kind.min_players()).map(|i| format!("p{i}")).collect::<Vec<_>>();
            let mut game = create_game(kind, None, true, || 42);
            assert_eq!(game.kind(), kind);
            // Realtime scenes reject intent before the round begins.
            assert!(!game.realtime_input(&seats[0], RealtimeInput::Tank { dir: Some(1), fire:false }, 100));
            assert!(!game.realtime_input(&seats[0], RealtimeInput::Fighter(FighterInput::default()), 100));
            if !matches!(kind, GameKind::Tank | GameKind::Fighter) { continue; }
            game.handle(&seats, &seats[0], &seats[0], GameAction::Start, 1000).unwrap();
            assert_eq!(game.realtime_input(&seats[0], RealtimeInput::Tank { dir:Some(1), fire:false }, 1000), kind == GameKind::Tank);
            assert_eq!(game.realtime_input(&seats[0], RealtimeInput::Fighter(FighterInput::default()), 1000), kind == GameKind::Fighter);
            let step = game.tick_realtime(&seats, 1033);
            assert!(matches!((kind, step.frame),
                (GameKind::Tank, Some(RealtimeFrame::Tank(_))) |
                (GameKind::Fighter, Some(RealtimeFrame::Fighter(_)))));
        }
    }
}
