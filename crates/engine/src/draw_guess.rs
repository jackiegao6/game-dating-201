//! 你画我猜：3–8 人，每轮一人作画、其余人猜词。
//!
//! 流程：Lobby → (Choose 15s) → Drawing (90s) → Reveal (5s) → 下一轮 … → Finished。
//! 计分：猜中者按顺序 100 / 80 / 60 / 40，画手每被猜中一次 +30。

use std::collections::HashMap;

use crate::rng::Rng64;
use crate::words::{canonical, WORDS};
use crate::{Game, GameError, MatchOutcome, PlayerAward};
use protocol::*;

pub use protocol::{DRAW_GUESS_PICK_MS as PICK_MS, DRAW_GUESS_DRAW_MS as DRAW_MS, DRAW_GUESS_REVEAL_MS as REVEAL_MS};
pub const MAX_ROUNDS: u32 = DRAW_GUESS_DEFAULT_ROUNDS as u32;
/// 作画时间过半自动揭示答案首字。
pub const HINT_AFTER_MS: u64 = DRAW_MS / 2;
/// 本轮猜错达到这么多次也会揭示首字。
pub const HINT_AFTER_WRONG: usize = 6;
/// 短答案不提示：两字词揭示首字等于直接送一半，线索过重。
pub const HINT_MIN_CHARS: usize = 3;
const MAX_GUESSES_PER_ROUND: usize = 80;
/// 画笔上限：保证整轮 strokes 序列化后的全量快照可控制在几百 KB 内（防大载荷 DoS）。
pub const MAX_STROKES: usize = 800;
pub const MAX_POINTS_PER_STROKE: usize = 200;
pub const MAX_TOTAL_POINTS: usize = 18_000;
/// 宽松规则「包含」匹配的最小猜词长度：防止单字蒙中（如猜「子」命中「桌子」）。
pub const LOOSE_MIN_GUESS_CHARS: usize = 2;
/// 轮数设置：0 表示每人画一次（开局按实际人数定轮数），1–MAX_ROUNDS_SETTING 为固定轮数。
pub const ROUNDS_PER_PLAYER: u8 = 0;
pub use protocol::DRAW_GUESS_MAX_ROUNDS as MAX_ROUNDS_SETTING;

#[derive(Debug, Clone)]
pub struct DrawGuess {
    phase: DgPhase,
    round: u32,
    /// 本局锁定的总轮数（开局时由 rounds_setting 与人数决定）。
    max_rounds: u32,
    /// 轮数设置：0 = 每人画一次，1–5 固定轮数（房主在等待/结束后可改，下一局生效）。
    rounds_setting: u8,
    /// 词库难度：简单 = 两字词；标准 = 全部；进阶 = 三字 / 四字词（下一局生效）。
    word_level: WordLevel,
    /// 本轮参与者（含画手），每轮开始时刷新为房间当前玩家。
    order: Vec<PlayerId>,
    drawer: Option<PlayerId>,
    next_drawer: Option<PlayerId>,
    word: Option<String>,
    candidates: Vec<String>,
    strokes: Vec<Stroke>,
    /// 笔画版本号：每次笔画变化（落笔 / 撤销 / 清空 / 换轮 / 开新局）递增。
    strokes_rev: u64,
    /// 当前已存笔画的总点数（用于 MAX_TOTAL_POINTS 预算控制）。
    stroke_points: usize,
    deadline_ms: u64,
    scores: HashMap<PlayerId, u32>,
    guessed: Vec<PlayerId>,
    guesses: Vec<GuessItem>,
    /// 本局（一次 Start 到 Finished）已经亮过相的词下标：不管是作为候选出现还是被选中作答，
    /// 都不会在同一局里再次出现。下一局（再次 Start）时清空。
    used_words: Vec<bool>,
    /// 猜词规则：false = 精确（同词 + 内置别名），true = 宽松（猜词包含答案或答案包含猜词也算）。
    loose_matching: bool,
    /// 本轮是否已经给出了首字提示。
    hint_revealed: bool,
    /// 本局结束时的结算结果（按名次给分），由 server 通过 `take_outcome` 取走。
    pending_outcome: Option<MatchOutcome>,
    rng: Rng64,
}

impl DrawGuess {
    pub fn new(seed: u64) -> Self {
        Self {
            phase: DgPhase::Lobby,
            round: 0,
            max_rounds: MAX_ROUNDS,
            rounds_setting: MAX_ROUNDS as u8,
            word_level: WordLevel::Mixed,
            order: Vec::new(),
            drawer: None,
            next_drawer: None,
            word: None,
            candidates: Vec::new(),
            strokes: Vec::new(),
            strokes_rev: 0,
            stroke_points: 0,
            deadline_ms: 0,
            scores: HashMap::new(),
            guessed: Vec::new(),
            guesses: Vec::new(),
            used_words: Vec::new(),
            loose_matching: false,
            hint_revealed: false,
            pending_outcome: None,
            rng: Rng64::new(seed),
        }
    }

    /// 当前答案是否允许首字提示：两字词不提示，三字及以上才提示。
    fn hint_eligible(&self) -> bool {
        self.word.as_ref().is_some_and(|w| w.chars().count() >= HINT_MIN_CHARS)
    }

    /// 清空画布并推进笔画版本号（换轮 / 开始作画 / 重开时用）。
    fn clear_strokes(&mut self) {
        self.strokes.clear();
        self.stroke_points = 0;
        self.strokes_rev = self.strokes_rev.wrapping_add(1);
    }

    fn bump_strokes(&mut self) {
        self.strokes_rev = self.strokes_rev.wrapping_add(1);
    }

    /// 轮数设置换算成实际总轮数：0 = 每人画一次（按开局人数，限制 3–8），否则固定值。
    fn planned_max_rounds(&self, seats: &[PlayerId]) -> u32 {
        if self.rounds_setting == ROUNDS_PER_PLAYER {
            seats.len().clamp(GameKind::DrawGuess.min_players(),GameKind::DrawGuess.max_active_players()) as u32
        } else {
            self.rounds_setting as u32
        }
    }

    /// 揭示答案首字（作画过半或猜错次数够多时调用）。重复调用无副作用。
    /// 两字词（或答案还没确定）不触发，也不消耗「已提示」标记。
    fn reveal_hint(&mut self) -> Vec<String> {
        if self.hint_revealed || !self.hint_eligible() {
            return Vec::new();
        }
        let Some(first) = self.word.as_ref().and_then(|w| w.chars().next()) else {
            return Vec::new();
        };
        self.hint_revealed = true;
        vec![format!("提示：答案的第一个字是「{first}」")]
    }

    /// 从词库里挑 `n` 个本局还没出现过的词；候选一经展示就记为已用。
    /// 只从当前词库档位允许的词里抽（两字词 / 全部 / 三字及以上）。
    /// 词库快被掏空（理论上仅有极小词库才会发生）时清空记录重新开始。
    fn pick_candidates(&mut self, n: usize) -> Vec<String> {
        let words: &[&'static str] = &WORDS;
        let level = self.word_level;
        let mut avail: Vec<usize> = (0..words.len())
            .filter(|&i| !self.used_words.get(i).copied().unwrap_or(false) && level_allows(level, words[i]))
            .collect();
        if avail.len() < n {
            self.used_words.clear();
            avail = (0..words.len()).filter(|&i| level_allows(level, words[i])).collect();
        }
        if self.used_words.len() < words.len() {
            self.used_words.resize(words.len(), false);
        }
        let picks = self.rng.pick_n(&avail, n);
        for &i in &picks {
            self.used_words[i] = true;
        }
        picks.into_iter().map(|i| words[i].to_string()).collect()
    }

    pub fn phase(&self) -> DgPhase {
        self.phase
    }

    fn guesser_count(&self) -> usize {
        self.order.iter().filter(|p| Some(*p) != self.drawer.as_ref()).count()
    }

    /// 进入下一轮（轮次 +1）。人数不足时回到 Lobby 等待。
    fn next_round(&mut self, seats: &[PlayerId], now_ms: u64) -> Vec<String> {
        let seats: Vec<PlayerId> = seats.to_vec();
        if seats.len() < GameKind::DrawGuess.min_players() {
            self.phase = DgPhase::Lobby;
            self.deadline_ms = 0;
            self.word = None;
            self.candidates.clear();
            self.clear_strokes();
            self.guesses.clear();
            self.guessed.clear();
            self.order.clear();
            self.drawer = None;
            return vec!["人数不足 3 人，等待新玩家加入后由房主重新开始".to_string()];
        }
        self.round += 1;
        self.order = seats.clone();
        for p in &seats {
            self.scores.entry(p.clone()).or_insert(0);
        }
        // 选择本轮画手：从 next_drawer 开始找，找不到则从头
        let drawer = self
            .next_drawer
            .as_ref()
            .and_then(|nd| self.order.iter().position(|p| p == nd))
            .map(|i| self.order[i].clone())
            .unwrap_or_else(|| self.order[0].clone());
        let idx = self.order.iter().position(|p| p == &drawer).unwrap_or(0);
        self.next_drawer = self.order.get((idx + 1) % self.order.len()).cloned();
        self.drawer = Some(drawer.clone());
        self.word = None;
        self.candidates = self.pick_candidates(3);
        self.clear_strokes();
        self.guesses.clear();
        self.guessed.clear();
        self.hint_revealed = false;
        self.phase = DgPhase::Choosing;
        self.deadline_ms = now_ms + PICK_MS;
        vec![format!(
            "第 {} / {} 轮：@{drawer} 来画，选词中…",
            self.round, self.max_rounds
        )]
    }

    fn begin_drawing(&mut self, now_ms: u64) -> Vec<String> {
        self.phase = DgPhase::Drawing;
        self.deadline_ms = now_ms + DRAW_MS;
        self.clear_strokes();
        self.guesses.clear();
        self.guessed.clear();
        self.hint_revealed = false;
        vec![format!(
            "@{} 选好了词，开始作画（{} 秒）",
            self.drawer.clone().unwrap_or_default(),
            DRAW_MS / 1000
        )]
    }

    fn end_round(&mut self, now_ms: u64) -> Vec<String> {
        self.phase = DgPhase::Reveal;
        self.deadline_ms = now_ms + REVEAL_MS;
        let ans = self.word.clone().unwrap_or_else(|| "（无）".to_string());
        vec![format!("本轮结束，答案是「{ans}」")]
    }

    fn finish(&mut self) -> Vec<String> {
        self.phase = DgPhase::Finished;
        self.deadline_ms = 0;
        let mut rank: Vec<(PlayerId, u32)> = self.scores.iter().map(|(k, v)| (k.clone(), *v)).collect();
        rank.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(&b.0)));
        let _ = self.word.take();
        // 结算：按本局总分排名，第 1 名 +30、第 2 名 +20、第 3 名 +10、其余 +5；
        // 并列同分视为同一名次（如两人并列第 1 都 +30）。
        if !rank.is_empty() {
            let awards: Vec<PlayerAward> = rank
                .iter()
                .map(|(p, score)| {
                    let place = 1 + rank.iter().filter(|(_, s)| s > score).count();
                    let points = match place {
                        1 => 30,
                        2 => 20,
                        3 => 10,
                        _ => 5,
                    };
                    PlayerAward { player: p.clone(), points }
                })
                .collect();
            self.pending_outcome = Some(MatchOutcome {
                winner: rank.first().map(|(p, _)| p.clone()),
                winner_label: None,
                awards,
                detail: rank.first().map(|(_, s)| format!("最高分 {s} 分")),
            });
        }
        match rank.first() {
            Some((winner, score)) => vec![format!("游戏结束！@{winner} 以 {score} 分获得第一名")],
            None => vec!["游戏结束".to_string()],
        }
    }

    fn ranking(&self) -> Vec<ScoreEntry> {
        if self.phase != DgPhase::Finished {
            return Vec::new();
        }
        let mut v: Vec<ScoreEntry> = self
            .scores
            .iter()
            .map(|(p, s)| ScoreEntry { player: p.clone(), score: *s })
            .collect();
        v.sort_by(|a, b| b.score.cmp(&a.score).then(a.player.cmp(&b.player)));
        v
    }
}

/// 词库档位是否允许这个词（简单 = 两字；标准 = 全部；进阶 = 三字及以上）。
fn level_allows(level: WordLevel, word: &str) -> bool {
    let n = word.chars().count();
    match level {
        WordLevel::Simple => n == 2,
        WordLevel::Mixed => true,
        WordLevel::Hard => n >= 3,
    }
}

/// 词库档位的中文说明（日志与前端文案一致）。
pub fn word_level_label(level: WordLevel) -> &'static str {
    match level {
        WordLevel::Simple => "简单（两字词）",
        WordLevel::Mixed => "标准（全部词库）",
        WordLevel::Hard => "进阶（三字 / 四字词）",
    }
}

/// 猜词归一化：只保留字母数字（含 CJK），转小写。
pub fn normalize_guess(s: &str) -> String {
    s.chars()
        .filter(|c| c.is_alphanumeric())
        .flat_map(|c| c.to_lowercase())
        .collect()
}

impl DrawGuess {
    fn build_view(
        &self,
        seats: &[PlayerId],
        host: &PlayerId,
        actor: &PlayerId,
        include_strokes: bool,
    ) -> DrawGuessView {
        let you_are_drawer = self.drawer.as_deref() == Some(actor);
        let reveal_like = matches!(self.phase, DgPhase::Reveal | DgPhase::Finished);
        let word = if you_are_drawer || reveal_like { self.word.clone() } else { None };
        let candidates = if you_are_drawer && self.phase == DgPhase::Choosing {
            Some(self.candidates.clone())
        } else {
            None
        };
        let word_len = if matches!(self.phase, DgPhase::Drawing | DgPhase::Reveal) && !you_are_drawer {
            self.word.as_ref().map(|w| w.chars().count())
        } else {
            None
        };
        let you_guessed = self.guessed.contains(&actor.to_string());
        let guesses: Vec<GuessItem> = self
            .guesses
            .iter()
            .map(|g| {
                let text = if g.correct {
                    if you_are_drawer || reveal_like || you_guessed {
                        self.word.clone()
                    } else {
                        None
                    }
                } else {
                    g.text.clone()
                };
                GuessItem { player: g.player.clone(), text, correct: g.correct }
            })
            .collect();
        let scores: Vec<ScoreEntry> = seats
            .iter()
            .map(|p| ScoreEntry { player: p.clone(), score: *self.scores.get(p).unwrap_or(&0) })
            .collect();
        let you_are_player = self.order.contains(&actor.to_string());
        // 首字提示：仅三字及以上、作画阶段、提示已触发且对猜者展示（画手与公布阶段直接看完整答案）
        let hint_enabled = self.hint_eligible();
        let hint_first_char = if self.hint_revealed && hint_enabled && !you_are_drawer && self.phase == DgPhase::Drawing {
            self.word.as_ref().and_then(|w| w.chars().next()).map(|c| c.to_string())
        } else {
            None
        };
        let guesser_total = if matches!(self.phase, DgPhase::Drawing | DgPhase::Reveal) {
            self.guesser_count() as u32
        } else {
            0
        };
        // 公布阶段：本轮得分明细（谁猜中了、按第几个猜中加了多少分、画手加了多少分）
        let round_scores: Vec<RoundScore> = if self.phase == DgPhase::Reveal {
            const ORDER_GAIN: [u32; 4] = [100, 80, 60, 40];
            let mut order_map: HashMap<&str, (u32, u32)> = HashMap::new();
            for (idx, p) in self.guessed.iter().enumerate() {
                let gain = ORDER_GAIN.get(idx).copied().unwrap_or(40);
                order_map.insert(p.as_str(), ((idx + 1) as u32, gain));
            }
            let drawer_gain = 30 * self.guessed.len() as u32;
            self.order
                .iter()
                .map(|p| {
                    let is_drawer = self.drawer.as_ref() == Some(p);
                    let (guess_order, gained) = if is_drawer {
                        (None, drawer_gain)
                    } else {
                        match order_map.get(p.as_str()) {
                            Some((o, g)) => (Some(*o), *g),
                            None => (None, 0),
                        }
                    };
                    RoundScore { player: p.clone(), gained, guess_order, is_drawer }
                })
                .collect()
        } else {
            Vec::new()
        };
        DrawGuessView {
            phase: self.phase,
            round: self.round,
            // Lobby 里按当前设置与人数预览本局总轮数；一旦开局就锁定
            max_rounds: if self.phase == DgPhase::Lobby {
                self.planned_max_rounds(seats)
            } else {
                self.max_rounds
            },
            rounds_setting: self.rounds_setting,
            word_level: self.word_level,
            drawer: self.drawer.clone(),
            word,
            word_len,
            candidates,
            strokes: if include_strokes { self.strokes.clone() } else { Vec::new() },
            strokes_rev: self.strokes_rev,
            strokes_complete: include_strokes,
            deadline_ms: self.deadline_ms,
            scores,
            guessed: self.guessed.clone(),
            guesses,
            you_are_drawer,
            you_guessed,
            you_are_player,
            can_start: actor == host && seats.len() >= GameKind::DrawGuess.min_players() && matches!(self.phase, DgPhase::Lobby | DgPhase::Finished),
            can_pick: you_are_drawer && self.phase == DgPhase::Choosing,
            ranking: self.ranking(),
            loose_matching: self.loose_matching,
            hint_enabled,
            hint_first_char,
            guesser_total,
            round_scores,
        }
    }
}

impl Game for DrawGuess {
    fn kind(&self) -> GameKind {
        GameKind::DrawGuess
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
                if actor != host {
                    return Err(GameError::new("not_host", "只有房主可以开始游戏"));
                }
                if !matches!(self.phase, DgPhase::Lobby | DgPhase::Finished) {
                    return Err(GameError::new("wrong_phase", "游戏已经在进行中"));
                }
                if seats.len() < GameKind::DrawGuess.min_players() {
                    return Err(GameError::new("not_enough_players", "至少需要 3 名玩家才能开始"));
                }
                self.round = 0;
                self.next_drawer = None;
                self.scores.clear();
                self.guesses.clear();
                self.guessed.clear();
                self.clear_strokes();
                self.hint_revealed = false;
                self.max_rounds = self.planned_max_rounds(seats);
                // 新的一局：清空"本局已出现的词"记录（同一局内的多轮之间共享）
                self.used_words.clear();
                let mut logs = vec!["你画我猜开始！".to_string()];
                logs.extend(self.next_round(seats, now_ms));
                Ok(logs)
            }
            GameAction::PickWord { index } => {
                if self.phase != DgPhase::Choosing {
                    return Err(GameError::new("wrong_phase", "当前不在选词阶段"));
                }
                if self.drawer.as_ref() != Some(actor) {
                    return Err(GameError::new("not_drawer", "只有画手可以选词"));
                }
                let idx = index as usize;
                if idx >= self.candidates.len() {
                    return Err(GameError::new("invalid_input", "候选词序号不合法"));
                }
                self.word = Some(self.candidates[idx].clone());
                Ok(self.begin_drawing(now_ms))
            }
            GameAction::SetGuessMode { loose } => {
                if actor != host {
                    return Err(GameError::new("not_host", "只有房主可以设置猜词规则"));
                }
                if !matches!(self.phase, DgPhase::Lobby | DgPhase::Finished) {
                    return Err(GameError::new("wrong_phase", "对局进行中不能修改猜词规则，下一局生效"));
                }
                self.loose_matching = loose;
                Ok(vec![format!(
                    "房主设置猜词规则：{}",
                    if loose { "宽松（猜中包含答案也算）" } else { "精确（同词与常见别名）" }
                )])
            }
            GameAction::SetRounds { rounds } => {
                if actor != host {
                    return Err(GameError::new("not_host", "只有房主可以设置轮数"));
                }
                if !matches!(self.phase, DgPhase::Lobby | DgPhase::Finished) {
                    return Err(GameError::new("wrong_phase", "对局进行中不能修改轮数，下一局生效"));
                }
                let setting = if rounds == ROUNDS_PER_PLAYER {
                    ROUNDS_PER_PLAYER
                } else {
                    rounds.clamp(1, MAX_ROUNDS_SETTING)
                };
                self.rounds_setting = setting;
                Ok(vec![format!(
                    "房主设置轮数：{}",
                    if setting == ROUNDS_PER_PLAYER {
                        "每人画一次（按开局人数）".to_string()
                    } else {
                        format!("共 {setting} 轮")
                    }
                )])
            }
            GameAction::SkipRound => {
                if self.phase != DgPhase::Drawing || self.drawer.as_ref() != Some(actor) {
                    return Err(GameError::new("not_drawer", "只有当前画手可以跳过本轮"));
                }
                Ok(self.end_round(now_ms))
            }
            GameAction::SetWordLevel { level } => {
                if actor != host {
                    return Err(GameError::new("not_host", "只有房主可以设置词库难度"));
                }
                if !matches!(self.phase, DgPhase::Lobby | DgPhase::Finished) {
                    return Err(GameError::new("wrong_phase", "对局进行中不能修改词库难度，下一局生效"));
                }
                self.word_level = level;
                Ok(vec![format!("房主设置词库：{}", word_level_label(level))])
            }
            _ => Err(GameError::new("wrong_game", "你画我猜不支持该动作")),
        }
    }

    fn tick(&mut self, seats: &[PlayerId], now_ms: u64) -> Vec<String> {
        if self.deadline_ms == 0 {
            return Vec::new();
        }
        match self.phase {
            DgPhase::Choosing => {
                if now_ms < self.deadline_ms {
                    return Vec::new();
                }
                // 超时自动取第一个候选词
                if self.word.is_none() {
                    self.word = self.candidates.first().cloned();
                }
                let mut logs = vec![format!(
                    "@{} 选词超时，系统随机指定了一个词",
                    self.drawer.clone().unwrap_or_default()
                )];
                logs.extend(self.begin_drawing(now_ms));
                logs
            }
            DgPhase::Drawing => {
                let mut logs = Vec::new();
                // 作画过半：揭示首字提示（未到截止时间也响应；两字词不提示）
                if !self.hint_revealed
                    && self.hint_eligible()
                    && now_ms >= self.deadline_ms.saturating_sub(HINT_AFTER_MS)
                {
                    logs.extend(self.reveal_hint());
                }
                if now_ms >= self.deadline_ms {
                    logs.extend(self.end_round(now_ms));
                }
                logs
            }
            DgPhase::Reveal => {
                if now_ms < self.deadline_ms {
                    return Vec::new();
                }
                if self.round >= self.max_rounds {
                    self.finish()
                } else {
                    self.next_round(seats, now_ms)
                }
            }
            _ => Vec::new(),
        }
    }

    fn needs_tick(&self) -> bool {
        self.deadline_ms != 0
    }

    fn on_seats_changed(&mut self, seats: &[PlayerId], _now_ms: u64) -> Vec<String> {
        // 新加入者先记 0 分；本轮为观战，下一轮开始成为参与者。
        for p in seats {
            self.scores.entry(p.clone()).or_insert(0);
        }
        Vec::new()
    }

    fn on_player_removed(&mut self, seats: &[PlayerId], player: &PlayerId, now_ms: u64) -> Vec<String> {
        let mut logs = vec![format!("@{player} 离开了房间")];
        self.scores.remove(player);
        self.guessed.retain(|p| p != player);
        let was_in_round = self.order.contains(player);
        self.order.retain(|p| p != player);
        if self.order.len() < 2 && matches!(self.phase, DgPhase::Choosing | DgPhase::Drawing) {
            logs.extend(self.end_round(now_ms));
            return logs;
        }
        if self.drawer.as_deref() == Some(player.as_str()) {
            if matches!(self.phase, DgPhase::Choosing | DgPhase::Drawing) {
                logs.extend(self.end_round(now_ms));
                self.drawer = None;
            }
        } else if was_in_round && self.phase == DgPhase::Drawing {
            // 画手仍在：若剩下的人全猜中了则提前结束
            let guessers = self.guesser_count();
            if guessers == 0 || self.guessed.iter().filter(|g| self.order.contains(g)).count() >= guessers {
                logs.extend(self.end_round(now_ms));
            }
        }
        // 人数不足且不在进行中：下一轮 next_round 会自己回 Lobby
        let _ = seats;
        logs
    }

    fn phase_label(&self) -> &'static str {
        match self.phase {
            DgPhase::Lobby => "waiting",
            DgPhase::Choosing | DgPhase::Drawing | DgPhase::Reveal => "playing",
            DgPhase::Finished => "ended",
        }
    }

    fn take_outcome(&mut self) -> Option<MatchOutcome> {
        self.pending_outcome.take()
    }

    fn view_for(&self, seats: &[PlayerId], host: &PlayerId, actor: &PlayerId) -> GameView {
        GameView::DrawGuess(self.build_view(seats, host, actor, true))
    }

    fn view_for_light(&self, seats: &[PlayerId], host: &PlayerId, actor: &PlayerId) -> GameView {
        GameView::DrawGuess(self.build_view(seats, host, actor, false))
    }

    fn strokes_rev(&self) -> u64 {
        self.strokes_rev
    }

    fn draw(&mut self, actor: &PlayerId, event: DrawEvent) -> bool {
        if self.phase != DgPhase::Drawing || self.drawer.as_deref() != Some(actor.as_str()) {
            return false;
        }
        if event.clear {
            self.clear_strokes();
            return true;
        }
        if event.undo {
            // 撤销画手最近一笔：同一 sid 的所有分片一起撤掉
            let Some(last) = self.strokes.last() else { return false };
            let last_sid = last.sid;
            if last_sid == 0 {
                if let Some(stroke) = self.strokes.pop() {
                    self.stroke_points = self.stroke_points.saturating_sub(stroke.points.len());
                }
            } else {
                while let Some(stroke) = self.strokes.last() {
                    if stroke.sid != last_sid {
                        break;
                    }
                    let stroke = self.strokes.pop().unwrap();
                    self.stroke_points = self.stroke_points.saturating_sub(stroke.points.len());
                }
            }
            self.bump_strokes();
            return true;
        }
        let Some(mut stroke) = event.stroke else { return false };
        if stroke.points.is_empty() || stroke.points.len() > MAX_POINTS_PER_STROKE {
            return false;
        }
        for p in &mut stroke.points {
            p[0] = p[0].clamp(0.0, 1.0);
            p[1] = p[1].clamp(0.0, 1.0);
        }
        stroke.width = stroke.width.clamp(1.0, 64.0);
        // 颜色只允许 hex 形式，防止奇怪内容进入前端
        let ok_color = stroke.color.len() == 7
            && stroke.color.starts_with('#')
            && stroke.color[1..].chars().all(|c| c.is_ascii_hexdigit());
        if !ok_color {
            stroke.color = "#111111".to_string();
        }
        // 单轮笔画预算：超限的追加直接拒绝（不踢旧笔画，避免已显示的画面与快照不一致）
        if self.strokes.len() >= MAX_STROKES || self.stroke_points + stroke.points.len() > MAX_TOTAL_POINTS {
            return false;
        }
        self.stroke_points += stroke.points.len();
        self.strokes.push(stroke);
        self.bump_strokes();
        true
    }

    fn guess(&mut self, actor: &PlayerId, text: &str, now_ms: u64) -> Result<Vec<String>, GameError> {
        // 纯聊天：以 "/" 开头的内容不按猜词处理（不记入猜词记录、不计猜错、不触发首字提示），
        // 画手 / 已猜中者 / 观战者也能发；任何阶段都允许。
        if let Some(rest) = text.trim().strip_prefix('/') {
            let clean: String = rest.trim().chars().filter(|c| !c.is_control()).take(MAX_CHAT_LEN).collect();
            if clean.is_empty() {
                return Ok(Vec::new());
            }
            return Ok(vec![format!("@{actor}：{clean}")]);
        }
        if self.phase != DgPhase::Drawing {
            return Err(GameError::new("wrong_phase", "现在不是猜词时间"));
        }
        if self.drawer.as_deref() == Some(actor.as_str()) {
            return Err(GameError::new("drawer_cannot_guess", "画手不能猜词"));
        }
        if !self.order.contains(&actor.to_string()) {
            return Err(GameError::new("not_player", "本轮观战中，下一轮开始参与计分"));
        }
        if self.guessed.contains(&actor.to_string()) {
            return Err(GameError::new("already_guessed", "你已经猜中了，等其他人"));
        }
        let raw: String = text.trim().chars().take(MAX_GUESS_LEN).collect();
        if raw.is_empty() {
            return Err(GameError::new("invalid_input", "输入为空"));
        }
        if self.guesses.len() >= MAX_GUESSES_PER_ROUND {
            return Err(GameError::new("throttled", "本轮猜词次数已达上限"));
        }
        let target_norm = normalize_guess(self.word.as_deref().unwrap_or(""));
        let target = canonical(&target_norm);
        let guess_norm = normalize_guess(&raw);
        let guess = canonical(&guess_norm);
        // 精确模式：同词或互为别名；宽松模式：包含答案（或答案包含猜词）也算，
        // 但「包含」只对至少 2 个字的猜词生效，防止单字蒙中（如猜「子」命中「桌子」）。
        let target_len = target.chars().count();
        let guess_len = guess.chars().count();
        let exact_match = target_len > 0 && guess == target;
        let contains_match = self.loose_matching
            && target_len > 0
            && guess_len >= LOOSE_MIN_GUESS_CHARS
            && (guess.contains(target) || target.contains(guess));
        if exact_match || contains_match {
            let rank = self.guessed.len();
            let gain: u32 = match rank {
                0 => 100,
                1 => 80,
                2 => 60,
                _ => 40,
            };
            *self.scores.entry(actor.clone()).or_insert(0) += gain;
            if let Some(d) = self.drawer.clone() {
                *self.scores.entry(d).or_insert(0) += 30;
            }
            self.guessed.push(actor.clone());
            self.guesses.push(GuessItem { player: actor.clone(), text: None, correct: true });
            let mut logs = vec![format!("@{actor} 猜中了！+{gain} 分")];
            if self.guessed.len() >= self.guesser_count() {
                logs.extend(self.end_round(now_ms));
            }
            Ok(logs)
        } else {
            self.guesses.push(GuessItem { player: actor.clone(), text: Some(raw), correct: false });
            // 本轮猜错次数够多 → 揭示首字
            let wrong = self.guesses.iter().filter(|g| !g.correct).count();
            if !self.hint_revealed && self.hint_eligible() && wrong >= HINT_AFTER_WRONG {
                return Ok(self.reveal_hint());
            }
            Ok(Vec::new())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const T0: u64 = 1_000_000;

    fn three() -> Vec<PlayerId> {
        vec!["p1".into(), "p2".into(), "p3".into()]
    }

    fn started() -> (DrawGuess, Vec<PlayerId>) {
        let seats = three();
        let mut g = DrawGuess::new(42);
        g.handle(&seats, &seats[0], &"p1".into(), GameAction::Start, T0).unwrap();
        (g, seats)
    }

    fn choose_word(g: &mut DrawGuess, seats: &[PlayerId], drawer: &str) {
        g.handle(seats, &seats[0], &drawer.into(), GameAction::PickWord { index: 0 }, T0 + 1000).unwrap();
    }

    #[test]
    fn start_requires_host_and_three_players() {
        let seats2: Vec<PlayerId> = vec!["p1".into(), "p2".into()];
        let mut g = DrawGuess::new(1);
        assert_eq!(
            g.handle(&seats2, &seats2[0], &"p1".into(), GameAction::Start, T0).unwrap_err().code,
            "not_enough_players"
        );
        let seats3 = three();
        assert_eq!(
            g.handle(&seats3, &seats3[0], &"p2".into(), GameAction::Start, T0).unwrap_err().code,
            "not_host"
        );
        g.handle(&seats3, &seats3[0], &"p1".into(), GameAction::Start, T0).unwrap();
        assert_eq!(g.phase(), DgPhase::Choosing);
        assert_eq!(g.drawer.as_deref(), Some("p1"));
        assert_eq!(g.candidates.len(), 3);
    }

    #[test]
    fn pick_word_starts_drawing_and_word_hidden_from_guessers() {
        let (mut g, seats) = started();
        choose_word(&mut g, &seats, "p1");
        assert_eq!(g.phase(), DgPhase::Drawing);
        let word = g.word.clone().unwrap();
        // 画手能看到词
        let drawer_view = g.view_for(&seats, &"p1".into(), &"p1".into());
        let GameView::DrawGuess(v) = drawer_view else { panic!() };
        assert_eq!(v.word.as_deref(), Some(word.as_str()));
        // 猜者看不到词，只有长度
        let GameView::DrawGuess(v) = g.view_for(&seats, &"p1".into(), &"p2".into()) else { panic!() };
        assert_eq!(v.word, None);
        assert_eq!(v.word_len, Some(word.chars().count()));
        assert!(v.candidates.is_none());
        // 序列化后的 JSON 里不能泄露词（若词不是常见字段值）
        let json = serde_json::to_string(&GameView::DrawGuess(v)).unwrap();
        assert!(json.contains("\"word\":null"), "猜者视图的 word 必须是 null: {json}");
        assert!(!json.contains(&format!("\"{word}\"")), "JSON 里泄露了答案词");
    }

    #[test]
    fn only_drawer_can_pick_and_pick_index_checked() {
        let (mut g, seats) = started();
        assert_eq!(
            g.handle(&seats, &seats[0], &"p2".into(), GameAction::PickWord { index: 0 }, T0).unwrap_err().code,
            "not_drawer"
        );
        assert_eq!(
            g.handle(&seats, &seats[0], &"p1".into(), GameAction::PickWord { index: 9 }, T0).unwrap_err().code,
            "invalid_input"
        );
    }

    #[test]
    fn scoring_order_and_drawer_bonus() {
        let (mut g, seats) = started();
        choose_word(&mut g, &seats, "p1");
        let word = g.word.clone().unwrap();
        // 错误猜测
        g.guess(&"p2".into(), "完全不对", T0 + 2000).unwrap();
        assert_eq!(g.guesses.len(), 1);
        assert!(!g.guesses[0].correct);
        // 第一个猜中：+100，画手 +30
        g.guess(&"p2".into(), &format!(" {word} "), T0 + 3000).unwrap();
        assert_eq!(g.scores["p2"], 100);
        assert_eq!(g.scores["p1"], 30);
        assert!(g.guesses.last().unwrap().text.is_none());
        // 同一人再猜 → 拒绝
        assert_eq!(g.guess(&"p2".into(), &word, T0 + 3100).unwrap_err().code, "already_guessed");
        // 第二个猜中：+80
        g.guess(&"p3".into(), &word, T0 + 4000).unwrap();
        assert_eq!(g.scores["p3"], 80);
        assert_eq!(g.scores["p1"], 60);
        // 全部猜中 → 进入 Reveal
        assert_eq!(g.phase(), DgPhase::Reveal);
    }

    #[test]
    fn guess_normalization_ignores_case_space_and_punctuation() {
        assert_eq!(normalize_guess("  Hello, World! "), "helloworld");
        assert_eq!(normalize_guess("西瓜？"), "西瓜");
    }

    #[test]
    fn drawer_cannot_guess_and_spectator_cannot_guess() {
        let (mut g, seats) = started();
        choose_word(&mut g, &seats, "p1");
        assert_eq!(g.guess(&"p1".into(), "x", T0 + 2000).unwrap_err().code, "drawer_cannot_guess");
        // p4 中途加入：不在本轮 order
        let mut seats4 = seats.clone();
        seats4.push("p4".into());
        g.on_seats_changed(&seats4, T0 + 2500);
        assert_eq!(g.guess(&"p4".into(), "x", T0 + 2600).unwrap_err().code, "not_player");
    }

    #[test]
    fn timeouts_advance_phases_and_finish() {
        let (mut g, seats) = started();
        // Choosing 15s 超时 → 自动选词并进入 Drawing
        let logs = g.tick(&seats, T0 + PICK_MS);
        assert!(!logs.is_empty());
        assert_eq!(g.phase(), DgPhase::Drawing);
        assert!(g.word.is_some());
        // Drawing 90s 超时 → Reveal
        let dl = g.deadline_ms;
        g.tick(&seats, dl);
        assert_eq!(g.phase(), DgPhase::Reveal);
        // Reveal 5s 超时 → 下一轮 Choosing
        let dl = g.deadline_ms;
        let logs = g.tick(&seats, dl);
        assert_eq!(g.phase(), DgPhase::Choosing);
        assert_eq!(g.round, 2);
        assert!(logs[0].contains("第 2 / 3 轮"));
        // 画手轮换到 p2
        assert_eq!(g.drawer.as_deref(), Some("p2"));
    }

    #[test]
    fn three_rounds_then_finished_with_ranking() {
        let (mut g, seats) = started();
        for round in 1..=3u32 {
            assert_eq!(g.phase(), DgPhase::Choosing);
            let drawer = g.drawer.clone().unwrap();
            g.handle(&seats, &seats[0], &drawer, GameAction::PickWord { index: 0 }, T0).unwrap();
            let word = g.word.clone().unwrap();
            for p in seats.iter().filter(|p| **p != drawer) {
                g.guess(p, &word, T0 + 1000).unwrap();
            }
            assert_eq!(g.phase(), DgPhase::Reveal, "round {round}");
            let dl = g.deadline_ms;
            g.tick(&seats, dl + 10);
            if round < 3 {
                assert_eq!(g.phase(), DgPhase::Choosing);
            }
        }
        assert_eq!(g.phase(), DgPhase::Finished);
        let GameView::DrawGuess(v) = g.view_for(&seats, &"p1".into(), &"p1".into()) else { panic!() };
        assert_eq!(v.ranking.len(), 3);
        assert!(v.ranking[0].score >= v.ranking[1].score);
        // 每人各画一轮且每轮都被猜中；分数应完全相同（100+30 作为画手 …… 这里排序看总分即可）
        assert!(v.ranking.iter().all(|e| e.score > 0));
    }

    #[test]
    fn draw_only_accepted_from_drawer_during_drawing() {
        let (mut g, seats) = started();
        let stroke = Stroke { points: vec![[0.1, 0.2], [0.5, 0.6]], color: "#ff0000".into(), width: 4.0, sid: 0 };
        // Choosing 阶段拒绝
        assert!(!g.draw(&"p1".into(), DrawEvent { clear: false, undo: false, stroke: Some(stroke.clone()) }));
        choose_word(&mut g, &seats, "p1");
        // 非画手拒绝
        assert!(!g.draw(&"p2".into(), DrawEvent { clear: false, undo: false, stroke: Some(stroke.clone()) }));
        // 画手接受
        assert!(g.draw(&"p1".into(), DrawEvent { clear: false, undo: false, stroke: Some(stroke.clone()) }));
        assert_eq!(g.strokes.len(), 1);
        // 非法颜色被兜底，非法坐标被钳制
        let bad = Stroke { points: vec![[2.0, -1.0]], color: "javascript:alert(1)".into(), width: 999.0, sid: 0 };
        assert!(g.draw(&"p1".into(), DrawEvent { clear: false, undo: false, stroke: Some(bad) }));
        let last = g.strokes.last().unwrap();
        assert_eq!(last.points[0], [1.0, 0.0]);
        assert_eq!(last.color, "#111111");
        assert_eq!(last.width, 64.0);
        // 清空
        assert!(g.draw(&"p1".into(), DrawEvent { clear: true, undo: false, stroke: None }));
        assert!(g.strokes.is_empty());
    }

    #[test]
    fn oversized_or_over_budget_strokes_are_rejected() {
        let (mut g, seats) = started();
        choose_word(&mut g, &seats, "p1");
        // 单笔点数超上限
        let too_long = Stroke { points: vec![[0.5, 0.5]; MAX_POINTS_PER_STROKE + 1], color: "#111111".into(), width: 4.0, sid: 0 };
        assert!(!g.draw(&"p1".into(), DrawEvent { clear: false, undo: false, stroke: Some(too_long) }));
        // 正常笔画
        let ok = Stroke { points: vec![[0.1, 0.1], [0.2, 0.2]], color: "#111111".into(), width: 4.0, sid: 0 };
        assert!(g.draw(&"p1".into(), DrawEvent { clear: false, undo: false, stroke: Some(ok.clone()) }));
        assert_eq!(g.strokes.len(), 1);
        assert_eq!(g.stroke_points, 2);
        // 总点数预算用尽后拒绝新笔画，不丢旧笔画
        g.stroke_points = MAX_TOTAL_POINTS - 1;
        assert!(!g.draw(&"p1".into(), DrawEvent { clear: false, undo: false, stroke: Some(ok) }));
        assert_eq!(g.strokes.len(), 1);
        // 清空后预算重置
        assert!(g.draw(&"p1".into(), DrawEvent { clear: true, undo: false, stroke: None }));
        assert_eq!(g.stroke_points, 0);
        let ok2 = Stroke { points: vec![[0.3, 0.3]], color: "#111111".into(), width: 4.0, sid: 0 };
        assert!(g.draw(&"p1".into(), DrawEvent { clear: false, undo: false, stroke: Some(ok2) }));
        assert_eq!(g.strokes.len(), 1);
    }

    #[test]
    fn drawer_leaving_ends_round_and_removed_player_scores_cleared() {
        let (mut g, seats) = started();
        choose_word(&mut g, &seats, "p1");
        let remaining: Vec<PlayerId> = vec!["p2".into(), "p3".into()];
        let logs = g.on_player_removed(&remaining, &"p1".into(), T0 + 5000);
        assert!(logs.iter().any(|l| l.contains("答案是")));
        assert_eq!(g.phase(), DgPhase::Reveal);
        assert!(!g.scores.contains_key("p1"));
    }

    #[test]
    fn mid_game_joiner_becomes_player_next_round() {
        let (mut g, seats) = started();
        choose_word(&mut g, &seats, "p1");
        let mut s4 = seats.clone();
        s4.push("p4".into());
        g.on_seats_changed(&s4, T0 + 3000);
        let GameView::DrawGuess(v) = g.view_for(&s4, &"p1".into(), &"p4".into()) else { panic!() };
        assert!(!v.you_are_player);
        // 本轮结束进入下一轮后 p4 成为参与者
        g.tick(&s4, g.deadline_ms);
        g.tick(&s4, g.deadline_ms);
        let GameView::DrawGuess(v) = g.view_for(&s4, &"p1".into(), &"p4".into()) else { panic!() };
        assert!(v.you_are_player);
        assert_eq!(v.scores.len(), 4);
    }

    #[test]
    fn words_never_repeat_within_a_game_and_reset_next_game() {
        let (mut g, seats) = started();
        let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
        for _ in 1..=3 {
            assert_eq!(g.phase(), DgPhase::Choosing);
            // 候选里的 3 个词在本局中都不能出现过
            for w in &g.candidates {
                assert!(seen.insert(w.clone()), "同一局内出现了重复候选词: {w}");
            }
            let drawer = g.drawer.clone().unwrap();
            g.handle(&seats, &seats[0], &drawer, GameAction::PickWord { index: 0 }, T0).unwrap();
            let dl = g.deadline_ms;
            g.tick(&seats, dl); // → Reveal
            let dl = g.deadline_ms;
            g.tick(&seats, dl); // → 下一轮 / Finished
        }
        assert_eq!(g.phase(), DgPhase::Finished);
        assert_eq!(seen.len(), 9, "3 轮 × 3 个候选词，共 9 个互不相同的词");
        assert_eq!(g.used_words.iter().filter(|&&u| u).count(), 9, "只有亮过相的 9 个词被标记已用");

        // 再来一局：已用记录清空，可以重新抽到这些词（仍保证每轮 3 个互不相同）
        g.handle(&seats, &seats[0], &"p1".into(), GameAction::Start, T0).unwrap();
        assert_eq!(g.phase(), DgPhase::Choosing);
        assert_eq!(
            g.used_words.iter().filter(|&&u| u).count(),
            3,
            "新一局清空旧记录，只标记新一轮抽中的 3 个候选"
        );
        let mut round1 = std::collections::HashSet::new();
        for w in &g.candidates {
            assert!(round1.insert(w.clone()), "同一轮候选词应互不相同");
        }
        assert_eq!(round1.len(), 3);
    }

    #[test]
    fn exhausted_wordbank_falls_back_to_clearing_used_marks() {
        let (mut g, _seats) = started();
        // 人为把整个词库标成已用，模拟词库耗尽
        g.used_words = vec![true; WORDS.len()];
        let picks = g.pick_candidates(3);
        assert_eq!(picks.len(), 3);
        assert_eq!(picks.iter().collect::<std::collections::HashSet<_>>().len(), 3);
        assert_eq!(g.used_words.iter().filter(|&&u| u).count(), 3, "清空后只标记本轮抽中的 3 个");
    }

    #[test]
    fn finished_game_can_restart() {
        let (mut g, seats) = started();
        for _ in 1..=3 {
            g.handle(&seats, &seats[0], &g.drawer.clone().unwrap(), GameAction::PickWord { index: 0 }, T0).unwrap();
            let dl = g.deadline_ms;
            g.tick(&seats, dl); // → Reveal
            let dl = g.deadline_ms;
            g.tick(&seats, dl); // → 下一轮 / Finished
        }
        assert_eq!(g.phase(), DgPhase::Finished);
        g.handle(&seats, &seats[0], &"p1".into(), GameAction::Start, T0).unwrap();
        assert_eq!(g.phase(), DgPhase::Choosing);
        assert_eq!(g.round, 1);
        assert!(g.scores.values().all(|&s| s == 0));
    }

    #[test]
    fn undo_removes_whole_last_pen_stroke_group() {
        let (mut g, seats) = started();
        choose_word(&mut g, &seats, "p1");
        let mk = |pts: Vec<[f32; 2]>, sid: u32| Stroke { points: pts, color: "#111111".into(), width: 4.0, sid };
        assert!(g.draw(&"p1".into(), DrawEvent { clear: false, undo: false, stroke: Some(mk(vec![[0.1, 0.1], [0.2, 0.2]], 1)) }));
        assert!(g.draw(&"p1".into(), DrawEvent { clear: false, undo: false, stroke: Some(mk(vec![[0.2, 0.2], [0.3, 0.3], [0.4, 0.4]], 1)) }));
        assert!(g.draw(&"p1".into(), DrawEvent { clear: false, undo: false, stroke: Some(mk(vec![[0.5, 0.5]], 2)) }));
        assert_eq!(g.strokes.len(), 3);
        assert_eq!(g.stroke_points, 6);
        // 非画手不能撤销
        assert!(!g.draw(&"p2".into(), DrawEvent { clear: false, undo: true, stroke: None }));
        // 撤掉 sid=2 的一笔
        assert!(g.draw(&"p1".into(), DrawEvent { clear: false, undo: true, stroke: None }));
        assert_eq!(g.strokes.len(), 2);
        assert_eq!(g.stroke_points, 5);
        // 再撤：sid=1 的两个分片作为一笔一起消失
        assert!(g.draw(&"p1".into(), DrawEvent { clear: false, undo: true, stroke: None }));
        assert!(g.strokes.is_empty());
        assert_eq!(g.stroke_points, 0);
        // 空画布再撤返回 false
        assert!(!g.draw(&"p1".into(), DrawEvent { clear: false, undo: true, stroke: None }));
        let GameView::DrawGuess(v) = g.view_for(&seats, &seats[0], &"p1".into()) else { panic!() };
        assert!(v.strokes.is_empty());
    }

    #[test]
    fn alias_table_accepts_synonyms_in_exact_mode() {
        let (mut g, seats) = started();
        choose_word(&mut g, &seats, "p1");
        g.word = Some("土豆".to_string());
        // 别名 马铃薯 = 土豆
        g.guess(&"p2".into(), "马铃薯", T0 + 3000).unwrap();
        assert!(g.guessed.contains(&"p2".to_string()), "别名应判为猜中");
        assert_eq!(g.scores["p2"], 100);
    }

    #[test]
    fn loose_mode_accepts_contains_while_exact_rejects() {
        // 精确模式：猜「大西瓜」不算中（答案「西瓜」）
        let (mut g, seats) = started();
        choose_word(&mut g, &seats, "p1");
        g.word = Some("西瓜".to_string());
        g.guess(&"p2".into(), "大西瓜", T0 + 3000).unwrap();
        assert!(g.guessed.is_empty(), "精确模式下包含答案不算中");
        assert!(!g.guesses.last().unwrap().correct);
        // 宽松模式：答案包含在猜词里 → 算中
        let (mut g2, seats2) = started();
        choose_word(&mut g2, &seats2, "p1");
        g2.word = Some("西瓜".to_string());
        g2.loose_matching = true;
        g2.guess(&"p2".into(), "大西瓜", T0 + 3000).unwrap();
        assert!(g2.guessed.contains(&"p2".to_string()), "宽松模式包含答案算中");
        assert_eq!(g2.scores["p2"], 100);
        // 猜词是答案的一部分（长度 >=2）也算，例如答案是「生日蛋糕」猜「蛋糕」
        let (mut g3, seats3) = started();
        choose_word(&mut g3, &seats3, "p1");
        g3.word = Some("生日蛋糕".to_string());
        g3.loose_matching = true;
        g3.guess(&"p2".into(), "蛋糕", T0 + 3000).unwrap();
        assert!(g3.guessed.contains(&"p2".to_string()), "宽松模式猜词被答案包含也算中");
    }

    #[test]
    fn host_sets_guess_mode_only_when_not_playing() {
        let seats = three();
        let mut g = DrawGuess::new(7);
        // 等待阶段：非房主被拒，房主可改
        assert_eq!(
            g.handle(&seats, &seats[0], &"p2".into(), GameAction::SetGuessMode { loose: true }, T0).unwrap_err().code,
            "not_host"
        );
        let logs = g.handle(&seats, &seats[0], &"p1".into(), GameAction::SetGuessMode { loose: true }, T0).unwrap();
        assert!(logs[0].contains("猜词规则"), "日志: {logs:?}");
        let GameView::DrawGuess(v) = g.view_for(&seats, &seats[0], &"p2".into()) else { panic!() };
        assert!(v.loose_matching);
        // 开局后进入进行中，不能修改
        g.handle(&seats, &seats[0], &"p1".into(), GameAction::Start, T0).unwrap();
        assert_eq!(
            g.handle(&seats, &seats[0], &"p1".into(), GameAction::SetGuessMode { loose: false }, T0 + 100).unwrap_err().code,
            "wrong_phase"
        );
        // 设置在本局内持续生效
        assert!(g.loose_matching);
    }

    #[test]
    fn hint_reveals_first_char_by_time_and_resets_next_round() {
        let (mut g, seats) = started();
        choose_word(&mut g, &seats, "p1"); // 作画开始于 T0+1000，截止 T0+91000
        g.word = Some("生日蛋糕".to_string()); // 三字及以上才提示
        let word = g.word.clone().unwrap();
        let dl = g.deadline_ms;
        // 过半之前不提示
        assert!(g.tick(&seats, dl - HINT_AFTER_MS - 1).is_empty());
        let GameView::DrawGuess(v) = g.view_for(&seats, &seats[0], &"p2".into()) else { panic!() };
        assert_eq!(v.hint_first_char, None);
        assert_eq!(v.guesser_total, 2);
        // 到达一半时间：揭示首字
        let logs = g.tick(&seats, dl - HINT_AFTER_MS);
        assert!(logs.iter().any(|l| l.contains("第一个字")), "日志: {logs:?}");
        let GameView::DrawGuess(v) = g.view_for(&seats, &seats[0], &"p2".into()) else { panic!() };
        assert_eq!(v.hint_first_char.as_deref(), Some(word.chars().next().unwrap().to_string().as_str()));
        assert_eq!(v.word, None, "提示不泄露完整答案");
        // 画手视图里不重复给提示字段（它本来就有完整词）
        let GameView::DrawGuess(vd) = g.view_for(&seats, &seats[0], &"p1".into()) else { panic!() };
        assert_eq!(vd.word.as_deref(), Some(word.as_str()));
        assert_eq!(vd.hint_first_char, None);
        // 再次 tick 不重复刷提示
        assert!(g.tick(&seats, dl - HINT_AFTER_MS + 500).is_empty());
        // 进入下一轮后提示状态复位
        g.tick(&seats, dl); // → Reveal
        g.tick(&seats, g.deadline_ms); // → 下一轮 Choosing
        assert_eq!(g.phase(), DgPhase::Choosing);
        assert!(!g.hint_revealed);
        let drawer = g.drawer.clone().unwrap();
        g.handle(&seats, &seats[0], &drawer, GameAction::PickWord { index: 0 }, T0).unwrap();
        let GameView::DrawGuess(v) = g.view_for(&seats, &seats[0], &"p2".into()) else { panic!() };
        assert_eq!(v.hint_first_char, None);
    }

    #[test]
    fn hint_reveals_after_enough_wrong_guesses() {
        let (mut g, seats) = started();
        choose_word(&mut g, &seats, "p1");
        g.word = Some("生日蛋糕".to_string()); // 三字及以上才提示
        let word = g.word.clone().unwrap();
        for i in 0..HINT_AFTER_WRONG - 1 {
            let logs = g.guess(&"p2".into(), &format!("乱猜{i}"), T0 + 2000 + i as u64).unwrap();
            assert!(logs.is_empty(), "第 {} 次猜错还不该提示", i + 1);
        }
        assert!(!g.hint_revealed);
        let logs = g.guess(&"p2".into(), "再错一个", T0 + 9000).unwrap();
        assert!(logs.iter().any(|l| l.contains("第一个字")), "第 6 次猜错触发提示: {logs:?}");
        assert!(g.hint_revealed);
        let GameView::DrawGuess(v) = g.view_for(&seats, &seats[0], &"p3".into()) else { panic!() };
        assert_eq!(v.hint_first_char.as_deref(), Some(word.chars().next().unwrap().to_string().as_str()));
    }

    #[test]
    fn two_char_answer_never_gets_hint_by_time_or_wrong_guesses() {
        let (mut g, seats) = started();
        choose_word(&mut g, &seats, "p1");
        g.word = Some("西瓜".to_string());
        let dl = g.deadline_ms;
        // 视图标明本轮不启用提示
        let GameView::DrawGuess(v) = g.view_for(&seats, &seats[0], &"p2".into()) else { panic!() };
        assert!(!v.hint_enabled, "两字词 hint_enabled 应为 false");
        // 时间过半：不提示、不写日志
        assert!(g.tick(&seats, dl - HINT_AFTER_MS).is_empty());
        assert!(!g.hint_revealed);
        let GameView::DrawGuess(v) = g.view_for(&seats, &seats[0], &"p2".into()) else { panic!() };
        assert_eq!(v.hint_first_char, None);
        assert_eq!(v.word, None, "仍不泄露答案");
        // 猜错够多：也不提示
        for i in 0..HINT_AFTER_WRONG + 2 {
            let logs = g.guess(&"p2".into(), &format!("乱猜{i}"), T0 + 3000 + i as u64).unwrap();
            assert!(logs.is_empty(), "两字词第 {} 次猜错不应提示: {logs:?}", i + 1);
        }
        assert!(!g.hint_revealed);
        let GameView::DrawGuess(v) = g.view_for(&seats, &seats[0], &"p3".into()) else { panic!() };
        assert_eq!(v.hint_first_char, None);
        // 三字词启用提示
        g.word = Some("冰淇淋".to_string());
        let GameView::DrawGuess(v) = g.view_for(&seats, &seats[0], &"p3".into()) else { panic!() };
        assert!(v.hint_enabled, "三字词 hint_enabled 应为 true");
        let logs = g.guess(&"p2".into(), "再错一个", T0 + 50_000).unwrap();
        assert!(logs.iter().any(|l| l.contains("第一个字是「冰」")), "三字词猜错触发提示: {logs:?}");
    }

    #[test]
    fn reveal_shows_round_score_details() {
        let (mut g, seats) = started();
        choose_word(&mut g, &seats, "p1");
        let word = g.word.clone().unwrap();
        // 作画阶段：明细为空
        let GameView::DrawGuess(v) = g.view_for(&seats, &seats[0], &"p1".into()) else { panic!() };
        assert!(v.round_scores.is_empty());
        // p2 先猜错一次再猜中（100），p3 猜中（80）→ 全员猜中进入 Reveal
        g.guess(&"p2".into(), "乱猜", T0 + 2000).unwrap();
        g.guess(&"p2".into(), &word, T0 + 3000).unwrap();
        g.guess(&"p3".into(), &word, T0 + 4000).unwrap();
        assert_eq!(g.phase(), DgPhase::Reveal);
        let GameView::DrawGuess(v) = g.view_for(&seats, &seats[0], &"p2".into()) else { panic!() };
        assert_eq!(v.round_scores.len(), 3);
        let row = |pid: &str| v.round_scores.iter().find(|r| r.player == pid).unwrap();
        let d = row("p1");
        assert!(d.is_drawer && d.guess_order.is_none() && d.gained == 60, "画手两次被猜中 +60");
        let p2 = row("p2");
        assert!(!p2.is_drawer && p2.guess_order == Some(1) && p2.gained == 100, "首个猜中 +100");
        let p3 = row("p3");
        assert!(!p3.is_drawer && p3.guess_order == Some(2) && p3.gained == 80, "第二个猜中 +80");
        assert_eq!(v.guesser_total, 2);
    }

    #[test]
    fn loose_mode_requires_two_char_guess() {
        // 宽松模式：单字猜词不参与「包含」匹配（防止猜「子」命中「桌子」）
        let (mut g, seats) = started();
        choose_word(&mut g, &seats, "p1");
        g.word = Some("桌子".to_string());
        g.loose_matching = true;
        g.guess(&"p2".into(), "子", T0 + 2000).unwrap();
        assert!(g.guessed.is_empty(), "单字「子」不应命中「桌子」");
        assert!(!g.guesses.last().unwrap().correct);
        g.guess(&"p2".into(), "桌", T0 + 2500).unwrap();
        assert!(g.guessed.is_empty(), "单字「桌」也不应命中");
        // 两字答案猜两字子串可以命中
        g.word = Some("生日蛋糕".to_string());
        g.guess(&"p2".into(), "蛋糕", T0 + 3000).unwrap();
        assert!(g.guessed.contains(&"p2".to_string()), "两字猜词命中四字答案的子串");
        // 多字包含答案仍正常
        let (mut g2, seats2) = started();
        choose_word(&mut g2, &seats2, "p1");
        g2.word = Some("西瓜".to_string());
        g2.loose_matching = true;
        g2.guess(&"p2".into(), "大西瓜", T0 + 2000).unwrap();
        assert!(g2.guessed.contains(&"p2".to_string()));
    }

    #[test]
    fn rounds_setting_is_host_only_and_controls_total_rounds() {
        let seats = three();
        let mut g = DrawGuess::new(11);
        // Lobby 默认 3 轮
        let GameView::DrawGuess(v) = g.view_for(&seats, &seats[0], &"p2".into()) else { panic!() };
        assert_eq!((v.rounds_setting, v.max_rounds), (3, 3));
        // 非房主不能改
        assert_eq!(
            g.handle(&seats, &seats[0], &"p2".into(), GameAction::SetRounds { rounds: 2 }, T0).unwrap_err().code,
            "not_host"
        );
        // 房主设「每人画一次」：Lobby 视图按当前 3 人预览为 3 轮
        let logs = g.handle(&seats, &seats[0], &"p1".into(), GameAction::SetRounds { rounds: 0 }, T0).unwrap();
        assert!(logs[0].contains("每人画一次"), "日志: {logs:?}");
        let GameView::DrawGuess(v) = g.view_for(&seats, &seats[0], &"p2".into()) else { panic!() };
        assert_eq!((v.rounds_setting, v.max_rounds), (0, 3));
        // 超上限钳制到 5
        g.handle(&seats, &seats[0], &"p1".into(), GameAction::SetRounds { rounds: 9 }, T0).unwrap();
        assert_eq!(g.rounds_setting, 5);
        // 固定 2 轮
        g.handle(&seats, &seats[0], &"p1".into(), GameAction::SetRounds { rounds: 2 }, T0).unwrap();
        let GameView::DrawGuess(v) = g.view_for(&seats, &seats[0], &"p2".into()) else { panic!() };
        assert_eq!((v.rounds_setting, v.max_rounds), (2, 2));
        // 开局：锁定 2 轮
        g.handle(&seats, &seats[0], &"p1".into(), GameAction::Start, T0).unwrap();
        assert_eq!(g.phase(), DgPhase::Choosing);
        assert_eq!((g.round, g.max_rounds), (1, 2));
        // 对局中不能改
        assert_eq!(
            g.handle(&seats, &seats[0], &"p1".into(), GameAction::SetRounds { rounds: 5 }, T0 + 100).unwrap_err().code,
            "wrong_phase"
        );
        let mut g_tmp = g.clone();
        for round in 1..=2u32 {
            let drawer = g_tmp.drawer.clone().unwrap();
            g_tmp.handle(&seats, &seats[0], &drawer, GameAction::PickWord { index: 0 }, T0).unwrap();
            let word = g_tmp.word.clone().unwrap();
            for p in &seats {
                if Some(p) != g_tmp.drawer.as_ref() {
                    g_tmp.guess(p, &word, T0 + 1000).unwrap();
                }
            }
            assert_eq!(g_tmp.phase(), DgPhase::Reveal, "全员猜中进入公布");
            g_tmp.tick(&seats, g_tmp.deadline_ms);
            if round < 2 {
                assert_eq!((g_tmp.phase(), g_tmp.round), (DgPhase::Choosing, round + 1));
            }
        }
        assert_eq!(g_tmp.phase(), DgPhase::Finished, "2 轮后结束");

        // 每人画一次：4 人房 → 4 轮
        let seats4 = vec!["p1".to_string(), "p2".to_string(), "p3".to_string(), "p4".to_string()];
        let mut g4 = DrawGuess::new(13);
        g4.handle(&seats4, &seats4[0], &"p1".into(), GameAction::SetRounds { rounds: 0 }, T0).unwrap();
        let GameView::DrawGuess(v) = g4.view_for(&seats4, &seats4[0], &"p2".into()) else { panic!() };
        assert_eq!((v.rounds_setting, v.max_rounds), (0, 4));
        g4.handle(&seats4, &seats4[0], &"p1".into(), GameAction::Start, T0).unwrap();
        assert_eq!((g4.round, g4.max_rounds), (1, 4), "每人画一次 = 开局人数 4 轮");
    }

    #[test]
    fn strokes_rev_tracks_changes_and_light_view_omits_strokes() {
        let (mut g, seats) = started();
        choose_word(&mut g, &seats, "p1");
        let rev0 = g.strokes_rev();
        assert!(rev0 > 0, "开局/进入作画会推进版本号");
        let full = g.view_for(&seats, &seats[0], &"p2".into());
        let light = g.view_for_light(&seats, &seats[0], &"p2".into());
        let (GameView::DrawGuess(full), GameView::DrawGuess(light)) = (full, light) else { panic!() };
        assert!(full.strokes_complete && full.strokes_rev == rev0);
        assert!(!light.strokes_complete && light.strokes.is_empty() && light.strokes_rev == rev0);
        assert_eq!(light.word, full.word);
        // 落笔 → 版本 +1，完整视图有笔画、轻量视图仍为空
        let ev = DrawEvent {
            clear: false,
            undo: false,
            stroke: Some(Stroke { points: vec![[0.1, 0.1], [0.2, 0.2]], color: "#111111".into(), width: 4.0, sid: 1 }),
        };
        assert!(g.draw(&"p1".into(), ev.clone()));
        let rev1 = g.strokes_rev();
        assert!(rev1 > rev0);
        let (GameView::DrawGuess(f), GameView::DrawGuess(l)) =
            (g.view_for(&seats, &seats[0], &"p2".into()), g.view_for_light(&seats, &seats[0], &"p2".into()))
        else { panic!() };
        assert_eq!(f.strokes.len(), 1);
        assert!(l.strokes.is_empty() && !l.strokes_complete);
        // 撤销 → 版本 +1
        assert!(g.draw(&"p1".into(), DrawEvent { clear: false, undo: true, stroke: None }));
        let rev2 = g.strokes_rev();
        assert!(rev2 > rev1);
        // 清空 → 版本 +1
        assert!(g.draw(&"p1".into(), DrawEvent { clear: true, undo: false, stroke: None }));
        assert!(g.strokes_rev() > rev2);
        // 被拒的笔画不推进版本
        let rev3 = g.strokes_rev();
        assert!(!g.draw(&"p2".into(), ev));
        assert_eq!(g.strokes_rev(), rev3, "非画手的 draw 被拒且不改版本");
    }

    #[test]
    fn outcome_awards_by_ranking_and_is_taken_once() {
        let (mut g, seats) = started();
        for round in 1..=3u32 {
            assert_eq!(g.phase(), DgPhase::Choosing, "round {round}");
            let drawer = g.drawer.clone().unwrap();
            g.handle(&seats, &seats[0], &drawer, GameAction::PickWord { index: 0 }, T0).unwrap();
            let word = g.word.clone().unwrap();
            // 每轮只有 p2 猜中（若 p2 是画手则本轮无人猜中）
            if drawer != "p2" {
                g.guess(&"p2".into(), &word, T0 + 1_000).unwrap();
            }
            if g.phase() != DgPhase::Reveal {
                let dl = g.deadline_ms;
                g.tick(&seats, dl + 1);
            }
            assert_eq!(g.phase(), DgPhase::Reveal, "round {round}");
            if round == 1 {
                assert!(g.take_outcome().is_none(), "公布阶段还没结算");
            }
            let dl = g.deadline_ms;
            g.tick(&seats, dl + 10);
            if round < 3 {
                assert_eq!(g.phase(), DgPhase::Choosing);
            }
        }
        assert_eq!(g.phase(), DgPhase::Finished);
        // 总分：p2 = 100 + 100 = 200（第 1 → +30）；p1 = 30、p3 = 30 并列第 2（→ +20）
        let out = g.take_outcome().expect("Finished 应有结算");
        assert_eq!(out.winner.as_deref(), Some("p2"));
        let pts: std::collections::HashMap<String, i64> =
            out.awards.iter().map(|a| (a.player.clone(), a.points)).collect();
        assert_eq!(pts.get("p2"), Some(&30));
        assert_eq!(pts.get("p1"), Some(&20));
        assert_eq!(pts.get("p3"), Some(&20));
        assert_eq!(out.awards.len(), 3);
        assert!(out.detail.as_deref().unwrap_or("").contains("200"), "detail: {:?}", out.detail);
        assert!(g.take_outcome().is_none(), "只结算一次");
    }

    #[test]
    fn word_level_filters_candidates_and_is_host_only() {
        let seats = three();
        let mut g = DrawGuess::new(77);
        // 非房主不能设置
        assert_eq!(
            g.handle(&seats, &seats[0], &"p2".into(), GameAction::SetWordLevel { level: WordLevel::Simple }, T0).unwrap_err().code,
            "not_host"
        );
        // 房主在 Lobby 设置简单档 → 日志 + 视图
        let logs = g.handle(&seats, &seats[0], &seats[0], GameAction::SetWordLevel { level: WordLevel::Simple }, T0).unwrap();
        assert!(logs[0].contains("简单（两字词）"), "logs: {logs:?}");
        let GameView::DrawGuess(v) = g.view_for(&seats, &seats[0], &seats[0]) else { panic!() };
        assert_eq!(v.word_level, WordLevel::Simple);
        g.handle(&seats, &seats[0], &seats[0], GameAction::Start, T0).unwrap();
        assert_eq!(g.phase(), DgPhase::Choosing);
        assert!(!g.candidates.is_empty());
        assert!(g.candidates.iter().all(|w| w.chars().count() == 2), "简单档只出两字词：{:?}", g.candidates);
        // 选词进入作画后不能再改
        g.handle(&seats, &seats[0], &"p1".into(), GameAction::PickWord { index: 0 }, T0 + 100).unwrap();
        assert_eq!(
            g.handle(&seats, &seats[0], &seats[0], GameAction::SetWordLevel { level: WordLevel::Hard }, T0 + 200).unwrap_err().code,
            "wrong_phase"
        );

        // 进阶档：三字及以上
        let mut g2 = DrawGuess::new(78);
        g2.handle(&seats, &seats[0], &seats[0], GameAction::SetWordLevel { level: WordLevel::Hard }, T0).unwrap();
        g2.handle(&seats, &seats[0], &seats[0], GameAction::Start, T0).unwrap();
        assert!(g2.candidates.iter().all(|w| w.chars().count() >= 3), "进阶档只出三字及以上：{:?}", g2.candidates);

        // 标准档：两字到四字都可能有
        let mut g3 = DrawGuess::new(79);
        g3.handle(&seats, &seats[0], &seats[0], GameAction::Start, T0).unwrap();
        assert!(g3.candidates.iter().all(|w| (2..=4).contains(&w.chars().count())));

        // 整局中途换轮也保持档位（下一轮仍是两字词）
        let mut g4 = DrawGuess::new(80);
        g4.handle(&seats, &seats[0], &seats[0], GameAction::SetWordLevel { level: WordLevel::Simple }, T0).unwrap();
        g4.handle(&seats, &seats[0], &seats[0], GameAction::Start, T0).unwrap();
        g4.handle(&seats, &seats[0], &"p1".into(), GameAction::PickWord { index: 0 }, T0 + 1_000).unwrap();
        let dl = g4.deadline_ms;
        g4.tick(&seats, dl + 1); // → Reveal
        let dl = g4.deadline_ms;
        g4.tick(&seats, dl + 1); // → 第 2 轮 Choosing
        assert_eq!(g4.phase(), DgPhase::Choosing);
        assert!(g4.candidates.iter().all(|w| w.chars().count() == 2), "第 2 轮候选仍是两字词：{:?}", g4.candidates);
    }

    #[test]
    fn slash_chat_is_not_a_guess_and_never_triggers_hint() {
        let (mut g, seats) = started();
        choose_word(&mut g, &seats, "p1");
        // 固定为四字答案，便于验证「猜错 6 次触发提示」不会被聊天触发
        g.word = Some("生日蛋糕".to_string());
        g.hint_revealed = false;
        // 猜者与画手都能用 "/" 发纯聊天
        let logs = g.guess(&"p2".into(), " /大家好呀 ", T0 + 1_000).unwrap();
        assert_eq!(logs, vec!["@p2：大家好呀".to_string()]);
        let logs_drawer = g.guess(&"p1".into(), "/我会画好的", T0 + 1_100).unwrap();
        assert_eq!(logs_drawer, vec!["@p1：我会画好的".to_string()]);
        for i in 0..7 {
            g.guess(&"p3".into(), &format!("/闲聊 {i}"), T0 + 1_200 + i * 50).unwrap();
        }
        assert!(g.guesses.is_empty(), "聊天不进入猜词记录：{:?}", g.guesses);
        assert!(!g.hint_revealed, "聊天不算猜错，不会触发首字提示");
        assert!(g.guessed.is_empty());
        assert!(g.scores.values().all(|v| *v == 0), "聊天不加分");
        // 空聊天不产生日志也不报错
        assert!(g.guess(&"p2".into(), "/   ", T0 + 2_000).unwrap().is_empty());
        // 对照：普通错误猜测仍会进入记录并计数
        g.guess(&"p2".into(), "肯定不是", T0 + 2_100).unwrap();
        assert_eq!(g.guesses.len(), 1);
        assert!(!g.guesses[0].correct);
        assert_eq!(g.phase(), DgPhase::Drawing);
    }
}
