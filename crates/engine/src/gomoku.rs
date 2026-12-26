//! 五子棋：15×15，无禁手，黑先，先连成 5 子（含以上）者胜。
//!
//! 座位约定：房间玩家顺序前两位入座（第 0 位执黑、第 1 位执白），其余为观战。

use crate::{Game, GameError, MatchOutcome, PlayerAward, POINTS_DRAW, POINTS_LOSE, POINTS_WIN};
use protocol::*;

pub const SIZE: i32 = 15;
const CELLS: usize = 225;

/// 默认限时：整局 10 分钟，每步 30 秒。
pub use protocol::{GOMOKU_DEFAULT_TOTAL_SECS as DEFAULT_TOTAL_SECS, GOMOKU_DEFAULT_MOVE_SECS as DEFAULT_MOVE_SECS, GOMOKU_MAX_TOTAL_SECS as MAX_TOTAL_SECS, GOMOKU_MAX_MOVE_SECS as MAX_MOVE_SECS};

#[derive(Debug, Clone)]
pub struct Gomoku {
    board: Vec<u8>,
    /// 落子顺序（棋盘下标），悔棋时按序撤回。
    history: Vec<u8>,
    black: Option<PlayerId>,
    white: Option<PlayerId>,
    turn: u8,
    phase: GomokuPhase,
    auto_start: bool,
    last_move: Option<u8>,
    rematch: Vec<PlayerId>,
    result_text: Option<String>,
    /// 待回应的悔棋请求发起人。
    undo_request: Option<PlayerId>,
    /// 限时设置（秒，0 = 不限）。
    total_secs: u32,
    move_secs: u32,
    /// 整局总限时截止（毫秒时间戳，0 = 无）。
    total_deadline_ms: u64,
    /// 当前这一步的截止（毫秒时间戳，0 = 无）。
    move_deadline_ms: u64,
    /// 悔棋请求等待回应期间暂停计时的起点（毫秒时间戳）。
    paused_at: Option<u64>,
    /// 最近一局结束的结算结果（胜 +30 / 负 +10 / 平 +15），由 server 通过 `take_outcome` 取走。
    pending_outcome: Option<MatchOutcome>,
}

impl Default for Gomoku {
    fn default() -> Self {
        Self::new()
    }
}

impl Gomoku {
    pub fn new() -> Self {
        Self {
            board: vec![0; CELLS],
            history: Vec::new(),
            black: None,
            white: None,
            turn: 0,
            phase: GomokuPhase::Waiting,
            auto_start: true,
            last_move: None,
            rematch: Vec::new(),
            result_text: None,
            undo_request: None,
            total_secs: DEFAULT_TOTAL_SECS,
            move_secs: DEFAULT_MOVE_SECS,
            total_deadline_ms: 0,
            move_deadline_ms: 0,
            paused_at: None,
            pending_outcome: None,
        }
    }

    /// Ready-gated rooms reserve seats, but start explicitly once both players are ready.
    pub fn set_auto_start(&mut self, auto_start: bool) {
        self.auto_start = auto_start;
    }

    pub fn board(&self) -> &[u8] {
        &self.board
    }

    /// 设置限时（秒，0 = 不限）。超上限的值会被钳制；只影响之后的计时（下一局生效）。
    pub fn configure(&mut self, total_secs: u32, move_secs: u32) {
        self.total_secs = total_secs.min(MAX_TOTAL_SECS);
        self.move_secs = move_secs.min(MAX_MOVE_SECS);
    }

    fn limit_text(label: &str, secs: u32) -> String {
        if secs == 0 {
            format!("{label}不限")
        } else if secs >= 120 && secs % 60 == 0 {
            format!("{label} {} 分钟", secs / 60)
        } else {
            format!("{label} {secs} 秒")
        }
    }

    /// 本局结束（五连 / 认输 / 超时 / 和棋 / 对手离开）：生成结算结果（只保留最近一局，供 server 取走）。
    /// 胜者 +30、败者 +10；平局各 +15。必须在 `result_text` 设置之后调用。
    fn record_outcome(&mut self, winner: Option<&PlayerId>) {
        let mut awards = Vec::new();
        for p in [self.black.clone(), self.white.clone()].into_iter().flatten() {
            let points = match winner {
                Some(w) if w == &p => POINTS_WIN,
                Some(_) => POINTS_LOSE,
                None => POINTS_DRAW,
            };
            awards.push(PlayerAward { player: p, points });
        }
        self.pending_outcome = Some(MatchOutcome {
            winner: winner.cloned(),
            winner_label: None,
            awards,
            detail: self.result_text.clone(),
        });
    }

    /// 新开一局时根据当前时限设置计算截止时间。
    fn arm_clocks(&mut self, now_ms: u64) {
        self.total_deadline_ms = if self.total_secs > 0 { now_ms + self.total_secs as u64 * 1000 } else { 0 };
        self.move_deadline_ms = if self.move_secs > 0 { now_ms + self.move_secs as u64 * 1000 } else { 0 };
        self.paused_at = None;
    }

    /// 对局结束时停表。
    fn stop_clocks(&mut self) {
        self.total_deadline_ms = 0;
        self.move_deadline_ms = 0;
        self.paused_at = None;
    }

    /// 悔棋等待回应结束后恢复计时：把暂停期间的时长补回截止时间，剩余时间不被吃掉。
    fn resume_clocks(&mut self, now_ms: u64) {
        if let Some(t) = self.paused_at.take() {
            let delta = now_ms.saturating_sub(t);
            if self.total_deadline_ms > 0 {
                self.total_deadline_ms = self.total_deadline_ms.saturating_add(delta);
            }
            if self.move_deadline_ms > 0 {
                self.move_deadline_ms = self.move_deadline_ms.saturating_add(delta);
            }
        }
    }

    /// 超时判负：轮到走棋的一方输。
    fn timeout_loss(&mut self, reason: &str) -> Vec<String> {
        if self.phase != GomokuPhase::Playing {
            return Vec::new();
        }
        let loser_stone = self.turn;
        let (loser, winner) = if loser_stone == 1 {
            (self.black.clone().unwrap_or_default(), self.white.clone().unwrap_or_default())
        } else {
            (self.white.clone().unwrap_or_default(), self.black.clone().unwrap_or_default())
        };
        self.phase = GomokuPhase::Won { winner: winner.clone(), line: Vec::new() };
        self.turn = 0;
        self.undo_request = None;
        self.stop_clocks();
        self.result_text = Some(format!("{}超时判负（{reason}）", Self::stone_name(loser_stone)));
        self.record_outcome(Some(&winner));
        vec![format!("@{loser} 超时（{reason}），@{winner} 获胜")]
    }

    fn stone_of(&self, player: &str) -> u8 {
        if self.black.as_deref() == Some(player) {
            1
        } else if self.white.as_deref() == Some(player) {
            2
        } else {
            0
        }
    }

    fn stone_name(stone: u8) -> &'static str {
        match stone {
            1 => "黑方",
            2 => "白方",
            _ => "无",
        }
    }

    fn reset_to_waiting(&mut self) {
        self.board.fill(0);
        self.history.clear();
        self.black = None;
        self.white = None;
        self.turn = 0;
        self.phase = GomokuPhase::Waiting;
        self.last_move = None;
        self.rematch.clear();
        self.result_text = None;
        self.undo_request = None;
        self.stop_clocks();
    }

    fn begin(&mut self, black: &str, white: &str, now_ms: u64) -> String {
        self.board.fill(0);
        self.history.clear();
        self.black = Some(black.to_string());
        self.white = Some(white.to_string());
        self.turn = 1;
        self.phase = GomokuPhase::Playing;
        self.last_move = None;
        self.rematch.clear();
        self.result_text = None;
        self.undo_request = None;
        self.arm_clocks(now_ms);
        format!("新对局开始：@{black} 执黑先手，@{white} 执白")
    }

    /// 从 `idx` 出发，检查四个方向是否形成 >=5 连，返回整条连线（坐标下标）。
    fn winning_line(&self, idx: usize, stone: u8) -> Option<Vec<u8>> {
        let r = (idx / SIZE as usize) as i32;
        let c = (idx % SIZE as usize) as i32;
        for (dr, dc) in [(0i32, 1i32), (1, 0), (1, 1), (1, -1)] {
            let mut cells = vec![idx as u8];
            for sign in [1i32, -1] {
                let (mut rr, mut cc) = (r + dr * sign, c + dc * sign);
                while (0..SIZE).contains(&rr) && (0..SIZE).contains(&cc) {
                    let i = (rr * SIZE + cc) as usize;
                    if self.board[i] != stone {
                        break;
                    }
                    cells.push(i as u8);
                    rr += dr * sign;
                    cc += dc * sign;
                }
            }
            if cells.len() >= 5 {
                cells.sort_unstable();
                return Some(cells);
            }
        }
        None
    }

    fn board_full(&self) -> bool {
        self.board.iter().all(|&v| v != 0)
    }
}

impl Game for Gomoku {
    fn kind(&self) -> GameKind {
        GameKind::Gomoku
    }

    fn handle(
        &mut self,
        seats: &[PlayerId],
        host: &PlayerId,
        actor: &PlayerId,
        action: GameAction,
        now_ms: u64,
    ) -> Result<Vec<String>, GameError> {
        match action {
            GameAction::Start => {
                if self.phase != GomokuPhase::Waiting {
                    return Err(GameError::new("wrong_phase", "对局不能重复开始"));
                }
                if self.auto_start {
                    Ok(self.on_seats_changed(seats, now_ms))
                } else if let (Some(b), Some(w)) = (seats.first(), seats.get(1)) {
                    Ok(vec![self.begin(b, w, now_ms)])
                } else {
                    Err(GameError::new("not_enough_players", "至少需要 2 名玩家"))
                }
            }
            GameAction::Place { r, c } => {
                if self.phase != GomokuPhase::Playing {
                    return Err(GameError::new("not_playing", "当前不在对局中"));
                }
                let stone = self.stone_of(actor);
                if stone == 0 {
                    return Err(GameError::new("spectator", "观战中，不能落子"));
                }
                if self.undo_request.is_some() {
                    return Err(GameError::new("undo_pending", "请先处理悔棋请求"));
                }
                if stone != self.turn {
                    return Err(GameError::new("not_your_turn", "还没轮到你"));
                }
                if r as i32 >= SIZE || c as i32 >= SIZE {
                    return Err(GameError::new("illegal_move", "坐标超出棋盘"));
                }
                let idx = r as usize * SIZE as usize + c as usize;
                if self.board[idx] != 0 {
                    return Err(GameError::new("illegal_move", "该位置已有棋子"));
                }
                self.board[idx] = stone;
                self.history.push(idx as u8);
                self.last_move = Some(idx as u8);

                if let Some(line) = self.winning_line(idx, stone) {
                    self.phase = GomokuPhase::Won { winner: actor.clone(), line };
                    self.turn = 0;
                    self.undo_request = None;
                    self.stop_clocks();
                    self.result_text = Some(format!("{}五连获胜", Self::stone_name(stone)));
                    self.record_outcome(Some(actor));
                    return Ok(vec![format!(
                        "@{actor} 用{}五连获胜！",
                        Self::stone_name(stone)
                    )]);
                }
                if self.board_full() {
                    self.phase = GomokuPhase::Draw;
                    self.turn = 0;
                    self.undo_request = None;
                    self.stop_clocks();
                    self.result_text = Some("棋盘已满，和棋".to_string());
                    self.record_outcome(None);
                    return Ok(vec!["棋盘已满，和棋".to_string()]);
                }
                self.turn = 3 - self.turn;
                // 换手：重新开始这一手的计时
                self.move_deadline_ms = if self.move_secs > 0 { now_ms + self.move_secs as u64 * 1000 } else { 0 };
                Ok(Vec::new())
            }
            GameAction::Resign => {
                if self.phase != GomokuPhase::Playing {
                    return Err(GameError::new("not_playing", "当前不在对局中"));
                }
                let stone = self.stone_of(actor);
                if stone == 0 {
                    return Err(GameError::new("spectator", "观战中，不能认输"));
                }
                let winner = if stone == 1 {
                    self.white.clone().unwrap_or_default()
                } else {
                    self.black.clone().unwrap_or_default()
                };
                self.phase = GomokuPhase::Won { winner: winner.clone(), line: Vec::new() };
                self.turn = 0;
                self.undo_request = None;
                self.stop_clocks();
                self.result_text = Some(format!("{}认输", Self::stone_name(stone)));
                self.record_outcome(Some(&winner));
                Ok(vec![format!("@{actor} 认输，@{winner} 获胜")])
            }
            GameAction::SetTimeControl { total_secs, move_secs } => {
                if actor != host {
                    return Err(GameError::new("not_host", "只有房主可以设置限时"));
                }
                if self.phase == GomokuPhase::Playing {
                    return Err(GameError::new("wrong_phase", "对局进行中不能修改限时，下一局生效"));
                }
                self.configure(total_secs, move_secs);
                Ok(vec![format!(
                    "房主更新限时：{}，{}",
                    Self::limit_text("总限时", self.total_secs),
                    Self::limit_text("每步", self.move_secs)
                )])
            }
            GameAction::UndoRequest => {
                if self.phase != GomokuPhase::Playing {
                    return Err(GameError::new("not_playing", "当前不在对局中"));
                }
                let stone = self.stone_of(actor);
                if stone == 0 {
                    return Err(GameError::new("spectator", "观战者不能操作"));
                }
                if let Some(p) = &self.undo_request {
                    return Err(if p == actor {
                        GameError::new("undo_pending", "悔棋请求已发出，等待对手回应")
                    } else {
                        GameError::new("undo_pending", "对手已经申请悔棋，请先回应")
                    });
                }
                if stone != self.turn {
                    return Err(GameError::new("not_your_turn", "只能在自己的回合申请悔棋"));
                }
                if self.history.len() < 2 {
                    return Err(GameError::new("cannot_undo", "还没有可以撤回的棋"));
                }
                self.undo_request = Some(actor.clone());
                // 等待对手回应的这段时间不计时
                if self.paused_at.is_none() {
                    self.paused_at = Some(now_ms);
                }
                Ok(vec![format!("@{actor} 申请悔棋，等待对手回应")])
            }
            GameAction::UndoAnswer { accept } => {
                if self.phase != GomokuPhase::Playing {
                    return Err(GameError::new("not_playing", "当前不在对局中"));
                }
                let Some(req) = self.undo_request.clone() else {
                    return Err(GameError::new("no_undo_request", "当前没有待回应的悔棋请求"));
                };
                let stone = self.stone_of(actor);
                if stone == 0 {
                    return Err(GameError::new("spectator", "观战者不能操作"));
                }
                if actor == &req {
                    // 发起人：accept=false 视为撤销请求
                    if accept {
                        return Err(GameError::new("invalid_input", "不能自己同意自己的悔棋请求"));
                    }
                    self.undo_request = None;
                    self.resume_clocks(now_ms);
                    return Ok(vec![format!("@{req} 取消了悔棋请求")]);
                }
                self.undo_request = None;
                self.resume_clocks(now_ms);
                if !accept {
                    return Ok(vec![format!("@{actor} 拒绝了 @{req} 的悔棋请求")]);
                }
                if self.history.len() < 2 {
                    return Ok(vec!["没有可以撤回的棋".to_string()]);
                }
                // 撤回最近两手（对手的应手 + 申请方自己的上一手），轮到申请方重新落子
                for _ in 0..2 {
                    if let Some(idx) = self.history.pop() {
                        self.board[idx as usize] = 0;
                    }
                }
                self.last_move = self.history.last().copied();
                // 悔棋后申请方重新获得这一手的计时
                self.move_deadline_ms = if self.move_secs > 0 { now_ms + self.move_secs as u64 * 1000 } else { 0 };
                Ok(vec![
                    format!("@{actor} 同意悔棋，撤回了最近两手"),
                    format!("轮到 @{req} 重新落子"),
                ])
            }
            GameAction::Rematch => {
                match self.phase {
                    GomokuPhase::Playing => {
                        return Err(GameError::new("wrong_phase", "对局还没结束"));
                    }
                    GomokuPhase::Waiting => {
                        return Err(GameError::new("not_playing", "对局尚未开始"));
                    }
                    _ => {}
                }
                let stone = self.stone_of(actor);
                if stone == 0 {
                    return Err(GameError::new("spectator", "观战者不能操作"));
                }
                let (b, w) = match (self.black.clone(), self.white.clone()) {
                    (Some(b), Some(w)) => (b, w),
                    _ => return Ok(Vec::new()),
                };
                let opponent = if actor == &b { w.clone() } else { b.clone() };
                // 对手已离开房间：直接腾出座位重新等人（若已有两名玩家则立刻开新局）
                if !seats.contains(&opponent) {
                    self.reset_to_waiting();
                    return Ok(self.on_seats_changed(seats, now_ms));
                }
                if !self.rematch.contains(actor) {
                    self.rematch.push(actor.clone());
                }
                if self.rematch.contains(&b) && self.rematch.contains(&w) {
                    // 黑白互换后重开（按当前限时设置重新起表）
                    let log = self.begin(&w, &b, now_ms);
                    Ok(vec![log])
                } else {
                    Ok(vec![format!("@{actor} 想再来一局，等待对手确认")])
                }
            }
            other => Err(GameError::new(
                "wrong_game",
                format!("五子棋不支持动作: {}", action_name(&other)),
            )),
        }
    }

    fn on_seats_changed(&mut self, seats: &[PlayerId], now_ms: u64) -> Vec<String> {
        if self.phase != GomokuPhase::Waiting {
            return Vec::new();
        }
        // 等待状态下座位总是跟随当前房间玩家顺序（前两位）。
        let black = seats.first().cloned();
        let white = seats.get(1).cloned();
        self.black = black.clone();
        self.white = white.clone();
        match (black, white) {
            (Some(b), Some(w)) if self.auto_start => {
                let log = self.begin(&b, &w, now_ms);
                vec![log]
            }
            _ => Vec::new(),
        }
    }

    fn tick(&mut self, _seats: &[PlayerId], now_ms: u64) -> Vec<String> {
        if self.phase != GomokuPhase::Playing || self.paused_at.is_some() {
            return Vec::new();
        }
        if self.total_deadline_ms > 0 && now_ms >= self.total_deadline_ms {
            return self.timeout_loss("总限时");
        }
        if self.move_deadline_ms > 0 && now_ms >= self.move_deadline_ms {
            return self.timeout_loss("每步限时");
        }
        Vec::new()
    }

    fn needs_tick(&self) -> bool {
        self.phase == GomokuPhase::Playing
            && self.paused_at.is_none()
            && (self.total_deadline_ms > 0 || self.move_deadline_ms > 0)
    }

    fn on_player_removed(&mut self, seats: &[PlayerId], player: &PlayerId, now_ms: u64) -> Vec<String> {
        let mut logs = Vec::new();
        let involved = self.black.as_deref() == Some(player.as_str())
            || self.white.as_deref() == Some(player.as_str());
        if !involved {
            return logs;
        }
        match self.phase.clone() {
            GomokuPhase::Playing => {
                self.undo_request = None;
                self.stop_clocks();
                let winner = if self.black.as_deref() == Some(player.as_str()) {
                    self.white.clone().unwrap_or_default()
                } else {
                    self.black.clone().unwrap_or_default()
                };
                self.phase = GomokuPhase::Won { winner: winner.clone(), line: Vec::new() };
                self.turn = 0;
                self.result_text = Some("对手已离开房间".to_string());
                self.record_outcome(Some(&winner));
                logs.push(format!("@{player} 离开了房间，@{winner} 获胜"));
                // 剩余玩家足够时直接开新局，否则腾出空位等人
                if self.auto_start && seats.len() >= 2 && seats.contains(&winner) {
                    let other = seats.iter().find(|p| **p != winner).cloned().unwrap_or_default();
                    self.reset_to_waiting();
                    logs.push(self.begin(&winner, &other, now_ms));
                }
            }
            GomokuPhase::Won { .. } | GomokuPhase::Draw => {
                self.rematch.retain(|p| p != player);
                self.reset_to_waiting();
                logs.extend(self.on_seats_changed(seats, now_ms));
            }
            GomokuPhase::Waiting => {
                self.on_seats_changed(seats, now_ms);
            }
        }
        logs
    }

    fn require_manual_start(&mut self) {
        self.set_auto_start(false);
    }

    fn phase_label(&self) -> &'static str {
        match self.phase {
            GomokuPhase::Waiting => "waiting",
            GomokuPhase::Playing => "playing",
            GomokuPhase::Won { .. } | GomokuPhase::Draw => "ended",
        }
    }

    fn take_outcome(&mut self) -> Option<MatchOutcome> {
        self.pending_outcome.take()
    }

    fn view_for(&self, _seats: &[PlayerId], _host: &PlayerId, actor: &PlayerId) -> GameView {
        let your_stone = self.stone_of(actor);
        let can_place = self.phase == GomokuPhase::Playing
            && your_stone != 0
            && your_stone == self.turn
            && self.undo_request.is_none();
        GameView::Gomoku(GomokuView {
            board: self.board.clone(),
            turn: if self.phase == GomokuPhase::Playing { self.turn } else { 0 },
            phase: self.phase.clone(),
            your_stone,
            last_move: self.last_move,
            rematch: self.rematch.clone(),
            black: self.black.clone(),
            white: self.white.clone(),
            can_place,
            manual_start: !self.auto_start,
            result_text: self.result_text.clone(),
            undo_request: self.undo_request.clone(),
            total_secs: self.total_secs,
            move_secs: self.move_secs,
            total_deadline_ms: self.total_deadline_ms,
            move_deadline_ms: self.move_deadline_ms,
            time_paused: self.paused_at.is_some(),
        })
    }
}

fn action_name(a: &GameAction) -> &'static str {
    match a {
        GameAction::Start => "start",
        GameAction::Place { .. } => "place",
        GameAction::Resign => "resign",
        GameAction::UndoRequest => "undo_request",
        GameAction::UndoAnswer { .. } => "undo_answer",
        GameAction::SetTimeControl { .. } => "set_time_control",
        GameAction::SetGuessMode { .. } => "set_guess_mode",
        GameAction::SetRounds { .. } => "set_rounds",
        GameAction::Rematch => "rematch",
        GameAction::PickWord { .. } => "pick_word",
        GameAction::SkipRound => "skip_round",
        GameAction::SetWordLevel { .. } => "set_word_level",
        GameAction::SetTankRules { .. } => "set_tank_rules",
        GameAction::Vote { .. } => "vote",
        GameAction::SetUndercoverRules { .. } => "set_undercover_rules",
        GameAction::SetUndercoverRunoff { .. } => "set_undercover_runoff",
        GameAction::SetFighterRules { .. } => "set_fighter_rules",
        GameAction::SelectFighter { .. } => "select_fighter",
        GameAction::SetFighterMode { .. } => "set_fighter_mode",
        GameAction::SetFighterArena { .. } => "set_fighter_arena",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn seats() -> Vec<PlayerId> {
        vec!["p1".into(), "p2".into()]
    }

    fn started() -> (Gomoku, Vec<PlayerId>) {
        let s = seats();
        let mut g = Gomoku::new();
        g.on_seats_changed(&s, 0);
        (g, s)
    }

    fn place(g: &mut Gomoku, s: &[PlayerId], who: &str, r: u8, c: u8) -> Result<Vec<String>, GameError> {
        g.handle(s, &s[0], &who.into(), GameAction::Place { r, c }, 0)
    }

    #[test]
    fn starts_with_two_players_black_first() {
        let (g, _s) = started();
        assert_eq!(g.phase, GomokuPhase::Playing);
        assert_eq!(g.turn, 1);
        assert_eq!(g.black.as_deref(), Some("p1"));
        assert_eq!(g.white.as_deref(), Some("p2"));
    }

    #[test]
    fn alternates_turns_and_rejects_out_of_turn() {
        let (mut g, s) = started();
        place(&mut g, &s, "p1", 7, 7).unwrap();
        assert!(place(&mut g, &s, "p1", 7, 8).is_err());
        assert!(place(&mut g, &s, "p2", 7, 8).is_ok());
        assert!(place(&mut g, &s, "p2", 7, 9).is_err());
    }

    #[test]
    fn rejects_occupied_and_out_of_bounds() {
        let (mut g, s) = started();
        place(&mut g, &s, "p1", 0, 0).unwrap();
        assert_eq!(place(&mut g, &s, "p2", 0, 0).unwrap_err().code, "illegal_move");
        assert_eq!(place(&mut g, &s, "p2", 15, 0).unwrap_err().code, "illegal_move");
    }

    #[test]
    fn spectator_cannot_place() {
        let (mut g, s) = started();
        let err = g.handle(&s, &s[0], &"p9".into(), GameAction::Place { r: 1, c: 1 }, 0).unwrap_err();
        assert_eq!(err.code, "spectator");
    }

    #[test]
    fn horizontal_five_wins() {
        let (mut g, s) = started();
        for c in 0..4 {
            place(&mut g, &s, "p1", 7, c).unwrap();
            place(&mut g, &s, "p2", 8, c).unwrap();
        }
        let logs = place(&mut g, &s, "p1", 7, 4).unwrap();
        assert!(logs.iter().any(|l| l.contains("获胜")));
        match &g.phase {
            GomokuPhase::Won { winner, line } => {
                assert_eq!(winner, "p1");
                assert_eq!(line.len(), 5);
            }
            other => panic!("expected Won, got {other:?}"),
        }
        let json = serde_json::to_string(&g.view_for(&s, &s[0], &"p1".into())).unwrap();
        assert!(json.contains("\"can_place\":false"), "结束后不能再落子: {json}");
    }

    #[test]
    fn vertical_and_diagonal_five_win() {
        // 竖向
        let (mut g, s) = started();
        for r in 3..7 {
            place(&mut g, &s, "p1", r, 5).unwrap();
            place(&mut g, &s, "p2", r, 6).unwrap();
        }
        place(&mut g, &s, "p1", 7, 5).unwrap();
        assert!(matches!(g.phase, GomokuPhase::Won { .. }));

        // 斜向（主对角线）
        let (mut g, s) = started();
        for i in 0..4 {
            place(&mut g, &s, "p1", i, i).unwrap();
            place(&mut g, &s, "p2", i, 10).unwrap();
        }
        place(&mut g, &s, "p1", 4, 4).unwrap();
        assert!(matches!(g.phase, GomokuPhase::Won { winner, .. } if winner == "p1"));

        // 斜向（反对角线），白方获胜
        let (mut g, s) = started();
        for i in 0..4 {
            place(&mut g, &s, "p1", 0, i).unwrap();
            place(&mut g, &s, "p2", 14 - i, i).unwrap();
        }
        place(&mut g, &s, "p1", 0, 14).unwrap();
        place(&mut g, &s, "p2", 10, 4).unwrap();
        assert!(matches!(g.phase, GomokuPhase::Won { winner, .. } if winner == "p2"));
    }

    #[test]
    fn overline_also_wins() {
        let mut g = Gomoku::new();
        for c in 0..6 {
            g.board[c] = 1; // 第一行连续 6 子
        }
        assert_eq!(g.winning_line(2, 1).map(|v| v.len()), Some(6));
        assert_eq!(g.winning_line(2, 2), None);
    }

    #[test]
    fn resign_gives_win_to_opponent() {
        let (mut g, s) = started();
        g.handle(&s, &s[1], &"p1".into(), GameAction::Resign, 0).unwrap();
        match &g.phase {
            GomokuPhase::Won { winner, .. } => assert_eq!(winner, "p2"),
            other => panic!("expected Won, got {other:?}"),
        }
    }

    #[test]
    fn rematch_requires_both_and_swaps_colors() {
        let (mut g, s) = started();
        g.handle(&s, &s[1], &"p1".into(), GameAction::Resign, 0).unwrap();
        // 单方请求不重开
        g.handle(&s, &s[0], &"p1".into(), GameAction::Rematch, 0).unwrap();
        assert!(matches!(g.phase, GomokuPhase::Won { .. }));
        // 双方确认后重开并换色
        g.handle(&s, &s[0], &"p2".into(), GameAction::Rematch, 0).unwrap();
        assert_eq!(g.phase, GomokuPhase::Playing);
        assert_eq!(g.black.as_deref(), Some("p2"));
        assert_eq!(g.white.as_deref(), Some("p1"));
        assert_eq!(g.turn, 1);
        assert!(g.board().iter().all(|&v| v == 0));
    }

    #[test]
    fn leaving_mid_game_awards_win_and_restarts_with_spectator() {
        let (mut g, s) = started();
        place(&mut g, &s, "p1", 7, 7).unwrap();
        // p2 离开，房间还剩观战者 p3
        let seats_after = vec!["p1".to_string(), "p3".to_string()];
        let logs = g.on_player_removed(&seats_after, &"p2".into(), 0);
        assert!(logs.iter().any(|l| l.contains("获胜")));
        // p1 与 p3 自动开新局
        assert_eq!(g.phase, GomokuPhase::Playing);
        assert_eq!(g.black.as_deref(), Some("p1"));
        assert_eq!(g.white.as_deref(), Some("p3"));
    }

    #[test]
    fn third_player_waits_for_rematch_after_game_ends() {
        let (mut g, s) = started();
        g.handle(&s, &s[1], &"p1".into(), GameAction::Resign, 0).unwrap();
        // 加入第三人
        let s3 = vec!["p1".to_string(), "p2".to_string(), "p3".to_string()];
        assert!(g.on_seats_changed(&s3, 0).is_empty());
        // 对局结束后座位不变直到 rematch
        assert_eq!(g.black.as_deref(), Some("p1"));
        g.handle(&s3, &s3[0], &"p1".into(), GameAction::Rematch, 0).unwrap();
        g.handle(&s3, &s3[0], &"p2".into(), GameAction::Rematch, 0).unwrap();
        assert_eq!(g.phase, GomokuPhase::Playing);
        assert_eq!(g.white.as_deref(), Some("p1"));
    }

    #[test]
    fn undo_request_and_accept_removes_last_two_moves() {
        let (mut g, s) = started();
        place(&mut g, &s, "p1", 7, 7).unwrap();
        place(&mut g, &s, "p2", 8, 8).unwrap();
        // 现在轮到 p1
        g.handle(&s, &s[0], &"p1".into(), GameAction::UndoRequest, 0).unwrap();
        assert_eq!(g.undo_request.as_deref(), Some("p1"));
        let GameView::Gomoku(v) = g.view_for(&s, &s[0], &"p1".into()) else { panic!() };
        assert!(!v.can_place, "等待回应期间不能落子");
        assert_eq!(v.undo_request.as_deref(), Some("p1"));
        // 等待期间不能落子
        assert_eq!(place(&mut g, &s, "p1", 7, 8).unwrap_err().code, "undo_pending");
        // 对手同意 → 撤回最近两手
        let logs = g.handle(&s, &s[0], &"p2".into(), GameAction::UndoAnswer { accept: true }, 0).unwrap();
        assert!(logs.iter().any(|l| l.contains("悔棋")));
        assert!(g.board().iter().all(|&v| v == 0));
        assert_eq!(g.turn, 1, "悔棋后仍由申请方（黑）落子");
        assert_eq!(g.last_move, None);
        assert_eq!(g.undo_request, None);
        assert!(place(&mut g, &s, "p1", 7, 8).is_ok(), "悔棋后可以重新落子");
    }

    #[test]
    fn undo_request_validation_and_cancel() {
        let (mut g, s) = started();
        // p1 第一手前：无棋可悔
        assert_eq!(
            g.handle(&s, &s[0], &"p1".into(), GameAction::UndoRequest, 0).unwrap_err().code,
            "cannot_undo"
        );
        place(&mut g, &s, "p1", 7, 7).unwrap();
        // p1 不是自己回合
        assert_eq!(
            g.handle(&s, &s[0], &"p1".into(), GameAction::UndoRequest, 0).unwrap_err().code,
            "not_your_turn"
        );
        place(&mut g, &s, "p2", 8, 8).unwrap();
        // 观战者不能申请/回应
        let s3 = vec!["p1".to_string(), "p2".to_string(), "p3".to_string()];
        g.on_seats_changed(&s3, 0);
        g.handle(&s3, &s3[0], &"p1".into(), GameAction::UndoRequest, 0).unwrap();
        assert_eq!(
            g.handle(&s3, &s3[0], &"p3".into(), GameAction::UndoAnswer { accept: true }, 0).unwrap_err().code,
            "spectator"
        );
        // 发起人不能自己同意
        assert_eq!(
            g.handle(&s3, &s3[0], &"p1".into(), GameAction::UndoAnswer { accept: true }, 0).unwrap_err().code,
            "invalid_input"
        );
        // 已有请求时不能重复申请 / 对手不能抢先落子
        assert_eq!(
            g.handle(&s3, &s3[0], &"p1".into(), GameAction::UndoRequest, 0).unwrap_err().code,
            "undo_pending"
        );
        assert_eq!(place(&mut g, &s3, "p2", 8, 9).unwrap_err().code, "undo_pending");
        // 发起人可以取消
        let logs = g.handle(&s3, &s3[0], &"p1".into(), GameAction::UndoAnswer { accept: false }, 0).unwrap();
        assert!(logs.iter().any(|l| l.contains("取消")));
        assert!(g.undo_request.is_none());
        assert_eq!(g.board()[7 * 15 + 7], 1, "取消后棋盘不变");
        assert_eq!(g.board()[8 * 15 + 8], 2);
        // 没有待回应请求时回应报错
        assert_eq!(
            g.handle(&s3, &s3[0], &"p2".into(), GameAction::UndoAnswer { accept: true }, 0).unwrap_err().code,
            "no_undo_request"
        );
    }

    #[test]
    fn undo_rejected_keeps_board_and_new_game_clears_history() {
        let (mut g, s) = started();
        place(&mut g, &s, "p1", 7, 7).unwrap();
        place(&mut g, &s, "p2", 8, 8).unwrap();
        place(&mut g, &s, "p1", 7, 8).unwrap();
        place(&mut g, &s, "p2", 8, 9).unwrap();
        // p1 回合申请，p2 拒绝
        g.handle(&s, &s[0], &"p1".into(), GameAction::UndoRequest, 0).unwrap();
        let logs = g.handle(&s, &s[0], &"p2".into(), GameAction::UndoAnswer { accept: false }, 0).unwrap();
        assert!(logs.iter().any(|l| l.contains("拒绝")));
        assert_eq!(g.board().iter().filter(|&&v| v != 0).count(), 4);
        assert_eq!(g.turn, 1);
        // 接受悔棋只撤最近两手（(7,8) 与 (8,9)），前两手保留
        g.handle(&s, &s[0], &"p1".into(), GameAction::UndoRequest, 0).unwrap();
        g.handle(&s, &s[0], &"p2".into(), GameAction::UndoAnswer { accept: true }, 0).unwrap();
        assert_eq!(g.board()[7 * 15 + 7], 1);
        assert_eq!(g.board()[8 * 15 + 8], 2);
        assert_eq!(g.board()[7 * 15 + 8], 0);
        assert_eq!(g.board()[8 * 15 + 9], 0);
        assert_eq!(g.last_move, Some((8 * 15 + 8) as u8), "最后一手标记回退到上一步");
        // 结束后再来一局：历史清空，不能悔到上一局（换色后 p2 执黑先手）
        g.handle(&s, &s[1], &"p1".into(), GameAction::Resign, 0).unwrap();
        g.handle(&s, &s[0], &"p1".into(), GameAction::Rematch, 0).unwrap();
        g.handle(&s, &s[0], &"p2".into(), GameAction::Rematch, 0).unwrap();
        assert_eq!(g.phase, GomokuPhase::Playing);
        assert!(g.board().iter().all(|&v| v == 0));
        assert_eq!(
            g.handle(&s, &s[0], &"p2".into(), GameAction::UndoRequest, 0).unwrap_err().code,
            "cannot_undo"
        );
    }

    #[test]
    fn default_time_control_is_10min_30s_per_move() {
        let (g, s) = started(); // 开局时刻 0
        assert_eq!(g.total_secs, DEFAULT_TOTAL_SECS);
        assert_eq!(g.move_secs, DEFAULT_MOVE_SECS);
        let GameView::Gomoku(v) = g.view_for(&s, &s[0], &"p1".into()) else { panic!() };
        assert_eq!(v.total_secs, 600);
        assert_eq!(v.move_secs, 30);
        assert_eq!(v.total_deadline_ms, 600_000);
        assert_eq!(v.move_deadline_ms, 30_000);
        assert!(!v.time_paused);
        assert!(g.needs_tick());
    }

    #[test]
    fn move_timeout_loses_for_player_to_move() {
        let (mut g, s) = started();
        place(&mut g, &s, "p1", 7, 7).unwrap(); // 轮到 p2，截止 30_000
        assert!(g.tick(&s, 29_999).is_empty());
        let logs = g.tick(&s, 30_000);
        assert!(logs[0].contains("超时"), "日志: {logs:?}");
        match &g.phase {
            GomokuPhase::Won { winner, line } => {
                assert_eq!(winner, "p1");
                assert!(line.is_empty());
            }
            other => panic!("expected Won, got {other:?}"),
        }
        assert!(g.result_text.as_deref().unwrap().contains("白方超时判负"));
        assert!(g.result_text.as_deref().unwrap().contains("每步限时"));
        let GameView::Gomoku(v) = g.view_for(&s, &s[0], &"p2".into()) else { panic!() };
        assert_eq!(v.move_deadline_ms, 0);
        assert_eq!(v.total_deadline_ms, 0);
        assert!(!v.can_place);
        assert!(!g.needs_tick(), "超时结束后不再需要 tick");
        // 超时后再 tick 不应重复触发
        assert!(g.tick(&s, 31_000).is_empty());
    }

    #[test]
    fn placing_resets_move_clock_and_total_stays() {
        let s = seats();
        let mut g = Gomoku::new();
        g.on_seats_changed(&s, 5_000);
        assert_eq!(g.move_deadline_ms, 35_000);
        assert_eq!(g.total_deadline_ms, 605_000);
        g.handle(&s, &s[0], &"p1".into(), GameAction::Place { r: 7, c: 7 }, 8_000).unwrap();
        assert_eq!(g.move_deadline_ms, 38_000, "每步限时按换手时刻重新计时");
        assert_eq!(g.total_deadline_ms, 605_000, "总限时不随落子重置");
        assert!(g.tick(&s, 37_999).is_empty(), "39s 前落子：p2 还有时间");
        g.handle(&s, &s[0], &"p2".into(), GameAction::Place { r: 8, c: 8 }, 39_999).unwrap();
        assert_eq!(g.move_deadline_ms, 69_999);
    }

    #[test]
    fn total_timeout_loses_for_player_to_move() {
        let s = seats();
        let mut g = Gomoku::new();
        g.configure(10, 60); // 总限时 10 秒，每步 60 秒
        g.on_seats_changed(&s, 0);
        g.handle(&s, &s[0], &"p1".into(), GameAction::Place { r: 7, c: 7 }, 3_000).unwrap();
        g.handle(&s, &s[0], &"p2".into(), GameAction::Place { r: 8, c: 8 }, 6_000).unwrap();
        // 现在轮到 p1，总限时 10_000 到
        assert!(g.tick(&s, 9_999).is_empty());
        let logs = g.tick(&s, 10_000);
        assert!(logs[0].contains("总限时"));
        match &g.phase {
            GomokuPhase::Won { winner, .. } => assert_eq!(winner, "p2"),
            other => panic!("expected Won, got {other:?}"),
        }
        assert!(g.result_text.as_deref().unwrap().contains("黑方超时判负"));
        assert!(g.result_text.as_deref().unwrap().contains("总限时"));
    }

    #[test]
    fn zero_limits_mean_no_timer() {
        let s = seats();
        let mut g = Gomoku::new();
        g.configure(0, 0);
        g.on_seats_changed(&s, 0);
        assert!(!g.needs_tick());
        place(&mut g, &s, "p1", 7, 7).unwrap();
        assert!(g.tick(&s, 10_000_000).is_empty());
        let GameView::Gomoku(v) = g.view_for(&s, &s[0], &"p1".into()) else { panic!() };
        assert_eq!(v.total_deadline_ms, 0);
        assert_eq!(v.move_deadline_ms, 0);
        assert_eq!(v.phase, GomokuPhase::Playing);
    }

    #[test]
    fn undo_pauses_clocks_until_accepted() {
        let (mut g, s) = started(); // 开局 0：每步 30s，总 600s
        place(&mut g, &s, "p1", 7, 7).unwrap();
        place(&mut g, &s, "p2", 8, 8).unwrap();
        // p1 在 5s 申请悔棋 → 暂停计时
        g.handle(&s, &s[0], &"p1".into(), GameAction::UndoRequest, 5_000).unwrap();
        let GameView::Gomoku(v) = g.view_for(&s, &s[0], &"p1".into()) else { panic!() };
        assert!(v.time_paused);
        assert!(!g.needs_tick(), "暂停期间不检查超时");
        assert!(g.tick(&s, 1_000_000).is_empty(), "暂停期间不会超时");
        // 对手在 25s 时同意 → 暂停 20s：总限时顺延 20s，这一手重新计 30s
        g.handle(&s, &s[0], &"p2".into(), GameAction::UndoAnswer { accept: true }, 25_000).unwrap();
        assert_eq!(g.total_deadline_ms, 600_000 + 20_000);
        assert_eq!(g.move_deadline_ms, 25_000 + 30_000);
        assert!(g.needs_tick(), "恢复后重新需要 tick");
        assert!(g.tick(&s, 54_999).is_empty());
        let logs = g.tick(&s, 55_000);
        assert!(logs[0].contains("每步限时"), "恢复后每步限时继续生效");
    }

    #[test]
    fn undo_reject_resumes_shifted_clock() {
        let (mut g, s) = started();
        place(&mut g, &s, "p1", 7, 7).unwrap();
        place(&mut g, &s, "p2", 8, 8).unwrap();
        // p1 在 10s 申请，p2 在 14s 拒绝 → 暂停 4s，每步截止从 30_000 顺延到 34_000
        g.handle(&s, &s[0], &"p1".into(), GameAction::UndoRequest, 10_000).unwrap();
        g.handle(&s, &s[0], &"p2".into(), GameAction::UndoAnswer { accept: false }, 14_000).unwrap();
        assert_eq!(g.move_deadline_ms, 34_000);
        assert_eq!(g.total_deadline_ms, 604_000);
        assert!(g.tick(&s, 33_999).is_empty());
        let logs = g.tick(&s, 34_000);
        assert!(logs[0].contains("超时"));
        match &g.phase {
            GomokuPhase::Won { winner, .. } => assert_eq!(winner, "p2", "轮到 p1 超时，p2 胜"),
            other => panic!("expected Won, got {other:?}"),
        }
    }

    #[test]
    fn host_can_set_time_control_and_next_game_uses_it() {
        let (mut g, s) = started();
        // 对局中不能改
        assert_eq!(
            g.handle(&s, &s[0], &"p1".into(), GameAction::SetTimeControl { total_secs: 300, move_secs: 15 }, 1_000)
                .unwrap_err()
                .code,
            "wrong_phase"
        );
        g.handle(&s, &s[1], &"p1".into(), GameAction::Resign, 2_000).unwrap();
        // 非房主不能改
        assert_eq!(
            g.handle(&s, &s[0], &"p2".into(), GameAction::SetTimeControl { total_secs: 300, move_secs: 15 }, 3_000)
                .unwrap_err()
                .code,
            "not_host"
        );
        let logs = g
            .handle(&s, &s[0], &"p1".into(), GameAction::SetTimeControl { total_secs: 300, move_secs: 15 }, 3_000)
            .unwrap();
        assert!(logs[0].contains("房主更新限时"), "日志: {logs:?}");
        assert_eq!(g.total_secs, 300);
        assert_eq!(g.move_secs, 15);
        // 双方再来一局 → 新时限生效
        g.handle(&s, &s[0], &"p1".into(), GameAction::Rematch, 4_000).unwrap();
        g.handle(&s, &s[0], &"p2".into(), GameAction::Rematch, 4_000).unwrap();
        assert_eq!(g.total_deadline_ms, 4_000 + 300_000);
        assert_eq!(g.move_deadline_ms, 4_000 + 15_000);
        // 等待状态下房主也能改；超上限的值被钳制
        let s2 = vec!["p1".to_string()];
        let mut g2 = Gomoku::new();
        g2.on_seats_changed(&s2, 0);
        g2.handle(&s2, &s2[0], &"p1".into(), GameAction::SetTimeControl { total_secs: 0, move_secs: 999_999 }, 0)
            .unwrap();
        assert_eq!(g2.total_secs, 0);
        assert_eq!(g2.move_secs, MAX_MOVE_SECS);
    }

    #[test]
    fn outcome_awards_win_loss_and_leave_then_taken_once() {
        let seats: Vec<PlayerId> = vec!["p1".into(), "p2".into()];
        // 五连：胜者 +30、败者 +10，只能取一次
        let mut g = Gomoku::new();
        g.on_seats_changed(&seats, 0);
        let mut t = 1_000;
        for c in 3..8u8 {
            g.handle(&seats, &seats[0], &"p1".into(), GameAction::Place { r: 7, c }, t).unwrap();
            if c < 7 {
                g.handle(&seats, &seats[0], &"p2".into(), GameAction::Place { r: 8, c }, t).unwrap();
            }
            t += 10;
        }
        assert!(matches!(g.phase, GomokuPhase::Won { .. }));
        let out = g.take_outcome().expect("五连后应有结算");
        assert_eq!(out.winner.as_deref(), Some("p1"));
        assert_eq!(
            out.awards.iter().map(|a| (a.player.as_str(), a.points)).collect::<Vec<_>>(),
            vec![("p1", 30), ("p2", 10)]
        );
        assert!(out.detail.as_deref().unwrap_or("").contains("五连"));
        assert!(g.take_outcome().is_none(), "同一局只结算一次");

        // 认输：认输方 +10、对手 +30
        let mut g2 = Gomoku::new();
        g2.on_seats_changed(&seats, 0);
        g2.handle(&seats, &seats[0], &"p1".into(), GameAction::Resign, 2_000).unwrap();
        let out2 = g2.take_outcome().expect("认输后应有结算");
        assert_eq!(out2.winner.as_deref(), Some("p2"));
        assert!(out2.awards.iter().any(|a| a.player == "p1" && a.points == 10));
        assert!(out2.awards.iter().any(|a| a.player == "p2" && a.points == 30));

        // 中途离开判对手胜：离场者同样计参与分（+10），胜者 +30
        let mut g3 = Gomoku::new();
        g3.on_seats_changed(&seats, 0);
        g3.handle(&seats, &seats[0], &"p1".into(), GameAction::Place { r: 7, c: 7 }, 3_000).unwrap();
        let logs = g3.on_player_removed(&["p1".into()], &"p2".into(), 3_100);
        assert!(logs.iter().any(|l| l.contains("获胜")), "logs: {logs:?}");
        let out3 = g3.take_outcome().expect("离开判胜后应有结算");
        assert_eq!(out3.winner.as_deref(), Some("p1"));
        assert!(out3.awards.iter().any(|a| a.player == "p1" && a.points == 30));
        assert!(out3.awards.iter().any(|a| a.player == "p2" && a.points == 10));
    }
}
