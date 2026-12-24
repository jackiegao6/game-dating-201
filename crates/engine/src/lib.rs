//! 游戏状态机（纯逻辑、零 IO、无 async）。
//!
//! 每个游戏实现 [`Game`]，由 server 层在持有房间锁时调用。
//! 所有时间由调用方以"当前毫秒时间戳"传入，方便测试注入假时钟。

pub mod draw_guess;
pub mod gomoku;
pub mod rng;
pub mod words;

use protocol::*;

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

    /// 聊天输入框内容；你画我猜里作为猜词处理，其余游戏由 server 当作普通聊天。
    fn guess(&mut self, actor: &PlayerId, text: &str, now_ms: u64) -> Result<Vec<String>, GameError> {
        let _ = (actor, text, now_ms);
        Err(GameError::new("not_supported", "该游戏不支持猜词"))
    }
}
