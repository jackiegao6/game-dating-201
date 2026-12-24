//! 谁是卧底：4–8 人，平民拿到同一个词，卧底拿到相近的另一个词。
//!
//! 流程：Lobby → Describe（存活玩家按顺序轮流用一句话描述自己的词，每人 25 秒）
//!       → Voting（每人 1 票，不能投自己、可改票；全部投完或 25 秒到即计票）
//!       → 淘汰最高票者（平票则本轮无人淘汰）→ 下一轮描述 … → Finished。
//! 身份分配：4–5 人 1 名卧底，6–8 人 2 名卧底。
//! 胜负：卧底全部出局 → 平民阵营胜；卧底人数 ≥ 平民人数 → 卧底阵营胜。
//! 积分：胜方每人 +30，负方每人 +10（与其他游戏共用同一份用户积分）。
//!
//! 本局中途加入的人为观战（拿不到词、不能发言/投票），下一局开始才参战。

use std::collections::HashMap;
use std::sync::LazyLock;

use crate::rng::Rng64;
use crate::{Game, GameError, MatchOutcome, PlayerAward, POINTS_LOSE, POINTS_WIN};
use protocol::*;

/// 词对文件：每行 `平民词|卧底词`，两个词都必须在 2–4 个汉字，且全文件不重复。
const PAIRS_RAW: &str = include_str!("words_data/undercover_pairs.txt");
/// 一局极端长时间平票时限制复盘快照大小（正常游戏均完整保留）。
const MAX_REPLAY_ROUNDS: usize = 64;

static PAIRS: LazyLock<Vec<(&'static str, &'static str)>> = LazyLock::new(|| {
    PAIRS_RAW
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .filter_map(|l| {
            let (a, b) = l.split_once('|')?;
            let a = a.trim();
            let b = b.trim();
            if a.is_empty() || b.is_empty() || a == b {
                None
            } else {
                Some((a, b))
            }
        })
        .collect()
});

/// 本局卧底人数：4–5 人 1 名，6–8 人 2 名（按开局人数计算）。
pub fn planned_undercover_count(players: usize) -> u8 {
    if players >= 6 {
        2
    } else {
        1
    }
}

/// 供测试检查词对数据。
pub fn word_pairs() -> &'static [(&'static str, &'static str)] {
    &PAIRS
}

#[derive(Debug, Clone)]
pub struct Undercover {
    phase: UndercoverPhase,
    round: u32,
    /// 本局参赛者（按开局时的房间座位顺序）。
    participants: Vec<PlayerId>,
    /// 仍在场的参赛者（按参赛顺序）。
    alive: Vec<PlayerId>,
    /// 本局卧底（按参赛顺序；中途离开也保留，用于结算/揭晓）。
    undercovers: Vec<PlayerId>,
    civilian_word: String,
    undercover_word: String,
    /// 每名参赛者拿到的词。
    words: HashMap<PlayerId, String>,
    /// 本轮已经描述过（或超时跳过）的人。
    described: Vec<PlayerId>,
    /// 本轮各人的描述（按提交顺序；投票阶段给玩家回顾）。
    descriptions: Vec<UnderDescription>,
    /// 投票阶段的已投票（同一投票人只保留一条）。
    votes: Vec<UnderVote>,
    deadline_ms: u64,
    last_vote: Option<UnderVoteResult>,
    /// 投票方式：false = 公开实时票型；true = 盲投（全部投完再亮票）。
    blind_vote: bool,
    runoff_enabled: bool,
    runoff_active: bool,
    runoff_candidates: Vec<PlayerId>,
    original_participants: Vec<PlayerId>,
    skipped: Vec<PlayerId>,
    attempts: Vec<UnderVoteResult>,
    round_resolved: bool,
    replay_rounds: Vec<UnderRoundReplay>,
    omitted_rounds: u32,
    finished_replay: Option<UnderReplay>,
    winner: Option<UndercoverTeam>,
    result_text: Option<String>,
    /// 词对使用记录：尽量不要连续两局抽到同一组词（全部用完后清空重来）。
    used_pairs: Vec<bool>,
    pending_outcome: Option<MatchOutcome>,
    rng: Rng64,
}

impl Undercover {
    pub fn new(seed: u64) -> Self {
        Self {
            phase: UndercoverPhase::Lobby,
            round: 0,
            participants: Vec::new(),
            alive: Vec::new(),
            undercovers: Vec::new(),
            civilian_word: String::new(),
            undercover_word: String::new(),
            words: HashMap::new(),
            described: Vec::new(),
            descriptions: Vec::new(),
            votes: Vec::new(),
            deadline_ms: 0,
            last_vote: None,
            blind_vote: false,
            runoff_enabled: false,
            runoff_active: false,
            runoff_candidates: Vec::new(),
            original_participants: Vec::new(),
            skipped: Vec::new(),
            attempts: Vec::new(),
            round_resolved: false,
            replay_rounds: Vec::new(),
            omitted_rounds: 0,
            finished_replay: None,
            winner: None,
            result_text: None,
            used_pairs: Vec::new(),
            pending_outcome: None,
            rng: Rng64::new(seed),
        }
    }

    pub fn phase(&self) -> UndercoverPhase {
        self.phase
    }

    fn in_game(&self) -> bool {
        self.phase != UndercoverPhase::Lobby
    }

    /// 描述阶段当前该发言的人：存活者中按参赛顺序第一个还没描述的人。
    fn current_speaker(&self) -> Option<PlayerId> {
        if self.phase != UndercoverPhase::Describe {
            return None;
        }
        self.alive.iter().find(|p| !self.described.contains(*p)).cloned()
    }

    fn all_described(&self) -> bool {
        self.alive.iter().all(|p| self.described.contains(p))
    }

    /// 抽一组本局没用过的词对；随机决定哪边是平民词、哪边是卧底词。
    fn pick_pair(&mut self) -> (&'static str, &'static str) {
        let n = PAIRS.len();
        if self.used_pairs.len() != n {
            self.used_pairs = vec![false; n];
        }
        let mut avail: Vec<usize> = (0..n).filter(|i| !self.used_pairs[*i]).collect();
        if avail.is_empty() {
            self.used_pairs.iter_mut().for_each(|v| *v = false);
            avail = (0..n).collect();
        }
        let idx = self.rng.pick_n(&avail, 1)[0];
        self.used_pairs[idx] = true;
        let (a, b) = PAIRS[idx];
        if self.rng.below(2) == 0 {
            (a, b)
        } else {
            (b, a)
        }
    }

    fn start_game(&mut self, seats: &[PlayerId], now_ms: u64) -> Vec<String> {
        self.participants = seats.iter().take(UNDERCOVER_MAX_PLAYERS).cloned().collect();
        self.alive = self.participants.clone();
        self.original_participants = self.participants.clone();
        self.runoff_active = false;
        self.runoff_candidates.clear();
        self.skipped.clear();
        self.attempts.clear();
        self.round_resolved = false;
        self.replay_rounds.clear();
        self.omitted_rounds = 0;
        self.finished_replay = None;
        let n = self.participants.len();
        let uc_count = planned_undercover_count(n) as usize;
        let idxs: Vec<usize> = (0..n).collect();
        let picked = self.rng.pick_n(&idxs, uc_count);
        self.undercovers = picked.iter().map(|&i| self.participants[i].clone()).collect();
        let (civ, uc) = self.pick_pair();
        self.civilian_word = civ.to_string();
        self.undercover_word = uc.to_string();
        self.words.clear();
        for (i, p) in self.participants.iter().enumerate() {
            let w = if picked.contains(&i) { uc } else { civ };
            self.words.insert(p.clone(), w.to_string());
        }
        self.phase = UndercoverPhase::Reveal;
        self.round = 1;
        self.described.clear();
        self.descriptions.clear();
        self.votes.clear();
        self.last_vote = None;
        self.winner = None;
        self.result_text = None;
        self.deadline_ms = now_ms + UNDERCOVER_REVEAL_MS;
        let first = self.participants[0].clone();
        vec![
            format!(
                "游戏开始：{n} 人参与，其中 {uc_count} 名卧底；平民拿到同一个词，卧底拿到一个相近的词。"
            ),
            format!(
                "看词阶段（{} 秒）：先记住自己的词，随后从 @{} 开始轮流描述",
                UNDERCOVER_REVEAL_MS / 1000,
                first
            ),
        ]
    }

    /// 进入描述阶段并从存活者中第一个尚未描述的人开始（清空本轮描述与已描述记录由调用方负责）。
    fn begin_describe(&mut self, now_ms: u64, logs: &mut Vec<String>) {
        self.phase = UndercoverPhase::Describe;
        self.deadline_ms = now_ms + UNDERCOVER_DESCRIBE_MS;
        if let Some(first) = self.current_speaker() {
            logs.push(format!(
                "第 {} 轮描述开始（{} 人存活），@{} 先描述（每人 {} 秒）",
                self.round,
                self.alive.len(),
                first,
                UNDERCOVER_DESCRIBE_MS / 1000
            ));
        }
    }

    fn enter_voting(&mut self, now_ms: u64) -> Vec<String> {
        self.phase = UndercoverPhase::Voting;
        self.deadline_ms = now_ms + UNDERCOVER_VOTE_MS;
        self.votes.clear();
        vec![format!(
            "第 {} 轮描述结束，进入投票阶段（{} 秒）：每人 1 票，不能投自己，可以改票",
            self.round,
            UNDERCOVER_VOTE_MS / 1000
        )]
    }

    fn record_vote(&mut self, result: UnderVoteResult) {
        self.last_vote = Some(result.clone());
        self.attempts.push(result);
    }

    fn archive_round(&mut self) {
        if self.round == 0 || self.replay_rounds.last().is_some_and(|r| r.round == self.round) { return; }
        if self.replay_rounds.len() >= MAX_REPLAY_ROUNDS {
            self.replay_rounds.remove(0);
            self.omitted_rounds = self.omitted_rounds.saturating_add(1);
        }
        self.replay_rounds.push(UnderRoundReplay {
            round: self.round,
            descriptions: self.descriptions.clone(),
            skipped: self.skipped.clone(),
            attempts: self.attempts.clone(),
            completed: self.round_resolved,
        });
    }

    fn finish_replay(&mut self) {
        self.archive_round();
        self.finished_replay = Some(UnderReplay {
            civilian_word: self.civilian_word.clone(),
            undercover_word: self.undercover_word.clone(),
            roles: self.original_participants.iter().map(|p| UnderReplayRole {
                player: p.clone(),
                role: if self.undercovers.contains(p) { UndercoverRole::Undercover } else { UndercoverRole::Civilian },
                alive: self.alive.contains(p),
                left: !self.participants.contains(p),
            }).collect(),
            rounds: std::mem::take(&mut self.replay_rounds),
            omitted_rounds: self.omitted_rounds,
        });
        self.runoff_active = false;
        self.runoff_candidates.clear();
    }

    fn begin_next_round(&mut self, now_ms: u64, logs: &mut Vec<String>) {
        self.archive_round();
        self.round += 1;
        self.skipped.clear();
        self.attempts.clear();
        self.round_resolved = false;
        self.runoff_active = false;
        self.runoff_candidates.clear();
        self.described.clear();
        self.descriptions.clear();
        self.votes.clear();
        self.begin_describe(now_ms, logs);
    }

    fn submit_description(
        &mut self,
        actor: &PlayerId,
        text: &str,
        now_ms: u64,
    ) -> Result<Vec<String>, GameError> {
        let clean: String = text
            .trim()
            .chars()
            .filter(|c| !c.is_control())
            .take(MAX_CHAT_LEN)
            .collect::<String>()
            .trim()
            .to_string();
        if clean.is_empty() {
            return Err(GameError::new("empty_message", "描述内容不能为空"));
        }
        self.described.push(actor.clone());
        self.descriptions.push(UnderDescription {
            player: actor.clone(),
            text: clean.clone(),
        });
        let mut logs = vec![format!("@{actor} 描述：{clean}")];
        if self.all_described() {
            logs.extend(self.enter_voting(now_ms));
        } else {
            self.deadline_ms = now_ms + UNDERCOVER_DESCRIBE_MS;
        }
        Ok(logs)
    }

    /// 计票：最高票唯一则淘汰该玩家（公开身份）；平票或无人投票则本轮无人淘汰。
    /// 计票后检查胜负；没结束就进入下一轮描述。
    fn tally_votes(&mut self, now_ms: u64, logs: &mut Vec<String>) {
        let alive = self.alive.clone();
        // 只统计投给仍在场者的票（离开/出局者的票已清掉，这里再兜底一次）
        let mut final_votes: Vec<UnderVote> = Vec::new();
        for p in &alive {
            if let Some(v) = self
                .votes
                .iter()
                .rev()
                .find(|v| &v.voter == p && alive.contains(&v.target) && &v.target != p)
            {
                final_votes.push(v.clone());
            }
        }
        let counts: Vec<(PlayerId, usize)> = alive
            .iter()
            .map(|t| (t.clone(), final_votes.iter().filter(|v| &v.target == t).count()))
            .collect();
        let max = counts.iter().map(|(_, c)| *c).max().unwrap_or(0);
        let top: Vec<PlayerId> = counts
            .iter()
            .filter(|(_, c)| *c == max && max > 0)
            .map(|(p, _)| p.clone())
            .collect();
        let round = self.round;
        self.votes.clear();
        if top.len() == 1 {
            let target = top[0].clone();
            let role = if self.undercovers.contains(&target) {
                UndercoverRole::Undercover
            } else {
                UndercoverRole::Civilian
            };
            self.alive.retain(|p| p != &target);
            self.round_resolved = true;
            self.record_vote(UnderVoteResult {
                round,
                runoff: self.runoff_active,
                eliminated: Some(target.clone()),
                role: Some(role),
                tie: false,
                votes: final_votes,
            });
            logs.push(format!("投票结果：@{} 被淘汰，身份是{}", target, role.label()));
            if self.evaluate(now_ms, logs) {
                return;
            }
            self.begin_next_round(now_ms, logs);
        } else {
            let why = if max == 0 {
                "无人投票".to_string()
            } else {
                format!(
                    "{} 票平票（{}）",
                    max,
                    top.iter().map(|p| format!("@{p}")).collect::<Vec<_>>().join("、")
                )
            };
            self.record_vote(UnderVoteResult {
                round,
                runoff: self.runoff_active,
                eliminated: None,
                role: None,
                tie: true,
                votes: final_votes,
            });
            if self.runoff_enabled && !self.runoff_active && top.len() >= 2 {
                self.runoff_active = true;
                self.runoff_candidates = top;
                self.deadline_ms = now_ms + UNDERCOVER_RUNOFF_MS;
                logs.push(format!("投票结果：{why}，进入 15 秒平票加赛（只投平票候选人）"));
                return;
            }
            self.round_resolved = true;
            logs.push(format!("投票结果：{why}，本轮无人淘汰"));
            if self.evaluate(now_ms, logs) {
                return;
            }
            self.begin_next_round(now_ms, logs);
        }
    }

    /// 检查胜负；分出胜负则结算并返回 true。
    fn evaluate(&mut self, _now_ms: u64, logs: &mut Vec<String>) -> bool {
        if self.phase == UndercoverPhase::Finished {
            return true;
        }
        if self.alive.is_empty() {
            self.finish_replay();
            self.phase = UndercoverPhase::Finished;
            self.deadline_ms = 0;
            self.winner = None;
            self.result_text = Some("所有玩家都已离场，本局结束".to_string());
            self.votes.clear();
            self.described.clear();
            logs.push("本局结束：所有玩家都已离场".to_string());
            return true;
        }
        let uc_alive = self.alive.iter().filter(|p| self.undercovers.contains(p)).count();
        let civ_alive = self.alive.len() - uc_alive;
        if uc_alive == 0 {
            self.finish(
                UndercoverTeam::Civilians,
                "卧底全部出局，平民阵营获胜",
                logs,
            );
            true
        } else if uc_alive >= civ_alive {
            self.finish(
                UndercoverTeam::Undercover,
                "卧底人数不少于平民，卧底阵营获胜",
                logs,
            );
            true
        } else {
            false
        }
    }

    fn finish(&mut self, team: UndercoverTeam, reason: &str, logs: &mut Vec<String>) {
        self.finish_replay();
        self.phase = UndercoverPhase::Finished;
        self.deadline_ms = 0;
        self.winner = Some(team);
        self.result_text = Some(reason.to_string());
        self.votes.clear();
        self.described.clear();
        let uc_names: Vec<String> = self
            .undercovers
            .iter()
            .map(|p| format!("@{p}"))
            .collect();
        logs.push(format!(
            "游戏结束：{reason}（卧底：{}）",
            uc_names.join("、")
        ));
        let awards: Vec<PlayerAward> = self
            .participants
            .iter()
            .map(|p| {
                let is_uc = self.undercovers.contains(p);
                let won = matches!(
                    (team, is_uc),
                    (UndercoverTeam::Civilians, false) | (UndercoverTeam::Undercover, true)
                );
                PlayerAward {
                    player: p.clone(),
                    points: if won { POINTS_WIN } else { POINTS_LOSE },
                }
            })
            .collect();
        self.pending_outcome = Some(MatchOutcome {
            winner: None,
            winner_label: Some(team.label().to_string()),
            awards,
            detail: Some(reason.to_string()),
        });
    }

    fn cast_vote(
        &mut self,
        actor: &PlayerId,
        target: &PlayerId,
        now_ms: u64,
    ) -> Result<Vec<String>, GameError> {
        if self.phase != UndercoverPhase::Voting {
            return Err(GameError::new("wrong_phase", "现在不是投票阶段"));
        }
        if !self.alive.contains(actor) {
            return Err(GameError::new("not_alive", "你已出局或未参战，不能投票"));
        }
        if !self.alive.contains(target) {
            return Err(GameError::new("bad_target", "只能投给仍在场的玩家"));
        }
        if actor == target {
            return Err(GameError::new("self_vote", "不能投给自己"));
        }
        if self.runoff_active && !self.runoff_candidates.contains(target) {
            return Err(GameError::new("runoff_target", "加赛只能投给平票候选人"));
        }
        // 投票过程不逐条写日志（票型 / 进度由视图展示）；只有改票本身保留一条，避免公开模式下误以为没改
        let changed = self.votes.iter().any(|v| &v.voter == actor);
        if let Some(v) = self.votes.iter_mut().find(|v| &v.voter == actor) {
            v.target = target.clone();
        } else {
            self.votes.push(UnderVote {
                voter: actor.clone(),
                target: target.clone(),
            });
        }
        let mut logs = Vec::new();
        // 盲投的共享日志也必须隐藏改票信息，直到统一计票。
        if changed && !self.blind_vote {
            logs.push(format!("@{actor} 改投了 @{target}"));
        }
        if self
            .alive
            .iter()
            .all(|p| self.votes.iter().any(|v| &v.voter == p))
        {
            self.tally_votes(now_ms, &mut logs);
        }
        Ok(logs)
    }

    fn build_view(
        &self,
        seats: &[PlayerId],
        host: &PlayerId,
        actor: &PlayerId,
    ) -> UndercoverView {
        let in_game = self.in_game();
        let is_participant = in_game && self.participants.iter().any(|p| p == actor);
        let you_alive = in_game && self.alive.iter().any(|p| p == actor);
        let your_word = if in_game && is_participant {
            self.words.get(actor).cloned()
        } else {
            None
        };
        // 身份只在自己的出局后或整局结束后公开；进行中存活时连自己也不知道
        let your_role = if in_game
            && is_participant
            && (self.phase == UndercoverPhase::Finished || !you_alive)
        {
            Some(if self.undercovers.iter().any(|p| p == actor) {
                UndercoverRole::Undercover
            } else {
                UndercoverRole::Civilian
            })
        } else {
            None
        };
        let roles: Vec<UnderRoleView> = if self.phase == UndercoverPhase::Finished {
            self.participants
                .iter()
                .map(|p| UnderRoleView {
                    player: p.clone(),
                    role: if self.undercovers.iter().any(|u| u == p) {
                        UndercoverRole::Undercover
                    } else {
                        UndercoverRole::Civilian
                    },
                    alive: self.alive.iter().any(|a| a == p),
                })
                .collect()
        } else {
            Vec::new()
        };
        let undercover_count = if in_game {
            self.undercovers.len() as u8
        } else {
            planned_undercover_count(seats.len())
        };
        let can_config = actor == host
            && matches!(
                self.phase,
                UndercoverPhase::Lobby | UndercoverPhase::Finished
            );
        let can_start = can_config && seats.len() >= UNDERCOVER_MIN_PLAYERS;
        let in_voting = self.phase == UndercoverPhase::Voting;
        let voted_count = if in_voting {
            self.alive
                .iter()
                .filter(|p| self.votes.iter().any(|v| &v.voter == *p))
                .count() as u32
        } else {
            0
        };
        let votes: Vec<UnderVote> = if in_voting {
            if self.blind_vote {
                self.votes
                    .iter()
                    .filter(|v| &v.voter == actor && self.alive.contains(&v.voter))
                    .cloned()
                    .collect()
            } else {
                self.votes
                    .iter()
                    .filter(|v| self.alive.contains(&v.voter))
                    .cloned()
                    .collect()
            }
        } else {
            Vec::new()
        };
        UndercoverView {
            phase: self.phase,
            round: self.round,
            participants: self.participants.clone(),
            alive: self.alive.clone(),
            speaker: self.current_speaker(),
            deadline_ms: if matches!(
                self.phase,
                UndercoverPhase::Reveal
                    | UndercoverPhase::Describe
                    | UndercoverPhase::Voting
            ) {
                self.deadline_ms
            } else {
                0
            },
            your_word,
            your_role,
            you_are_player: if in_game {
                is_participant
            } else {
                seats.iter().any(|p| p == actor)
            },
            you_alive,
            votes,
            voted_count,
            last_vote: self.last_vote.clone(),
            round_descriptions: self.descriptions.clone(),
            can_config,
            can_start,
            blind_vote: self.blind_vote,
            runoff_enabled: self.runoff_enabled,
            runoff_candidates: if in_voting && self.runoff_active { self.runoff_candidates.clone() } else { Vec::new() },
            replay: if self.phase == UndercoverPhase::Finished { self.finished_replay.clone() } else { None },
            undercover_count,
            winner: self.winner,
            result_text: self.result_text.clone(),
            roles,
        }
    }
}

impl Game for Undercover {
    fn kind(&self) -> GameKind {
        GameKind::Undercover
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
                if !matches!(
                    self.phase,
                    UndercoverPhase::Lobby | UndercoverPhase::Finished
                ) {
                    return Err(GameError::new("wrong_phase", "游戏进行中，先打完这一局"));
                }
                if seats.len() < UNDERCOVER_MIN_PLAYERS {
                    return Err(GameError::new(
                        "not_enough_players",
                        format!(
                            "至少 {} 人才能开始（当前 {} 人）",
                            UNDERCOVER_MIN_PLAYERS,
                            seats.len()
                        ),
                    ));
                }
                Ok(self.start_game(seats, now_ms))
            }
            GameAction::Vote { target } => self.cast_vote(actor, &target, now_ms),
            GameAction::SetUndercoverRules { blind_vote } => {
                if actor != host {
                    return Err(GameError::new("not_host", "只有房主可以修改规则"));
                }
                if !matches!(
                    self.phase,
                    UndercoverPhase::Lobby | UndercoverPhase::Finished
                ) {
                    return Err(GameError::new(
                        "wrong_phase",
                        "游戏进行中，下一局开始前再改规则",
                    ));
                }
                self.blind_vote = blind_vote;
                Ok(vec![if blind_vote {
                    "房主设置投票方式：盲投（全部投完再亮票）".to_string()
                } else {
                    "房主设置投票方式：公开实时票型".to_string()
                }])
            }
            GameAction::SetUndercoverRunoff { enabled } => {
                if actor != host { return Err(GameError::new("not_host", "只有房主可以修改规则")); }
                if !matches!(self.phase, UndercoverPhase::Lobby | UndercoverPhase::Finished) {
                    return Err(GameError::new("wrong_phase", "游戏进行中，下一局开始前再改规则"));
                }
                self.runoff_enabled = enabled;
                Ok(vec![if enabled { "房主开启平票加赛（15 秒，仅一次）" } else { "房主关闭平票加赛（平票无人淘汰）" }.to_string()])
            }
            _ => Err(GameError::new("wrong_game", "谁是卧底不支持该动作")),
        }
    }

    fn tick(&mut self, _seats: &[PlayerId], now_ms: u64) -> Vec<String> {
        if self.deadline_ms == 0 || now_ms < self.deadline_ms {
            return Vec::new();
        }
        let mut logs = Vec::new();
        match self.phase {
            UndercoverPhase::Reveal => {
                self.begin_describe(now_ms, &mut logs);
            }
            UndercoverPhase::Describe => {
                let Some(sp) = self.current_speaker() else {
                    logs.extend(self.enter_voting(now_ms));
                    return logs;
                };
                self.described.push(sp.clone());
                self.skipped.push(sp.clone());
                logs.push(format!("@{sp} 描述超时，跳过"));
                if self.all_described() {
                    logs.extend(self.enter_voting(now_ms));
                } else {
                    self.deadline_ms = now_ms + UNDERCOVER_DESCRIBE_MS;
                }
            }
            UndercoverPhase::Voting => {
                logs.push("投票时间到，未投票者视为弃权".to_string());
                self.tally_votes(now_ms, &mut logs);
            }
            _ => {}
        }
        logs
    }

    fn needs_tick(&self) -> bool {
        matches!(
            self.phase,
            UndercoverPhase::Reveal | UndercoverPhase::Describe | UndercoverPhase::Voting
        )
    }

    fn on_player_removed(
        &mut self,
        _seats: &[PlayerId],
        player: &PlayerId,
        now_ms: u64,
    ) -> Vec<String> {
        let mut logs = Vec::new();
        if !self.participants.contains(player) {
            return logs;
        }
        if matches!(
            self.phase,
            UndercoverPhase::Reveal
                | UndercoverPhase::Describe
                | UndercoverPhase::Voting
        ) {
            self.participants.retain(|p| p != player);
            self.alive.retain(|p| p != player);
            self.described.retain(|p| p != player);
            self.votes.retain(|v| &v.voter != player && &v.target != player);
            self.runoff_candidates.retain(|p| p != player);
            self.words.remove(player);
            logs.push(format!("@{player} 离开了游戏（退出本局）"));
            if self.evaluate(now_ms, &mut logs) {
                return logs;
            }
            match self.phase {
                UndercoverPhase::Reveal => {
                    // 看词阶段继续倒计时，到点自动进入描述
                }
                UndercoverPhase::Describe => {
                    if self.all_described() {
                        logs.extend(self.enter_voting(now_ms));
                    } else {
                        self.deadline_ms = now_ms + UNDERCOVER_DESCRIBE_MS;
                    }
                }
                UndercoverPhase::Voting => {
                    if self.runoff_active && self.runoff_candidates.len() < 2 {
                        self.votes.clear();
                        logs.push("加赛候选人不足，本轮无人淘汰".to_string());
                        self.tally_votes(now_ms, &mut logs);
                    } else if self
                        .alive
                        .iter()
                        .all(|p| self.votes.iter().any(|v| &v.voter == p))
                    {
                        self.tally_votes(now_ms, &mut logs);
                    }
                }
                _ => {}
            }
        } else {
            // Lobby 没有参赛者；Finished 后离开的人从身份揭晓列表里移除
            self.participants.retain(|p| p != player);
            self.alive.retain(|p| p != player);
            self.words.remove(player);
        }
        logs
    }

    fn view_for(&self, seats: &[PlayerId], host: &PlayerId, actor: &PlayerId) -> GameView {
        GameView::Undercover(self.build_view(seats, host, actor))
    }

    fn phase_label(&self) -> &'static str {
        match self.phase {
            UndercoverPhase::Lobby => "waiting",
            UndercoverPhase::Reveal
            | UndercoverPhase::Describe
            | UndercoverPhase::Voting => "playing",
            UndercoverPhase::Finished => "ended",
        }
    }

    fn guess(
        &mut self,
        actor: &PlayerId,
        text: &str,
        now_ms: u64,
    ) -> Result<Vec<String>, GameError> {
        match self.phase {
            UndercoverPhase::Reveal => Err(GameError::new(
                "wrong_phase",
                "看词阶段先记住自己的词，稍后开始描述",
            )),
            UndercoverPhase::Describe => {
                if !self.alive.contains(actor) {
                    return Err(GameError::new("not_alive", "你已出局或未参战，不能发言"));
                }
                if self.current_speaker().as_ref() != Some(actor) {
                    return Err(GameError::new("not_your_turn", "还没轮到你描述"));
                }
                self.submit_description(actor, text, now_ms)
            }
            UndercoverPhase::Voting if !self.alive.contains(actor) => {
                Err(GameError::new("not_alive", "观战或出局玩家不能参与本轮讨论"))
            }
            _ => {
                let clean: String = text
                    .trim()
                    .chars()
                    .filter(|c| !c.is_control())
                    .take(MAX_CHAT_LEN)
                    .collect::<String>()
                    .trim()
                    .to_string();
                if clean.is_empty() {
                    return Err(GameError::new("empty_message", "说点什么吧"));
                }
                Ok(vec![format!("@{actor}：{clean}")])
            }
        }
    }

    fn take_outcome(&mut self) -> Option<MatchOutcome> {
        self.pending_outcome.take()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    const T0: u64 = 1_000_000;

    fn seats(n: usize) -> Vec<PlayerId> {
        (1..=n).map(|i| format!("p{i}")).collect()
    }

    fn pid(i: usize) -> PlayerId {
        format!("p{i}")
    }

    /// 房主开局并推进看词阶段，返回已进入第 1 轮描述的游戏。
    fn started(n: usize) -> (Undercover, Vec<PlayerId>) {
        let s = seats(n);
        let mut g = Undercover::new(7);
        let logs = g
            .handle(&s, &pid(1), &pid(1), GameAction::Start, T0)
            .expect("host with enough players can start");
        assert!(!logs.is_empty());
        assert_eq!(g.phase(), UndercoverPhase::Reveal, "开局先进入看词阶段");
        let logs = g.tick(&s, T0 + UNDERCOVER_REVEAL_MS);
        assert!(!logs.is_empty(), "看词阶段到点自动进入描述");
        assert_eq!(g.phase(), UndercoverPhase::Describe);
        (g, s)
    }

    fn view(g: &Undercover, seats: &[PlayerId], actor: &str) -> UndercoverView {
        match g.view_for(seats, &pid(1), &actor.to_string()) {
            GameView::Undercover(v) => v,
            _ => panic!("not undercover view"),
        }
    }

    /// 所有存活玩家依次描述一句，进入投票阶段。
    fn describe_all(g: &mut Undercover, _seats: &[PlayerId], now: u64) {
        let mut guard = 0;
        while g.phase == UndercoverPhase::Describe {
            let sp = g.current_speaker().expect("speaker");
            g.guess(&sp, "我拿到的是个常见的东西", now).expect("describe ok");
            guard += 1;
            assert!(guard < 20, "describe loop");
        }
        assert_eq!(g.phase, UndercoverPhase::Voting);
    }

    /// 所有存活玩家都投 `target`。
    fn vote_all(g: &mut Undercover, seats: &[PlayerId], target: &PlayerId, now: u64) {
        let alive = g.alive.clone();
        for p in &alive {
            if p == target {
                // target 不能投自己：投给另一个存活者（保证最高票仍是 target）
                let other = alive
                    .iter()
                    .find(|x| *x != target && *x != p)
                    .unwrap()
                    .clone();
                g.handle(seats, &pid(1), p, GameAction::Vote { target: other }, now)
                    .expect("target votes others");
            } else {
                g.handle(seats, &pid(1), p, GameAction::Vote { target: target.clone() }, now)
                    .expect("vote target");
            }
        }
    }

    #[test]
    fn word_pairs_are_valid_and_unique() {
        let pairs = word_pairs();
        assert!(pairs.len() >= 200, "词对不少于 200 组，实际 {}", pairs.len());
        let mut seen: HashSet<&str> = HashSet::new();
        for (a, b) in pairs {
            assert_ne!(a, b, "同一组两个词不能相同");
            for w in [a, b] {
                let n = w.chars().count();
                assert!((2..=4).contains(&n), "词长应为 2–4：{w}");
                assert!(seen.insert(w), "词重复出现: {w}");
                assert!(w.chars().all(|c| !c.is_ascii() && !c.is_whitespace()), "非法字符: {w}");
            }
        }
    }

    #[test]
    fn start_requires_host_and_four_players() {
        let mut g = Undercover::new(1);
        let three = seats(3);
        let e = g.handle(&three, &pid(1), &pid(1), GameAction::Start, T0).unwrap_err();
        assert_eq!(e.code, "not_enough_players");
        assert_eq!(g.phase(), UndercoverPhase::Lobby);

        let four = seats(4);
        let e = g.handle(&four, &pid(1), &pid(2), GameAction::Start, T0).unwrap_err();
        assert_eq!(e.code, "not_host");
        assert_eq!(g.phase(), UndercoverPhase::Lobby);

        // 其他动作被拒
        let e = g.handle(&four, &pid(1), &pid(1), GameAction::Resign, T0).unwrap_err();
        assert_eq!(e.code, "wrong_game");

        g.handle(&four, &pid(1), &pid(1), GameAction::Start, T0).unwrap();
        assert_eq!(g.phase(), UndercoverPhase::Reveal);
        let vr = view(&g, &four, "p1");
        assert_eq!(vr.round, 1);
        assert_eq!(vr.participants.len(), 4);
        assert_eq!(vr.alive.len(), 4);
        assert_eq!(vr.speaker, None, "看词阶段还没有发言者");
        assert_eq!(vr.deadline_ms, T0 + UNDERCOVER_REVEAL_MS);
        assert_eq!(vr.undercover_count, 1);
        assert!(vr.can_start == false, "进行中不能再开始");
        // 看词阶段不能发言
        let e = g.guess(&pid(1), "我准备好了", T0 + 100).unwrap_err();
        assert_eq!(e.code, "wrong_phase");
        // 看词阶段到点进入描述阶段，从第 1 人开始
        let logs = g.tick(&four, T0 + UNDERCOVER_REVEAL_MS);
        assert!(logs.iter().any(|l| l.contains("第 1 轮描述开始") && l.contains("@p1")), "logs: {logs:?}");
        assert_eq!(g.phase(), UndercoverPhase::Describe);
        let v = view(&g, &four, "p1");
        assert_eq!(v.speaker.as_deref(), Some("p1"));
        assert_eq!(v.deadline_ms, T0 + UNDERCOVER_REVEAL_MS + UNDERCOVER_DESCRIBE_MS);
        // 开局中不能再次 Start
        let e = g.handle(&four, &pid(1), &pid(1), GameAction::Start, T0).unwrap_err();
        assert_eq!(e.code, "wrong_phase");
    }

    #[test]
    fn assigns_roles_and_hides_secrets_in_views() {
        let (g, four) = started(4);
        assert_eq!(g.undercovers.len(), 1);
        let uc = g.undercovers[0].clone();
        let civs: Vec<&PlayerId> = four.iter().filter(|p| **p != uc).collect();
        for c in &civs {
            let v = view(&g, &four, c);
            assert_eq!(v.your_word.as_deref(), Some(g.civilian_word.as_str()));
            assert_eq!(v.your_role, None, "进行中不公开身份（自己也不知道）");
            assert!(v.roles.is_empty(), "未结束不公开全员身份");
            assert_eq!(v.your_word.as_deref() != Some(g.undercover_word.as_str()), true, "平民看不到卧底词");
        }
        let vu = view(&g, &four, &uc);
        assert_eq!(vu.your_word.as_deref(), Some(g.undercover_word.as_str()));
        assert_eq!(vu.your_role, None);
        assert_ne!(g.civilian_word, g.undercover_word);

        // 6 人局：2 名卧底，4 名平民
        let (g6, six) = started(6);
        assert_eq!(g6.undercovers.len(), 2);
        let mut civ_words = HashSet::new();
        let mut uc_words = HashSet::new();
        for p in &six {
            let v = view(&g6, &six, p);
            if g6.undercovers.contains(p) {
                uc_words.insert(v.your_word.unwrap());
            } else {
                civ_words.insert(v.your_word.unwrap());
            }
        }
        assert_eq!(civ_words.len(), 1);
        assert_eq!(uc_words.len(), 1);
        assert_ne!(civ_words, uc_words);
        assert_eq!(view(&g6, &six, "p1").undercover_count, 2);
    }

    #[test]
    fn describe_turn_order_and_spectators() {
        let (mut g, four) = started(4);
        // 非当前发言者不能描述
        let e = g.guess(&pid(2), "抢答", T0 + 100).unwrap_err();
        assert_eq!(e.code, "not_your_turn");
        // 观战者（中途加入，不在 participants）拿不到词也不能发言
        let mut five = four.clone();
        five.push(pid(5));
        for p in &five {
            let v = view(&g, &five, p);
            if p == "p5" {
                assert!(!v.you_are_player);
                assert!(!v.you_alive);
                assert_eq!(v.your_word, None);
                assert_eq!(v.speaker.as_deref(), Some("p1"));
            } else {
                assert!(v.you_are_player);
            }
        }
        let e = g.guess(&pid(5), "我也想说", T0 + 100).unwrap_err();
        assert_eq!(e.code, "not_alive");

        // p1 描述 → 轮到 p2，截止时间重置；不再逐条写「轮到谁」日志
        let logs = g.guess(&pid(1), "  圆的，可以吃  ", T0 + 1_000).unwrap();
        assert_eq!(logs, vec!["@p1 描述：圆的，可以吃".to_string()]);
        assert_eq!(g.current_speaker().as_deref(), Some("p2"));
        assert_eq!(view(&g, &four, "p2").deadline_ms, T0 + 1_000 + UNDERCOVER_DESCRIBE_MS);
        // 本轮描述可回顾
        let rv = view(&g, &four, "p2");
        assert_eq!(rv.round_descriptions.len(), 1);
        assert_eq!(rv.round_descriptions[0].player, "p1");
        assert_eq!(rv.round_descriptions[0].text, "圆的，可以吃");
        // p1 描述完不能再发
        let e = g.guess(&pid(1), "再来一句", T0 + 1_100).unwrap_err();
        assert_eq!(e.code, "not_your_turn");

        // 空描述被拒
        let e = g.guess(&pid(2), "   ", T0 + 1_200).unwrap_err();
        assert_eq!(e.code, "empty_message");

        assert_eq!(g.guess(&pid(2), "甜的", T0 + 1_300).unwrap(), vec!["@p2 描述：甜的".to_string()]);
        assert_eq!(g.guess(&pid(3), "我也常吃", T0 + 1_400).unwrap(), vec!["@p3 描述：我也常吃".to_string()]);
        let logs = g.guess(&pid(4), "早餐也会吃", T0 + 1_500).unwrap();
        assert!(logs.iter().any(|l| l.contains("@p4 描述：早餐也会吃")), "最后一条描述照常记录: {logs:?}");
        assert!(logs.iter().any(|l| l.contains("进入投票阶段")), "全员描述后进入投票: {logs:?}");
        assert_eq!(g.phase(), UndercoverPhase::Voting);
        let v = view(&g, &four, "p1");
        assert_eq!(v.speaker, None);
        assert_eq!(v.deadline_ms, T0 + 1_500 + UNDERCOVER_VOTE_MS);
        assert_eq!(v.round_descriptions.len(), 4, "投票阶段仍可回顾本轮全部描述");
        // 投票阶段可以普通聊天（进日志，不影响投票）
        let chat = g.guess(&pid(2), "我觉得是甲", T0 + 1_600).unwrap();
        assert_eq!(chat, vec!["@p2：我觉得是甲".to_string()]);
        assert!(g.votes.is_empty());
    }

    #[test]
    fn vote_validation_and_early_tally() {
        let (mut g, four) = started(4);
        // 非投票阶段不能投票
        let e = g.handle(&four, &pid(1), &pid(1), GameAction::Vote { target: pid(2) }, T0 + 1).unwrap_err();
        assert_eq!(e.code, "wrong_phase");

        describe_all(&mut g, &four, T0 + 2_000);
        // 不能投自己 / 不存在的人 / 观战者
        let e = g.handle(&four, &pid(1), &pid(1), GameAction::Vote { target: pid(1) }, T0 + 2_100).unwrap_err();
        assert_eq!(e.code, "self_vote");
        let e = g.handle(&four, &pid(1), &pid(1), GameAction::Vote { target: pid(9) }, T0 + 2_100).unwrap_err();
        assert_eq!(e.code, "bad_target");
        let e = g.handle(&four, &pid(1), &pid(5), GameAction::Vote { target: pid(2) }, T0 + 2_100).unwrap_err();
        assert_eq!(e.code, "not_alive");

        let uc = g.undercovers[0].clone();
        let civ: PlayerId = four
            .iter()
            .find(|p| **p != uc && p.as_str() != "p1")
            .cloned()
            .unwrap();

        g.handle(&four, &pid(1), &pid(1), GameAction::Vote { target: pid(3) }, T0 + 2_200).unwrap();
        assert_eq!(view(&g, &four, "p1").votes.len(), 1);
        // 改票：不产生额外投票记录
        let logs = g.handle(&four, &pid(1), &pid(1), GameAction::Vote { target: civ.clone() }, T0 + 2_300).unwrap();
        assert!(logs.iter().any(|l| l.contains("改投")), "改票有日志");
        let v = view(&g, &four, "p2");
        assert_eq!(v.votes.len(), 1);
        assert_eq!(v.votes[0].target, civ);

        // 其余人投给同一人 → 投完立即计票淘汰
        for p in four.iter().filter(|p| p.as_str() != "p1" && **p != civ) {
            g.handle(&four, &pid(1), p, GameAction::Vote { target: civ.clone() }, T0 + 2_400).unwrap();
        }
        // 被投的 civ 自己也要投票（投给另一名存活者，不能投自己）
        let other = four.iter().find(|p| **p != civ).cloned().unwrap();
        g.handle(&four, &pid(1), &civ, GameAction::Vote { target: other }, T0 + 2_450).unwrap();
        let v = view(&g, &four, "p1");
        assert!(v.votes.is_empty(), "计票后清空当前票");
        assert_eq!(v.phase, UndercoverPhase::Describe, "未分胜负进入下一轮");
        assert_eq!(v.round, 2);
        assert_eq!(v.alive.len(), 3);
        assert!(!v.alive.contains(&civ));
        let lv = v.last_vote.expect("last_vote");
        assert_eq!(lv.round, 1);
        assert_eq!(lv.eliminated.as_deref(), Some(civ.as_str()));
        assert_eq!(lv.role, Some(UndercoverRole::Civilian));
        assert!(!lv.tie);
        // 本局共 4 票，且没有人投自己（被淘汰者的票投给了别人）
        assert_eq!(lv.votes.len(), 4);
        assert!(lv.votes.iter().all(|x| x.voter != x.target), "没有自投票");
        assert!(lv.votes.iter().any(|x| x.voter == civ), "被淘汰者也投了别人");
    }

    #[test]
    fn undercover_wins_when_they_reach_parity() {
        let (mut g, four) = started(4);
        let uc = g.undercovers[0].clone();
        let civs: Vec<PlayerId> = four.iter().filter(|p| **p != uc).cloned().collect();

        // 第一轮淘汰一名平民：剩 2 平民 + 1 卧底，继续
        describe_all(&mut g, &four, T0 + 1_000);
        vote_all(&mut g, &four, &civs[0], T0 + 2_000);
        assert_eq!(g.phase(), UndercoverPhase::Describe);
        assert_eq!(g.alive.len(), 3);
        assert_eq!(view(&g, &four, &uc).your_role, None, "存活时仍不公开身份");

        // 第二轮再淘汰一名平民：1 平民 + 1 卧底 → 卧底阵营胜
        describe_all(&mut g, &four, T0 + 3_000);
        vote_all(&mut g, &four, &civs[1], T0 + 4_000);
        assert_eq!(g.phase(), UndercoverPhase::Finished);
        let v = view(&g, &four, "p1");
        assert_eq!(v.winner, Some(UndercoverTeam::Undercover));
        assert!(v.result_text.unwrap().contains("卧底阵营获胜"));
        assert_eq!(v.roles.len(), 4);
        let uc_role = v.roles.iter().find(|r| r.player == uc).unwrap();
        assert_eq!(uc_role.role, UndercoverRole::Undercover);
        assert!(uc_role.alive);
        // 平局人数时存活的是 1 名平民 + 1 名卧底；另外两名平民已出局
        let civ_alive = v
            .roles
            .iter()
            .filter(|r| r.role == UndercoverRole::Civilian && r.alive)
            .count();
        assert_eq!(civ_alive, 1, "卧底达到人数不少于平民时，仅剩一名平民存活");
        let civ_dead = v
            .roles
            .iter()
            .filter(|r| r.role == UndercoverRole::Civilian && !r.alive)
            .count();
        assert_eq!(civ_dead, 2);
        assert_eq!(
            view(&g, &four, &uc).your_role,
            Some(UndercoverRole::Undercover),
            "结束后公开自己的身份"
        );

        // 积分：卧底 +30，三个平民各 +10（含已淘汰的）
        let out = g.take_outcome().expect("outcome");
        assert_eq!(out.winner, None);
        assert_eq!(out.winner_label.as_deref(), Some("卧底阵营"));
        assert_eq!(out.awards.len(), 4);
        for a in &out.awards {
            let expect = if a.player == uc { POINTS_WIN } else { POINTS_LOSE };
            assert_eq!(a.points, expect, "award {}", a.player);
        }
        assert!(out.detail.unwrap().contains("卧底人数不少于平民"));
        assert!(g.take_outcome().is_none(), "只结算一次");
    }

    #[test]
    fn civilians_win_when_undercover_eliminated() {
        let (mut g, four) = started(4);
        let uc = g.undercovers[0].clone();
        describe_all(&mut g, &four, T0 + 1_000);
        vote_all(&mut g, &four, &uc, T0 + 2_000);
        assert_eq!(g.phase(), UndercoverPhase::Finished);
        let v = view(&g, &four, &uc);
        assert_eq!(v.winner, Some(UndercoverTeam::Civilians));
        assert!(v.result_text.unwrap().contains("平民阵营获胜"));
        assert_eq!(v.your_role, Some(UndercoverRole::Undercover), "被淘汰后公开自己卧底身份");
        assert!(!v.you_alive);
        let civ_view = view(&g, &four, "p2");
        assert_eq!(civ_view.your_role, Some(UndercoverRole::Civilian), "结束后公开身份");
        let out = g.take_outcome().unwrap();
        assert_eq!(out.winner_label.as_deref(), Some("平民阵营"));
        for a in &out.awards {
            let expect = if a.player == uc { POINTS_LOSE } else { POINTS_WIN };
            assert_eq!(a.points, expect);
        }
        // 结束时所有人身份公开
        assert_eq!(view(&g, &four, "p2").roles.len(), 4);
    }

    #[test]
    fn runoff_and_replay_are_private_until_finished() {
        let four = seats(4);
        let mut g = Undercover::new(7);
        assert_eq!(g.handle(&four, &pid(1), &pid(2), GameAction::SetUndercoverRunoff { enabled: true }, T0).unwrap_err().code, "not_host");
        g.handle(&four, &pid(1), &pid(1), GameAction::SetUndercoverRunoff { enabled: true }, T0).unwrap();
        g.handle(&four, &pid(1), &pid(1), GameAction::SetUndercoverRules { blind_vote: true }, T0).unwrap();
        g.handle(&four, &pid(1), &pid(1), GameAction::Start, T0).unwrap();
        let uc = g.undercovers[0].clone();
        let civ = four.iter().find(|p| **p != uc).unwrap().clone();
        let others: Vec<_> = four.iter().filter(|p| **p != uc && **p != civ).cloned().collect();
        assert!(view(&g, &four, "p1").replay.is_none());
        assert_eq!(g.handle(&four, &pid(1), &pid(1), GameAction::SetUndercoverRunoff { enabled: false }, T0).unwrap_err().code, "wrong_phase");
        g.tick(&four, T0 + UNDERCOVER_REVEAL_MS);
        describe_all(&mut g, &four, T0 + 8_000);
        for (actor,target) in [(&uc,&civ),(&civ,&uc),(&others[0],&uc),(&others[1],&civ)] {
            g.handle(&four, &pid(1), actor, GameAction::Vote { target: target.clone() }, T0 + 9_000).unwrap();
        }
        let v = view(&g, &four, "p1");
        assert_eq!(v.round, 1);
        assert_eq!(v.phase, UndercoverPhase::Voting);
        assert_eq!(v.runoff_candidates.len(), 2);
        assert!(v.runoff_candidates.contains(&uc) && v.runoff_candidates.contains(&civ));
        assert_eq!(v.deadline_ms, T0 + 9_000 + UNDERCOVER_RUNOFF_MS);
        assert_eq!(v.round_descriptions.len(), 4);
        assert_eq!(v.last_vote.as_ref().unwrap().votes.len(), 4);
        assert!(!v.last_vote.unwrap().runoff);
        assert!(v.replay.is_none());
        assert_eq!(g.handle(&four, &pid(1), &uc, GameAction::Vote { target: others[0].clone() }, T0 + 9_100).unwrap_err().code, "runoff_target");
        assert_eq!(g.guess(&pid(9), "观战者不应讨论", T0 + 9_100).unwrap_err().code, "not_alive");
        for actor in &four {
            let target = if *actor == uc { civ.clone() } else { uc.clone() };
            g.handle(&four, &pid(1), actor, GameAction::Vote { target }, T0 + 9_200).unwrap();
        }
        assert_eq!(g.phase(), UndercoverPhase::Finished);
        let replay = view(&g, &four, "p9").replay.unwrap();
        assert_ne!(replay.civilian_word, replay.undercover_word);
        assert_eq!(replay.roles.len(), 4);
        assert_eq!(replay.rounds.len(), 1);
        assert_eq!(replay.rounds[0].descriptions.len(), 4);
        assert_eq!(replay.rounds[0].attempts.len(), 2);
        assert!(replay.rounds[0].completed);
        assert!(replay.rounds[0].attempts[1].runoff);
        assert_eq!(replay.rounds[0].attempts[1].eliminated.as_ref(), Some(&uc));
        g.handle(&four, &pid(1), &pid(1), GameAction::Start, T0 + 10_000).unwrap();
        assert!(view(&g, &four, "p1").replay.is_none());
        assert!(view(&g, &four, "p1").runoff_enabled);
    }

    #[test]
    fn runoff_only_once_and_timeout_advances_round() {
        let (mut g, four) = started(4);
        g.runoff_enabled = true;
        describe_all(&mut g, &four, T0 + 8_000);
        for (actor,target) in [(1,3),(2,3),(3,1),(4,1)] {
            g.handle(&four, &pid(1), &pid(actor), GameAction::Vote { target: pid(target) }, T0+9_000).unwrap();
        }
        assert!(g.runoff_active);
        g.tick(&four, T0 + 9_000 + UNDERCOVER_RUNOFF_MS);
        assert_eq!(g.round, 2);
        assert_eq!(g.alive.len(), 4);
        assert!(!g.runoff_active);
        assert!(g.last_vote.as_ref().unwrap().runoff && g.last_vote.as_ref().unwrap().tie);
        assert_eq!(g.replay_rounds[0].attempts.len(), 2);
        // 再次无人投票不触发加赛。
        describe_all(&mut g, &four, T0 + 30_000);
        g.tick(&four, T0 + 30_000 + UNDERCOVER_VOTE_MS);
        assert_eq!(g.round, 3);
        assert!(!g.runoff_active);
    }

    #[test]
    fn a_second_tie_cannot_start_another_runoff() {
        let (mut g, four) = started(4);
        g.runoff_enabled = true;
        describe_all(&mut g, &four, T0 + 8_000);
        for (actor, target) in [(1,3),(2,3),(3,1),(4,1)] {
            g.handle(&four, &pid(1), &pid(actor), GameAction::Vote { target: pid(target) }, T0+9_000).unwrap();
        }
        assert!(g.runoff_active);
        for (actor, target) in [(1,3),(2,3),(3,1),(4,1)] {
            g.handle(&four, &pid(1), &pid(actor), GameAction::Vote { target: pid(target) }, T0+10_000).unwrap();
        }
        assert_eq!(g.phase, UndercoverPhase::Describe);
        assert_eq!(g.round, 2);
        assert_eq!(g.alive.len(), 4);
        assert_eq!(g.replay_rounds[0].attempts.len(), 2);
        assert!(g.replay_rounds[0].attempts[1].runoff && g.replay_rounds[0].attempts[1].tie);
        assert!(!g.runoff_active);
    }

    #[test]
    fn replay_preserves_departed_roles_and_incomplete_round() {
        let (mut g, four) = started(4);
        let uc = g.undercovers[0].clone();
        let civ = four.iter().find(|p| **p != uc).unwrap().clone();
        describe_all(&mut g, &four, T0 + 8_000);
        vote_all(&mut g, &four, &civ, T0 + 9_000);
        assert_eq!(g.round, 2);
        g.on_player_removed(&four, &uc, T0 + 10_000);
        let replay = view(&g, &four, "p9").replay.unwrap();
        assert_eq!(replay.rounds.len(), 2);
        assert!(replay.rounds[0].completed && !replay.rounds[1].completed);
        assert_eq!(replay.rounds[0].descriptions.len(), 4);
        assert!(replay.roles.iter().any(|r| r.player == uc && r.left && r.role == UndercoverRole::Undercover));
        let remaining = four.iter().find(|p| **p != uc && **p != civ).unwrap();
        g.on_player_removed(&four, remaining, T0 + 11_000);
        let replay2 = view(&g, &four, "p9").replay.unwrap();
        assert!(replay2.roles.iter().any(|r| r.player == *remaining && !r.left), "事后离场不能修改复盘");
    }

    #[test]
    fn tie_vote_eliminates_no_one_and_next_round_starts() {
        let (mut g, four) = started(4);
        describe_all(&mut g, &four, T0 + 1_000);
        // 2 票对 2 票：p1,p2 → p3；p3,p4 → p1
        g.handle(&four, &pid(1), &pid(1), GameAction::Vote { target: pid(3) }, T0 + 1_100).unwrap();
        g.handle(&four, &pid(1), &pid(2), GameAction::Vote { target: pid(3) }, T0 + 1_200).unwrap();
        g.handle(&four, &pid(1), &pid(3), GameAction::Vote { target: pid(1) }, T0 + 1_300).unwrap();
        let logs = g.handle(&four, &pid(1), &pid(4), GameAction::Vote { target: pid(1) }, T0 + 1_400).unwrap();
        assert!(logs.iter().any(|l| l.contains("平票") && l.contains("无人淘汰")), "logs: {logs:?}");
        let v = view(&g, &four, "p1");
        assert_eq!(v.phase, UndercoverPhase::Describe);
        assert_eq!(v.round, 2, "平票也进入下一轮");
        assert_eq!(v.alive.len(), 4, "无人淘汰");
        let lv = v.last_vote.unwrap();
        assert!(lv.tie);
        assert_eq!(lv.eliminated, None);
        assert_eq!(lv.role, None);
        assert_eq!(lv.votes.len(), 4);
        assert_eq!(v.speaker.as_deref(), Some("p1"), "下一轮从存活第一人开始");
        assert_eq!(v.deadline_ms, T0 + 1_400 + UNDERCOVER_DESCRIBE_MS);
        assert!(g.take_outcome().is_none(), "未分胜负不结算");
    }

    #[test]
    fn timeouts_skip_description_and_abstain_votes() {
        let (mut g, four) = started(4);
        // 每次超时跳过一名，直到全部跳过进入投票
        let d0 = T0 + UNDERCOVER_REVEAL_MS + UNDERCOVER_DESCRIBE_MS;
        for i in 0..4usize {
            let now = d0 + UNDERCOVER_DESCRIBE_MS * i as u64 + 10;
            let logs = g.tick(&four, now);
            assert!(logs.iter().any(|l| l.contains("超时，跳过")), "logs: {logs:?}");
            assert_eq!(g.described.len(), i + 1);
        }
        assert_eq!(g.phase(), UndercoverPhase::Voting);
        let vote_deadline = d0 + UNDERCOVER_DESCRIBE_MS * 3 + 10 + UNDERCOVER_VOTE_MS;
        // 未到点不推进
        assert!(g.tick(&four, vote_deadline - 1).is_empty());
        let logs = g.tick(&four, vote_deadline);
        assert!(logs.iter().any(|l| l.contains("弃权")), "logs: {logs:?}");
        let v = view(&g, &four, "p1");
        assert_eq!(v.phase, UndercoverPhase::Describe);
        assert_eq!(v.round, 2);
        assert_eq!(v.alive.len(), 4);
        let lv = v.last_vote.unwrap();
        assert!(lv.tie);
        assert_eq!(lv.eliminated, None);
        assert!(lv.votes.is_empty(), "全员弃权无票");
        // 未到截止时间 tick 不产生任何日志
        assert!(g.tick(&four, vote_deadline + 1).is_empty());
    }

    #[test]
    fn leaving_undercover_ends_game_and_leaving_civilian_continues() {
        // 卧底离开 → 平民胜，离开者不计积分
        let (mut g, four) = started(4);
        let uc = g.undercovers[0].clone();
        let rest: Vec<PlayerId> = four.iter().filter(|p| **p != uc).cloned().collect();
        let logs = g.on_player_removed(&rest, &uc, T0 + 500);
        assert!(logs.iter().any(|l| l.contains("离开了游戏")), "logs: {logs:?}");
        assert_eq!(g.phase(), UndercoverPhase::Finished);
        let out = g.take_outcome().unwrap();
        assert_eq!(out.winner_label.as_deref(), Some("平民阵营"));
        assert_eq!(out.awards.len(), 3, "离开的卧底不在结算名单里");
        assert!(out.awards.iter().all(|a| a.points == POINTS_WIN));

        // 平民离开（正轮到他描述）→ 自动轮到下一人；游戏继续
        let (mut g, four) = started(4);
        let uc = g.undercovers[0].clone();
        assert_eq!(g.current_speaker().as_deref(), Some("p1"));
        let rest: Vec<PlayerId> = four.iter().filter(|p| p.as_str() != "p1").cloned().collect();
        let logs = g.on_player_removed(&rest, &pid(1), T0 + 500);
        assert!(logs.iter().any(|l| l.contains("离开了游戏")), "logs: {logs:?}");
        assert_eq!(g.phase(), UndercoverPhase::Describe);
        assert_eq!(g.current_speaker().as_deref(), Some("p2"), "被移除的是当前发言者时自动轮到下一个");
        assert_eq!(g.alive.len(), 3);
        assert!(g.alive.contains(&uc));
        assert!(g.take_outcome().is_none());
        // 离开者不能投票/发言
        let e = g.guess(&pid(1), "我还在吗", T0 + 600).unwrap_err();
        assert_eq!(e.code, "not_alive");
    }

    #[test]
    fn leaving_during_vote_removes_their_vote_and_may_finish_tally() {
        let (mut g, four) = started(4);
        describe_all(&mut g, &four, T0 + 1_000);
        // 选一名非 p1 的平民在投票阶段离开（不碰卧底，避免离开直接分出胜负）
        let uc = g.undercovers[0].clone();
        let leaver: PlayerId = four
            .iter()
            .find(|p| **p != uc && p.as_str() != "p1")
            .cloned()
            .unwrap();
        let rest: Vec<PlayerId> = four.iter().filter(|p| **p != leaver).cloned().collect();
        // 离开前先投出一票，离开后这票应作废且不影响其剩余票
        g.handle(&four, &pid(1), &leaver, GameAction::Vote { target: pid(1) }, T0 + 1_100)
            .unwrap();
        assert_eq!(g.votes.len(), 1);

        let logs = g.on_player_removed(&rest, &leaver, T0 + 1_200);
        assert!(logs.iter().any(|l| l.contains("离开了游戏")), "logs: {logs:?}");
        assert_eq!(g.phase(), UndercoverPhase::Voting, "平民离开后游戏继续投票");
        assert!(g.votes.is_empty(), "离开者的票作废");

        // 剩余三人投完：某名平民拿到 2 票被淘汰
        let target: PlayerId = rest
            .iter()
            .find(|p| !g.undercovers.contains(p))
            .cloned()
            .unwrap();
        let others: Vec<PlayerId> = rest.iter().filter(|p| **p != target).cloned().collect();
        let logs = g
            .handle(&rest, &pid(1), &others[0], GameAction::Vote { target: target.clone() }, T0 + 1_300)
            .unwrap();
        assert!(logs.is_empty(), "投票过程不逐条写日志: {logs:?}");
        g.handle(&rest, &pid(1), &others[1], GameAction::Vote { target: others[0].clone() }, T0 + 1_400)
            .unwrap();
        let logs = g
            .handle(&rest, &pid(1), &target, GameAction::Vote { target: others[0].clone() }, T0 + 1_500)
            .unwrap();
        assert!(logs.iter().any(|l| l.contains("投票结果")), "三人投完立即计票: {logs:?}");
        let v = view(&g, &rest, &rest[0]);
        let lv = v.last_vote.unwrap();
        // 其他人的票：others[0]→target 是 1 票，others[1]/target 互投另一人；重新设计保证唯一最高票
        assert!(lv.eliminated.is_some(), "应有唯一最高票被淘汰: {lv:?}");
        assert_eq!(lv.votes.len(), 3);
        assert!(lv.votes.iter().all(|x| x.voter != leaver && x.target != leaver));
    }

    #[test]
    fn replay_after_finish_includes_new_players_and_resets_state() {
        let (mut g, four) = started(4);
        let uc = g.undercovers[0].clone();
        describe_all(&mut g, &four, T0 + 1_000);
        vote_all(&mut g, &four, &uc, T0 + 2_000);
        assert_eq!(g.phase(), UndercoverPhase::Finished);
        g.take_outcome();

        // 新玩家 p5 在结算后加入：观战视角（finished 阶段不是参赛者）
        let mut five = four.clone();
        five.push(pid(5));
        let v5 = view(&g, &five, "p5");
        assert!(!v5.you_are_player);
        assert_eq!(v5.your_word, None);
        assert_eq!(v5.your_role, None);
        assert!(v5.can_start == false, "非房主不能开");
        // 房主看到可以再来一局
        assert!(view(&g, &five, "p1").can_start);
        // 非房主 Start 被拒
        let e = g.handle(&five, &pid(1), &pid(2), GameAction::Start, T0 + 2_500).unwrap_err();
        assert_eq!(e.code, "not_host");

        let start_at = T0 + 3_000;
        let logs = g.handle(&five, &pid(1), &pid(1), GameAction::Start, start_at).unwrap();
        assert!(logs[0].contains("5 人参与") && logs[0].contains("1 名卧底"), "logs: {logs:?}");
        assert_eq!(g.phase(), UndercoverPhase::Reveal, "再来一局也先看词");
        assert_eq!(g.round, 1);
        assert_eq!(g.participants.len(), 5);
        assert_eq!(g.alive.len(), 5);
        assert_eq!(g.undercovers.len(), 1);
        assert!(g.last_vote.is_none());
        assert!(view(&g, &five, "p5").your_word.is_some(), "新一局 p5 拿到词");
        assert_eq!(
            view(&g, &five, "p1").deadline_ms,
            start_at + UNDERCOVER_REVEAL_MS
        );
        let logs = g.tick(&five, start_at + UNDERCOVER_REVEAL_MS);
        assert!(logs.iter().any(|l| l.contains("第 1 轮描述开始")), "logs: {logs:?}");
        assert_eq!(g.phase(), UndercoverPhase::Describe);
        assert_eq!(view(&g, &five, "p1").speaker.as_deref(), Some("p1"));
        assert_eq!(
            view(&g, &five, "p1").deadline_ms,
            start_at + UNDERCOVER_REVEAL_MS + UNDERCOVER_DESCRIBE_MS
        );
    }

    #[test]
    fn pairs_are_not_reused_until_exhausted() {
        let total = word_pairs().len();
        let four = seats(4);
        let mut g = Undercover::new(99);
        let mut used: HashSet<usize> = HashSet::new();
        for i in 0..total {
            // 每次直接重开一局（上一局强制结束以便下一局开始）
            g.phase = UndercoverPhase::Lobby;
            g.handle(&four, &pid(1), &pid(1), GameAction::Start, T0 + i as u64).unwrap();
            let idx = word_pairs()
                .iter()
                .position(|(a, b)| {
                    (g.civilian_word == *a && g.undercover_word == *b)
                        || (g.civilian_word == *b && g.undercover_word == *a)
                })
                .expect("pair exists");
            assert!(used.insert(idx), "第 {} 局重复抽到词对 {}", i + 1, idx);
        }
        assert_eq!(used.len(), total);
        // 全部用完后清空记录，可以重新开始
        g.phase = UndercoverPhase::Lobby;
        g.handle(&four, &pid(1), &pid(1), GameAction::Start, T0 + 999_999).unwrap();
        assert!(g.used_pairs.iter().filter(|v| **v).count() == 1, "耗尽后只标记新抽的一组");
    }

    #[test]
    fn phase_labels_for_room_list_and_chat_in_lobby() {
        let mut g = Undercover::new(5);
        let four = seats(4);
        assert_eq!(g.phase_label(), "waiting");
        let chat = g.guess(&pid(1), "等人中", T0).unwrap();
        assert_eq!(chat, vec!["@p1：等人中".to_string()]);
        g.handle(&four, &pid(1), &pid(1), GameAction::Start, T0).unwrap();
        assert_eq!(g.phase_label(), "playing");
        assert_eq!(g.phase(), UndercoverPhase::Reveal);
        g.tick(&four, T0 + UNDERCOVER_REVEAL_MS);
        let uc = g.undercovers[0].clone();
        describe_all(&mut g, &four, T0 + 1_000);
        vote_all(&mut g, &four, &uc, T0 + 2_000);
        assert_eq!(g.phase_label(), "ended");
        // 结束后仍可聊天
        let chat = g.guess(&pid(2), "下一局再来", T0 + 3_000).unwrap();
        assert_eq!(chat, vec!["@p2：下一局再来".to_string()]);
    }

    #[test]
    fn blind_vote_rule_is_host_only_and_hides_others_votes() {
        let mut g = Undercover::new(7);
        let four = seats(4);
        assert!(!view(&g, &four, "p1").blind_vote, "默认公开实时票型");
        assert!(view(&g, &four, "p1").can_config, "房主在大厅可以改规则");
        assert!(!view(&g, &four, "p2").can_config, "非房主不能改规则");
        let e = g
            .handle(&four, &pid(1), &pid(2), GameAction::SetUndercoverRules { blind_vote: true }, T0)
            .unwrap_err();
        assert_eq!(e.code, "not_host");
        let logs = g
            .handle(&four, &pid(1), &pid(1), GameAction::SetUndercoverRules { blind_vote: true }, T0)
            .unwrap();
        assert!(logs[0].contains("盲投"), "logs: {logs:?}");
        assert!(view(&g, &four, "p2").blind_vote, "所有视图同步当前投票方式");
        let logs = g
            .handle(&four, &pid(1), &pid(1), GameAction::SetUndercoverRules { blind_vote: false }, T0)
            .unwrap();
        assert!(logs[0].contains("公开实时票型"), "logs: {logs:?}");
        assert!(!view(&g, &four, "p2").blind_vote);
        // 再切回盲投并开局：对局中不能再改
        let logs = g
            .handle(&four, &pid(1), &pid(1), GameAction::SetUndercoverRules { blind_vote: true }, T0)
            .unwrap();
        assert!(logs[0].contains("盲投"));
        g.handle(&four, &pid(1), &pid(1), GameAction::Start, T0).unwrap();
        g.tick(&four, T0 + UNDERCOVER_REVEAL_MS);
        describe_all(&mut g, &four, T0 + 1_000);
        let e = g
            .handle(&four, &pid(1), &pid(1), GameAction::SetUndercoverRules { blind_vote: false }, T0 + 1_500)
            .unwrap_err();
        assert_eq!(e.code, "wrong_phase", "对局中不能改投票方式");
        assert_eq!(g.phase(), UndercoverPhase::Voting);
        // 每人只看到自己的票；voted_count 仍在统计真实已投人数
        assert!(g.handle(&four, &pid(1), &pid(1), GameAction::Vote { target: pid(2) }, T0 + 2_000).unwrap().is_empty());
        let v1 = view(&g, &four, "p1");
        assert_eq!(v1.votes.len(), 1);
        assert_eq!(v1.votes[0].target, "p2");
        assert_eq!(v1.voted_count, 1);
        assert!(v1.blind_vote);
        let v2 = view(&g, &four, "p2");
        assert!(v2.votes.is_empty(), "盲投时看不到别人的票");
        assert_eq!(v2.voted_count, 1, "但能看到已投人数");

        // 改票仍只更新本人视图；共享日志也不得泄露投票对象。
        let changed = g.handle(&four, &pid(1), &pid(1), GameAction::Vote { target: pid(3) }, T0 + 2_050).unwrap();
        assert!(changed.is_empty(), "盲投改票不能产生公开日志");
        assert_eq!(view(&g, &four, "p1").votes[0].target, "p3");
        assert!(view(&g, &four, "p2").votes.is_empty());
        assert!(g.handle(&four, &pid(1), &pid(1), GameAction::Vote { target: pid(2) }, T0 + 2_060).unwrap().is_empty());

        g.handle(&four, &pid(1), &pid(2), GameAction::Vote { target: pid(3) }, T0 + 2_100).unwrap();
        let v1 = view(&g, &four, "p1");
        assert_eq!(v1.votes.len(), 1);
        assert_eq!(v1.votes[0].voter, "p1");
        assert_eq!(v1.voted_count, 2);
        let v3 = view(&g, &four, "p3");
        assert!(v3.votes.is_empty());
        assert_eq!(v3.voted_count, 2);

        g.handle(&four, &pid(1), &pid(3), GameAction::Vote { target: pid(2) }, T0 + 2_200).unwrap();
        let logs = g
            .handle(&four, &pid(1), &pid(4), GameAction::Vote { target: pid(2) }, T0 + 2_300)
            .unwrap();
        assert!(logs.iter().any(|l| l.contains("投票结果")), "全部投完才公开计票: {logs:?}");
        let v = view(&g, &four, "p1");
        let lv = v.last_vote.expect("last_vote");
        assert_eq!(lv.votes.len(), 4, "计票后公开全部 4 票");
        assert_eq!(lv.eliminated.as_deref(), Some("p2"), "p2 得 3 票被淘汰");
        assert!(v.votes.is_empty(), "投票阶段结束后当前票清空");
        assert_eq!(v.voted_count, 0);
    }

    #[test]
    fn round_descriptions_are_public_and_cleared_each_round() {
        let (mut g, four) = started(4);
        let uc = g.undercovers[0].clone();
        g.guess(&pid(1), "第一句", T0 + 100).unwrap();
        g.guess(&pid(2), "第二句", T0 + 200).unwrap();
        let v = view(&g, &four, "p4");
        assert_eq!(
            v.round_descriptions,
            vec![
                UnderDescription { player: "p1".into(), text: "第一句".into() },
                UnderDescription { player: "p2".into(), text: "第二句".into() },
            ],
            "所有人的描述都可回顾"
        );
        g.guess(&pid(3), "第三句", T0 + 300).unwrap();
        g.guess(&pid(4), "第四句", T0 + 400).unwrap();
        assert_eq!(view(&g, &four, "p1").round_descriptions.len(), 4, "投票阶段仍保留本轮四条描述");
        // 淘汰一名平民进入第 2 轮：描述回顾清空，只累积新一轮
        let target = four
            .iter()
            .find(|p| **p != uc && p.as_str() != "p1")
            .cloned()
            .unwrap();
        let other = four.iter().find(|p| **p != target).cloned().unwrap();
        for p in &four {
            let t = if *p == target { other.clone() } else { target.clone() };
            g.handle(&four, &pid(1), p, GameAction::Vote { target: t }, T0 + 500).unwrap();
        }
        assert_eq!(g.phase(), UndercoverPhase::Describe, "淘汰平民后继续第 2 轮");
        assert_eq!(g.round, 2);
        let v = view(&g, &four, "p1");
        assert!(v.round_descriptions.is_empty(), "新一轮清空描述回顾");
        g.guess(&pid(1), "新一轮开头", T0 + 600).unwrap();
        let v = view(&g, &four, "p2");
        assert_eq!(v.round_descriptions.len(), 1);
        assert_eq!(v.round_descriptions[0].text, "新一轮开头");
    }
}
