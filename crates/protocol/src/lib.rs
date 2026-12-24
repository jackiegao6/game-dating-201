//! 线协议：浏览器与服务器之间的一层 JSON 契约。
//!
//! 所有 `ClientMsg` 按 `type` 字段区分（snake_case）；游戏动作 `GameAction` 也是同样规则。
//! 服务端下发的 `RoomView` 按玩家裁剪（`view_for`），不包含任何不该看到的敏感字段。

use serde::{Deserialize, Serialize};

pub type PlayerId = String;

/// 房间码长度与字符表：去掉容易混淆的 0 / O / 1 / I / L。
pub const ROOM_CODE_LEN: usize = 6;
pub const ROOM_CODE_ALPHABET: &[u8] = b"23456789ABCDEFGHJKMNPQRSTUVWXYZ";

pub fn is_valid_room_code(s: &str) -> bool {
    s.len() == ROOM_CODE_LEN
        && s.bytes()
            .all(|b| ROOM_CODE_ALPHABET.contains(&b.to_ascii_uppercase()))
}

pub const MAX_NAME_LEN: usize = 16;
pub const MAX_CHAT_LEN: usize = 120;
pub const MAX_GUESS_LEN: usize = 40;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GameKind {
    Gomoku,
    DrawGuess,
}

impl GameKind {
    pub fn title(&self) -> &'static str {
        match self {
            GameKind::Gomoku => "五子棋",
            GameKind::DrawGuess => "你画我猜",
        }
    }
    /// 该游戏房间允许的最大人数（观战不算，五子棋允许观战所以放宽）。
    pub fn max_players(&self) -> usize {
        match self {
            GameKind::Gomoku => 8,
            GameKind::DrawGuess => 8,
        }
    }
    pub fn min_players(&self) -> usize {
        match self {
            GameKind::Gomoku => 2,
            GameKind::DrawGuess => 3,
        }
    }
}

// ---------------------------------------------------------------------------
// 客户端 -> 服务端
// ---------------------------------------------------------------------------

/// 五子棋限时设置：0 表示不限。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
pub struct TimeControl {
    /// 整局总限时（秒），0 = 不限
    #[serde(default)]
    pub total_secs: u32,
    /// 每步限时（秒），0 = 不限
    #[serde(default)]
    pub move_secs: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ClientMsg {
    /// 创建房间并自动进入。`time` 目前只对五子棋生效（不传用默认 10 分钟 / 30 秒）；
    /// `password` 非空则房间加锁（防路人进，公开列表里带锁标记）。
    Create {
        game: GameKind,
        name: String,
        #[serde(default)]
        time: Option<TimeControl>,
        #[serde(default)]
        password: Option<String>,
    },
    /// 加入已有房间；`token` 为之前 `welcome` 下发的重连凭证（凭 token 恢复座位无需密码）。
    Join {
        room: String,
        name: String,
        #[serde(default)]
        token: Option<String>,
        #[serde(default)]
        password: Option<String>,
    },
    /// 拉取公开房间列表（无需先加入房间）。
    ListRooms,
    /// 快速加入：由服务端挑一个可加入的公开房间并进入（`game` 为空表示不限游戏）。
    QuickJoin {
        name: String,
        #[serde(default)]
        game: Option<GameKind>,
    },
    /// 游戏内动作（落子、认输、选词、开始等）。
    Action { action: GameAction },
    /// 你画我猜：画手的高频绘制增量（不进全量快照广播）。
    Draw(DrawEvent),
    /// 房间聊天 / 你画我猜猜词。
    Guess { text: String },
    /// 主动离开房间。
    Leave,
    /// 请求一份发给自己的完整快照（含完整笔画列表）。
    /// 客户端画布自认为可能落后于服务端时使用；不影响其他人，也不会触发广播。
    Sync,
    /// 应用层心跳。
    Ping,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct DrawEvent {
    /// 为 true 表示清空画布（忽略 stroke / undo）。
    #[serde(default)]
    pub clear: bool,
    /// 为 true 表示撤销画手最近的一笔（同一 `sid` 的所有分片一起撤掉）。
    #[serde(default)]
    pub undo: bool,
    #[serde(default)]
    pub stroke: Option<Stroke>,
}

/// 一段连续笔画。坐标为归一化 0..1（相对于画布）。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Stroke {
    pub points: Vec<[f32; 2]>,
    pub color: String,
    pub width: f32,
    /// 笔划分组号：一次按下-拖动-抬起算一笔，分片发送的多个 chunk 共享同一个 `sid`，
    /// 撤销/重绘时按 `sid` 归组。0 表示未分组（旧式单帧笔画）。
    #[serde(default)]
    pub sid: u32,
}

// ---------------------------------------------------------------------------
// 游戏动作
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum GameAction {
    /// 通用：房主开始游戏（你画我猜）或再来一局。
    Start,
    /// 五子棋：落子。
    Place { r: u8, c: u8 },
    /// 五子棋：认输。
    Resign,
    /// 五子棋：房主设置限时（等待开局或一局结束后可改，下一局生效；0 = 不限）。
    SetTimeControl { total_secs: u32, move_secs: u32 },
    /// 五子棋：申请悔棋（需轮到自己、且棋盘上至少有两手；对手同意后撤回最近两手）。
    UndoRequest,
    /// 五子棋：回应悔棋请求；发起人发 `accept = false` 表示取消请求。
    UndoAnswer { accept: bool },
    /// 五子棋：再来一局（双方都发则重开）。
    Rematch,
    /// 你画我猜：画手从候选中选词。
    PickWord { index: u8 },
    /// 你画我猜：房主设置猜词规则（宽松 = 猜词包含答案或反之也算中；精确只认同词与内置别名）。
    /// 仅等待开局或一局结束后可改，下一局生效。
    SetGuessMode { loose: bool },
    /// 你画我猜：画手跳过本轮（可选）。
    SkipRound,
    /// 你画我猜：房主设置每局轮数（0 = 每人画一次，按开局人数定；1–5 = 固定轮数）。
    /// 仅等待开局或一局结束后可改，下一局生效；超出 1–5 的值被钳制到 5。
    SetRounds { rounds: u8 },
}

// ---------------------------------------------------------------------------
// 服务端 -> 客户端
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ServerMsg {
    /// 建立/恢复会话成功。`token` 只发给本人，用于断线重连。
    Welcome {
        room: String,
        player_id: PlayerId,
        token: String,
        resumed: bool,
    },
    /// 房间全量快照（已按收件人裁剪）。
    RoomState { state: RoomView },
    /// 你画我猜画手增量广播（发给画手以外的在线玩家）。
    Draw { event: DrawEvent },
    /// 公开房间列表（响应 `list_rooms`）。
    RoomList { rooms: Vec<RoomSummary> },
    /// 一次性提示（toast），不进日志。
    Notice { text: String },
    Error { code: String, message: String },
    Pong,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PlayerView {
    pub id: PlayerId,
    pub name: String,
    pub online: bool,
    pub is_host: bool,
}

/// 公开房间列表里的一行摘要。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RoomSummary {
    pub room: String,
    pub game_kind: GameKind,
    pub host: String,
    pub players: usize,
    pub max_players: usize,
    /// waiting（等人/等待开始）| playing（进行中）| ended（一局结束）
    pub phase: String,
    pub locked: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LogEntry {
    pub ts: u64,
    pub text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RoomView {
    pub room: String,
    pub host: PlayerId,
    pub you: PlayerId,
    pub players: Vec<PlayerView>,
    pub game_kind: GameKind,
    pub game: GameView,
    /// 最近的事件日志（服务端截断到 40 条）。
    pub log: Vec<LogEntry>,
    /// 服务端当前时间（毫秒），前端据此估算倒计时，避免依赖本机时钟。
    pub now_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum GameView {
    Gomoku(GomokuView),
    DrawGuess(DrawGuessView),
}

// ------------------------------- 五子棋 -------------------------------------

pub const GOMOKU_SIZE: u8 = 15;
pub const GOMOKU_CELLS: usize = 225;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GomokuPhase {
    /// 等待足够玩家（至少 2 人）。
    Waiting,
    Playing,
    Won { winner: PlayerId, line: Vec<u8> },
    Draw,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GomokuView {
    /// 长度 225 的一维棋盘：0 空、1 黑、2 白。
    pub board: Vec<u8>,
    /// 当前该谁走：1 黑、2 白；非对局中为 0。
    pub turn: u8,
    pub phase: GomokuPhase,
    /// 你的棋子颜色（1 黑、2 白、0 观战）。
    pub your_stone: u8,
    pub last_move: Option<u8>,
    /// 已点"再来一局"的玩家。
    pub rematch: Vec<PlayerId>,
    /// 黑方 / 白方玩家 id。
    pub black: Option<PlayerId>,
    pub white: Option<PlayerId>,
    pub can_place: bool,
    /// 对局结束后的说明文字（如 "黑方五连"）。
    pub result_text: Option<String>,
    /// 待回应的悔棋请求发起人；没有请求时为 None。
    pub undo_request: Option<PlayerId>,
    /// 当前限时设置（秒，0 = 不限）。
    pub total_secs: u32,
    pub move_secs: u32,
    /// 整局总限时截止时间（服务端毫秒时间戳；0 = 无总限时或对局未开始/已结束）。
    pub total_deadline_ms: u64,
    /// 当前这一步的截止时间（服务端毫秒时间戳；0 = 无每步限时）。
    pub move_deadline_ms: u64,
    /// 悔棋等待回应期间计时暂停（前端据此冻结倒计时显示）。
    pub time_paused: bool,
}

// ------------------------------- 你画我猜 -----------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DgPhase {
    Lobby,
    Choosing,
    Drawing,
    Reveal,
    Finished,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScoreEntry {
    pub player: PlayerId,
    pub score: u32,
}

/// 公布阶段的本轮得分明细（每人一行）。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RoundScore {
    pub player: PlayerId,
    /// 本轮获得的分数（未猜中且不是画手为 0）
    pub gained: u32,
    /// 猜中顺序（从 1 开始；画手与未猜中者为 None）
    pub guess_order: Option<u32>,
    pub is_drawer: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GuessItem {
    pub player: PlayerId,
    /// 猜中后内容隐藏为 None（仅出题者与已猜中者可见原文）。
    pub text: Option<String>,
    pub correct: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DrawGuessView {
    pub phase: DgPhase,
    pub round: u32,
    /// 本局总轮数（对局中为开局时锁定的值；Lobby 里为按当前设置与人数估算的值）。
    pub max_rounds: u32,
    /// 轮数设置：0 = 每人画一次（按开局人数定轮数），1–5 = 固定轮数。
    pub rounds_setting: u8,
    pub drawer: Option<PlayerId>,
    /// 仅画手（Choosing 后）与 Reveal / Finished 阶段可见。
    pub word: Option<String>,
    /// 猜者看到的字数提示。
    pub word_len: Option<usize>,
    /// 仅画手在 Choosing 阶段可见的候选词。
    pub candidates: Option<Vec<String>>,
    pub strokes: Vec<Stroke>,
    /// 笔画版本号：每次笔画变化（落笔 / 撤销 / 清空 / 换轮 / 开新局）递增。
    pub strokes_rev: u64,
    /// 本快照里的 `strokes` 是否完整：false 表示轻量快照（保留本地已同步的画布），
    /// 仅加入 / 重连 / 换轮 / 主动 `Sync` / 被回滚时下发完整笔画。
    pub strokes_complete: bool,
    /// 当前阶段截止时间（服务端毫秒时间戳），0 表示无时限。
    pub deadline_ms: u64,
    pub scores: Vec<ScoreEntry>,
    /// 本轮已猜中的玩家。
    pub guessed: Vec<PlayerId>,
    pub guesses: Vec<GuessItem>,
    pub you_are_drawer: bool,
    pub you_guessed: bool,
    /// 你是否计分参与者（非中途加入者 / 已离开者）。
    pub you_are_player: bool,
    pub can_start: bool,
    pub can_pick: bool,
    /// 本局最终排名（Finished 阶段按分数降序）。
    pub ranking: Vec<ScoreEntry>,
    /// 本局猜词规则是否宽松（包含答案也算）。
    pub loose_matching: bool,
    /// 本轮是否启用首字提示（两字词不提示；由服务端按答案字数决定）。
    pub hint_enabled: bool,
    /// 提示已触发时揭示的答案首字（未触发为 None）。
    pub hint_first_char: Option<String>,
    /// 本轮猜者人数（用于「已猜中 x / y」）。
    pub guesser_total: u32,
    /// 公布阶段（Reveal）的本轮得分明细；其他阶段为空。
    pub round_scores: Vec<RoundScore>,
}

// ---------------------------------------------------------------------------
// 工具函数
// ---------------------------------------------------------------------------

/// 房间码规范化：去空白、转大写。
pub fn normalize_room_code(input: &str) -> String {
    input.trim().to_ascii_uppercase()
}

/// 昵称清洗：去首尾空白，截断到 MAX_NAME_LEN 个字符。
pub fn sanitize_name(input: &str) -> Option<String> {
    let s: String = input.trim().chars().filter(|c| !c.is_control()).take(MAX_NAME_LEN).collect();
    if s.is_empty() {
        None
    } else {
        Some(s)
    }
}
