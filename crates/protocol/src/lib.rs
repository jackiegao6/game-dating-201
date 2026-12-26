//! 线协议：浏览器与服务器之间的一层 JSON 契约。
//!
//! 所有 `ClientMsg` 按 `type` 字段区分（snake_case）；游戏动作 `GameAction` 也是同样规则。
//! 服务端下发的 `RoomView` 按玩家裁剪（`view_for`），不包含任何不该看到的敏感字段。

use serde::{Deserialize, Serialize};

mod catalog;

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
    Tank,
    Undercover,
    Fighter,
}

impl GameKind {
    pub const ALL: [Self; 5] = [Self::Gomoku, Self::DrawGuess, Self::Tank, Self::Undercover, Self::Fighter];

    pub fn title(&self) -> &'static str { catalog::metadata(*self).title }
    /// Seats include spectators; active capacity does not.
    pub fn max_players(&self) -> usize { catalog::metadata(*self).max_players }
    pub fn min_players(&self) -> usize { catalog::metadata(*self).min_players }
    pub fn max_active_players(&self) -> usize { catalog::metadata(*self).max_active_players }
    pub fn party_order(&self) -> u8 { catalog::metadata(*self).party_order }
    pub fn party_eligible(&self, players: usize) -> bool {
        players >= self.min_players() && players <= self.max_active_players()
    }
}

/// Metadata revision, independent from individual gameplay/wire capability versions.
pub const GAME_CONFIG_VERSION: u32 = 1;
pub const FIGHTER_RULES_VERSION: u32 = 4;
pub const GOMOKU_DEFAULT_TOTAL_SECS: u32 = 600;
pub const GOMOKU_DEFAULT_MOVE_SECS: u32 = 30;
pub const GOMOKU_MAX_TOTAL_SECS: u32 = 14400;
pub const GOMOKU_MAX_MOVE_SECS: u32 = 600;
pub const DRAW_GUESS_DEFAULT_ROUNDS: u8 = 3;
pub const DRAW_GUESS_MAX_ROUNDS: u8 = 5;
pub const FIGHTER_DEFAULT_SECS: u32 = 90;
pub const FIGHTER_MIN_SECS: u32 = 30;
pub const FIGHTER_MAX_SECS: u32 = 180;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GameConfiguration {
    pub version: u32,
    pub games: Vec<GameCatalogEntry>,
    pub fighter_arenas: Vec<FighterArenaInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GameCatalogEntry {
    pub kind: GameKind,
    pub title: String,
    pub min_players: usize,
    pub max_players: usize,
    pub max_active_players: usize,
    pub party_order: u8,
    pub description: String,
    pub profile_rate: String,
    pub profile_icon: String,
    pub rules_version: u32,
    /// Zero means the game predates the capabilities endpoint.
    pub min_runtime_version: u32,
    pub create_time: Option<TimeControl>,
    pub rules: Vec<GameRuleSpec>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GameRuleChoice {
    /// Stable HTML select value; wire_value is the canonical value in GameView/Action.
    pub value: String,
    pub wire_value: String,
    pub label: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RuleCurrentFormat { None, Seconds, KillTarget }

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RuleVisibility {
    pub view_field: String,
    pub equals: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RuleBinding {
    pub action_field: String,
    pub view_field: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GameRuleSpec {
    pub id: String,
    pub label: String,
    pub hint: String,
    pub view_field: String,
    pub default_value: String,
    pub require_present: bool,
    pub when: Option<RuleVisibility>,
    pub current_format: RuleCurrentFormat,
    pub choices: Vec<GameRuleChoice>,
    /// A typed action prototype. Bindings replace only its declared payload fields.
    pub action: GameAction,
    pub bindings: Vec<RuleBinding>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FighterArenaInfo {
    pub id: FighterArena,
    pub title: String,
    pub rule: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GameCapability {
    pub game: GameKind,
    pub rules_version: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ServerCapabilities {
    pub games: Vec<GameKind>,
    pub fighter_rules: u32,
    #[serde(default)]
    pub party: bool,
    #[serde(default)]
    pub catalog_version: u32,
    #[serde(default)]
    pub game_versions: Vec<GameCapability>,
}

pub fn game_configuration() -> GameConfiguration { catalog::configuration() }
pub fn server_capabilities() -> ServerCapabilities { catalog::capabilities() }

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
        /// Optional room-level ready gate; older clients keep quick-start behavior.
        #[serde(default)]
        wait_ready: bool,
        #[serde(default)]
        password: Option<String>,
        /// 用户身份凭证（`logged_in` / `welcome` 返回的 token）。不带时服务端按昵称自动查找或创建用户。
        #[serde(default)]
        user_token: Option<String>,
    },
    /// 加入已有房间；`token` 为之前 `welcome` 下发的重连凭证（凭 token 恢复座位无需密码）。
    Join {
        room: String,
        name: String,
        #[serde(default)]
        token: Option<String>,
        #[serde(default)]
        password: Option<String>,
        #[serde(default)]
        user_token: Option<String>,
    },
    /// 登录 / 注册（无密码）：`token` 优先（浏览器缓存的凭证），否则按 `nickname` 查找或创建。
    /// 昵称全局唯一：同名再登录会回到同一个用户（共用积分）。
    Login {
        #[serde(default)]
        nickname: Option<String>,
        #[serde(default)]
        token: Option<String>,
        /// 已保护账号的 PIN；只用于登录，不在视图中回传。
        #[serde(default)]
        pin: Option<String>,
    },
    /// 仅大厅可用；持有账户 token，已有 PIN 时需输入当前 PIN。
    SetAccountPin { token: String, #[serde(default)] current_pin: Option<String>, #[serde(default)] new_pin: Option<String>, disable: bool },
    /// 拉取公开房间列表（无需先加入房间）。
    ListRooms {
        #[serde(default)]
        game: Option<GameKind>,
    },
    /// 拉取最近战绩（无需先加入房间）。
    ListMatches,
    /// 拉取积分榜（全服累计积分前 N 名，无需先加入房间）。
    ListLeaderboard,
    /// 拉取某个昵称的最近战绩（首页点击玩家）。
    ListPlayerMatches {
        nickname: String,
        #[serde(default)]
        game: Option<GameKind>,
        #[serde(default)]
        page: u32,
    },
    /// 快速加入：由服务端挑一个可加入的公开房间并进入（`game` 为空表示不限游戏）。
    QuickJoin {
        name: String,
        #[serde(default)]
        game: Option<GameKind>,
        #[serde(default)]
        user_token: Option<String>,
    },
    /// 游戏内动作（落子、认输、选词、开始等）。
    Action { action: GameAction },
    /// Set the caller's own preparation state (idempotent).
    Ready { ready: bool },
    /// 房主在等待或结算期间切换游戏；from 防止过时的操作误切当前游戏。
    SwitchGame { from: GameKind, game: GameKind },
    /// Room-level multi-game tournament. Empty route chooses all eligible games.
    StartParty { #[serde(default)] games: Vec<GameKind> },
    PartyNext,
    EndParty,
    /// 等待/结算时房主可移交给在线玩家。
    TransferHost { target: PlayerId },
    /// 等待/结算时释放离线席位，不封禁该用户。
    RemoveOffline { target: PlayerId },
    /// 等待/结算时修改房间准备规则，变更时重新准备。
    SetReadyGate { wait_ready: bool },
    /// 等待/结算时设置房主断线后的移交宽限期（秒）。
    SetHostGrace { secs: u64 },
    /// 你画我猜：画手的高频绘制增量（不进全量快照广播）。
    Draw(DrawEvent),
    /// 房间聊天 / 你画我猜猜词。
    Guess { text: String },
    /// 坦克大战：输入状态（方向 + 是否按住开火）。只更新本玩家坦克意图，不广播全量。
    TankInput {
        #[serde(default)]
        dir: Option<u8>,
        #[serde(default)]
        fire: bool,
    },
    /// 格斗输入状态，服务器权威判定动作与命中。
    FighterInput { input: FighterInput },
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
    /// 你画我猜：房主设置词库难度（简单 = 两字词；标准 = 全部；进阶 = 三字/四字）。
    /// 仅等待开局或一局结束后可改，下一局生效。
    SetWordLevel { level: WordLevel },
    /// 坦克大战：房主设置规则（模式 / 击杀目标 / 地图）。仅等待开局或一局结束后可改，下一局生效。
    /// `kill_target` 钳制到 1–20（仅 `kills` 模式生效）；`map` 0 = 随机，1–3 = 固定地图，越界视为随机。
    SetTankRules { mode: TankMode, kill_target: u8, map: u8 },
    /// 谁是卧底：投给一名仍在场的玩家（不能投自己；投票阶段内可改票，所有人投完立即结算）。
    Vote { target: PlayerId },
    /// 谁是卧底：房主设置投票方式（`blind_vote = true` 先盲投，全部投完后在结算时统一亮票）。
    /// 仅等待开局或一局结束后可改，下一局生效。
    SetUndercoverRules { blind_vote: bool },
    /// 谁是卧底：房主是否开启平票时一次加赛。
    SetUndercoverRunoff { enabled: bool },
    SetFighterRules { secs: u32 },
    SelectFighter { style: FighterStyle },
    SetFighterMode { mode: FighterMode, team_pattern: u8 },
    SetFighterArena { arena: FighterArena },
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
        /// 与本座位绑定的用户资料（含累计积分）。
        #[serde(default)]
        user: Option<UserProfile>,
        /// 用户身份凭证：客户端存到 localStorage 用于下次自动登录。
        #[serde(default)]
        user_token: Option<String>,
    },
    /// 登录 / 注册成功（响应 `login`）。
    LoggedIn { user: UserProfile, token: String },
    /// PIN 变更成功；旧账户凭证失效，只向发起者回传新凭证。
    AccountPinChanged { user: UserProfile, token: String },
    /// 最近战绩（响应 `list_matches`，最新的在前）。
    MatchList { matches: Vec<MatchRecord> },
    /// 积分榜（响应 `list_leaderboard`，积分高的在前，只含有积分的用户）。
    Leaderboard { entries: Vec<LeaderboardEntry> },
    /// 某个昵称的最近战绩（响应 `list_player_matches`，最新的在前）。
    PlayerMatches {
        nickname: String,
        matches: Vec<MatchRecord>,
        #[serde(default)]
        profile: Option<PlayerArchiveProfile>,
        #[serde(default)]
        results: Vec<PersonalMatchResult>,
        #[serde(default)]
        game: Option<GameKind>,
        #[serde(default)]
        page: u32,
        #[serde(default)]
        has_more: bool,
    },
    /// 房间全量快照（已按收件人裁剪）。
    RoomState { state: RoomView },
    /// 你画我猜画手增量广播（发给画手以外的在线玩家）。
    Draw { event: DrawEvent },
    /// 坦克大战实时帧（约 30Hz），发给房间内所有在线连接（含观战/已淘汰）。
    TankTick { tick: TankTick },
    FighterTick { tick: FighterTick },
    /// 公开房间列表（响应 `list_rooms`）。
    RoomList {
        rooms: Vec<RoomSummary>,
        #[serde(default)]
        game: Option<GameKind>,
    },
    /// 一次性提示（toast），不进日志。
    Notice { text: String },
    Error { code: String, message: String },
    Pong {
        /// Optional global server diagnostics; legacy binaries only return {type:"pong"}.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        performance: Option<RealtimePerformance>,
    },
}

/// Default realtime cadence: two authority steps per network snapshot.
pub const REALTIME_SIM_HZ: u32 = 60;
pub const REALTIME_SYNC_HZ: u32 = 30;

/// A bounded recent window of the realtime scheduler, not network RTT.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RealtimePerformance {
    pub window_ms: u32,
    pub tick_hz: f64,
    #[serde(default)] pub simulation_target_hz: u32,
    #[serde(default)] pub sync_target_hz: u32,
    #[serde(default)] pub sync_hz: f64,
    #[serde(default)] pub simulation_steps: u64,
    pub tick_avg_ms: f64,
    pub tick_p95_ms: f64,
    pub tick_max_ms: f64,
    pub lock_wait_avg_ms: f64,
    pub over_budget_ticks: u32,
    pub rooms_scanned: usize,
    pub active_rooms: usize,
    pub encoded_frames: u64,
    pub frame_recipients: u64,
    pub encode_avg_ms: f64,
    pub slow_disconnects: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PlayerView {
    pub id: PlayerId,
    pub name: String,
    pub online: bool,
    pub is_host: bool,
    /// None for spectators or while the game is in progress.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ready: Option<bool>,
    /// 该玩家在所有游戏共用的累计积分（实时取自用户账户）。
    #[serde(default)]
    pub points: i64,
}

/// 用户公开资料（登录与 `welcome` 下发）。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UserProfile {
    pub id: String,
    pub nickname: String,
    /// 所有游戏共用的累计积分。
    pub points: i64,
    #[serde(default)]
    pub pin_enabled: bool,
}

/// 战绩里一名玩家本局获得的积分。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MatchPoint {
    pub name: String,
    pub points: i64,
}

/// 积分榜上的一行（全服累计积分）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LeaderboardEntry {
    pub nickname: String,
    pub points: i64,
}

/// 一局结束后的战绩记录（SQLite 原子结算，首页「最近战绩」展示）。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MatchRecord {
    /// 对局结束时间（服务端毫秒时间戳）。
    pub ts: u64,
    pub game: GameKind,
    pub room: String,
    /// 参战玩家昵称（按参战顺序）。
    pub players: Vec<String>,
    /// 胜者昵称；平局或阵营赛（谁是卧底）为 None。
    pub winner: Option<String>,
    /// 阵营赛的获胜方说明（如「平民阵营」「卧底阵营」）；个人赛 / 平局为 None。
    #[serde(default)]
    pub winner_label: Option<String>,
    /// 每位参战者本局获得的积分。
    #[serde(default)]
    pub points: Vec<MatchPoint>,
    /// 结果说明（如「黑方五连获胜」）。
    #[serde(default)]
    pub detail: Option<String>,
}

/// 个人档案统一的结果分类；画猜 Win 表示第一名（含并列第一），
/// 历史缺少足够证据则 Unknown，不将它当负局或平局。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PersonalOutcome { Win, Loss, Draw, Unknown }

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PersonalMatchResult {
    pub game: GameKind,
    pub outcome: PersonalOutcome,
    pub points: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PlayerGameStats {
    pub game: GameKind,
    pub played: u64,
    pub wins: u64,
    pub losses: u64,
    pub draws: u64,
    pub unknown: u64,
    pub recorded_points: i64,
    pub missing_points: u64,
}

/// 只含公开档案信息，不包括内部账户 id、登录 token 或任何局内秘密。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PlayerArchiveProfile {
    pub nickname: String,
    pub account_points: Option<i64>,
    pub games: Vec<PlayerGameStats>,
    pub recent_form: Vec<PersonalMatchResult>,
}

/// 公开房间列表里的一行摘要。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RoomSummary {
    pub room: String,
    pub game_kind: GameKind,
    pub host: String,
    pub players: usize,
    #[serde(default)]
    pub online_players: usize,
    pub max_players: usize,
    #[serde(default)]
    pub readiness: ReadinessView,
    /// waiting（等人/等待开始）| playing（进行中）| ended（一局结束）
    pub phase: String,
    pub locked: bool,
    #[serde(default)] pub party_active: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LogEntry {
    pub ts: u64,
    pub text: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ReadinessView {
    pub enforced: bool,
    pub open: bool,
    pub ready_count: usize,
    pub required: usize,
    pub minimum: usize,
    pub all_ready: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SwitchGameOption {
    pub game_kind: GameKind,
    pub min_players: usize,
    pub max_players: usize,
}

pub const PARTY_BREAK_MS: u64 = 10_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PartyPhase { Active, Between, Finished, Cancelled }

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PartyScore {
    pub player: PlayerId,
    pub name: String,
    pub total: u32,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PartyAward {
    pub player: PlayerId,
    pub points: u32,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PartyRound {
    pub game: GameKind,
    pub awards: Vec<PartyAward>,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PartyView {
    pub phase: PartyPhase,
    pub games: Vec<GameKind>,
    /// Zero-based current station. On finish it stays at the last station.
    pub station: usize,
    pub scores: Vec<PartyScore>,
    pub rounds: Vec<PartyRound>,
    pub next_at_ms: u64,
    pub champions: Vec<PlayerId>,
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RoomView {
    pub room: String,
    pub host: PlayerId,
    pub you: PlayerId,
    pub players: Vec<PlayerView>,
    #[serde(default)]
    pub party_supported: bool,
    #[serde(default)]
    pub party_plan: Vec<GameKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub party: Option<PartyView>,
    #[serde(default)]
    pub readiness: ReadinessView,
    /// 非房主、对局进行中为空。人数超限的选项由客户端禁用，服务端仍检查。
    #[serde(default)]
    pub switch_games: Vec<SwitchGameOption>,
    #[serde(default)]
    pub can_manage_room: bool,
    #[serde(default)]
    pub host_grace_secs: u64,
    #[serde(default)]
    pub host_grace_max_secs: u64,
    /// 数据库暂不可用时，保留真实累计积分并明确告知结算待同步。
    #[serde(default)]
    pub settlement_pending: bool,
    /// 本局结算时补全已离场玩家的昵称，进行中为空。
    #[serde(default)]
    pub replay_names: Vec<ReplayName>,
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
    Tank(TankView),
    Undercover(UndercoverView),
    Fighter(FighterView),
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
    /// 是否等待明确开局（全员准备或同房间切换后的手动开局）。
    #[serde(default)]
    pub manual_start: bool,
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
/// 选词、作画与公布阶段时长（毫秒）：与客户端倒计时共用。
pub const DRAW_GUESS_PICK_MS: u64 = 15_000;
pub const DRAW_GUESS_DRAW_MS: u64 = 90_000;
pub const DRAW_GUESS_REVEAL_MS: u64 = 5_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DgPhase {
    Lobby,
    Choosing,
    Drawing,
    Reveal,
    Finished,
}

/// 你画我猜词库难度：简单只抽两字词；标准（默认）用全部词库；进阶只抽三字 / 四字词。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WordLevel {
    Simple,
    #[default]
    Mixed,
    Hard,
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
    /// 词库难度（simple / mixed / hard）。
    pub word_level: WordLevel,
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

// ------------------------------- 坦克大战 -----------------------------------

/// 坦克大战地图宽（格）与高（格）；一格在世界坐标里是 1.0。
pub const TANK_COLS: u8 = 20;
pub const TANK_ROWS: u8 = 15;
/// 每人初始命数。
pub const TANK_LIVES: u8 = 3;
/// 房间最大人数（全部参战；中途加入者本局为观战，下一局参战）。
pub const TANK_MAX_PLAYERS: usize = 4;
/// 坦克大战单局限时（毫秒）：到点按剩余命数、再按击毁数判胜。
pub const TANK_ROUND_MS: u64 = 180_000;
/// 坦克大战「先到 N 杀」模式的默认目标与上限（下限 1）。
pub const TANK_KILL_TARGET_DEFAULT: u8 = 5;
pub const TANK_KILL_TARGET_MAX: u8 = 20;
/// 地图张数（`map_setting`：0 = 随机，1..=TANK_MAPS 为固定地图）。
pub const TANK_MAPS: u8 = 3;

/// 坦克大战胜负模式。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TankMode {
    /// 每人 3 条命，掉光淘汰，最后存活获胜（默认）。
    #[default]
    Elimination,
    /// 无限重生，先到 N杀的坦克获胜。
    Kills,
}
/// 方向编码：0 上 / 1 右 / 2 下 / 3 左。
pub const TANK_DIR_UP: u8 = 0;
pub const TANK_DIR_RIGHT: u8 = 1;
pub const TANK_DIR_DOWN: u8 = 2;
pub const TANK_DIR_LEFT: u8 = 3;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TankPhase {
    Lobby,
    Playing,
    Finished,
}

/// 一名参战坦克的当前状态（全量视图与实时帧共用）。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TankEntity {
    pub player: PlayerId,
    pub x: f32,
    pub y: f32,
    pub dir: u8,
    /// 剩余命数（含当前这一条）；0 = 已淘汰。
    pub lives: u8,
    /// 击毁次数（每打掉对手一条命 +1）。
    pub kills: u32,
    /// 当前是否在场（被击毁后等待重生时为 false；淘汰后恒为 false）。
    pub alive: bool,
    /// 出生/重生保护中（此期间敌方炮弹穿过，不受伤）。
    pub invulnerable: bool,
    /// 重生倒计时截止时间（服务端毫秒时间戳）；0 表示没有在等重生。
    pub respawn_at_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BulletEntity {
    pub id: u32,
    pub owner: PlayerId,
    pub x: f32,
    pub y: f32,
    pub dir: u8,
}

/// 实时帧：位置、命数、炮弹，以及本帧变化的地图格与爆炸点。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TankTick {
    pub seq: u32,
    pub now_ms: u64,
    pub tanks: Vec<TankEntity>,
    pub bullets: Vec<BulletEntity>,
    /// 本帧新被打碎的砖墙格下标（`y * TANK_COLS + x`）。
    pub broken: Vec<u16>,
    /// 本帧爆炸/命中位置（格坐标，x/y），前端画粒子用。
    pub blasts: Vec<[f32; 2]>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TankView {
    pub phase: TankPhase,
    /// 地图 `TANK_COLS × TANK_ROWS`，0 空 / 1 砖墙 / 2 钢墙；Lobby 时是下一局的预览图。
    pub map: Vec<u8>,
    pub tanks: Vec<TankEntity>,
    pub bullets: Vec<BulletEntity>,
    /// 对局总限时截止时间（服务端毫秒时间戳，0 = 未开始/已结束）。
    pub deadline_ms: u64,
    pub winner: Option<PlayerId>,
    pub result_text: Option<String>,
    pub can_start: bool,
    /// 你是否是本局参战者。
    pub you_are_player: bool,
    /// 对局模式（elimination = 每人 3 条命淘汰；kills = 先到 N 杀）。
    pub mode: TankMode,
    /// `kills` 模式的击杀目标数。
    pub kill_target: u8,
    /// 地图设置：0 = 随机，1–3 = 固定地图。
    pub map_setting: u8,
    /// 当前玩家是否可以修改规则（房主，且处于大厅 / 结算阶段）。
    pub can_config: bool,
    /// 当前帧序号。
    pub seq: u32,
}

// ------------------------------- 纸上擂台 -------------------------------------
pub const FIGHTER_MAX_PLAYERS: usize = 4;
pub const FIGHTER_WIDTH: u32 = 1000;
pub const FIGHTER_HEIGHT: u32 = 420;
pub const FIGHTER_HP: u32 = 100;
pub const FIGHTER_DASH_COOLDOWN_MS: u64 = 700;
pub const FIGHTER_DODGE_COOLDOWN_MS: u64 = 1200;
pub const FIGHTER_BAMBOO_PAD_LEFT: u32 = 250;
pub const FIGHTER_BAMBOO_PAD_RIGHT: u32 = 750;
pub const FIGHTER_BAMBOO_PAD_RADIUS: u32 = 65;
pub const FIGHTER_RAIN_PUDDLE_LEFT: u32 = 290;
pub const FIGHTER_RAIN_PUDDLE_RIGHT: u32 = 710;
pub const FIGHTER_RAIN_PUDDLE_RADIUS: u32 = 85;
pub const FIGHTER_WIND_FLIP_MS: u64 = 6000;

#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize)]
pub struct FighterInput {
    #[serde(default)] pub left: bool,
    #[serde(default)] pub right: bool,
    #[serde(default)] pub jump: bool,
    #[serde(default)] pub punch: bool,
    #[serde(default)] pub kick: bool,
    #[serde(default)] pub guard: bool,
    #[serde(default)] pub special: bool,
    #[serde(default)] pub dash: bool,
    #[serde(default)] pub dodge: bool,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FighterPhase { Lobby, Playing, Finished }
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FighterMode { Solo, Teams }
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FighterArena { Dojo, Bamboo, Rain, Rooftop }
impl FighterArena {
    pub fn title(self) -> &'static str {
        match self { Self::Dojo => "纸绘道场", Self::Bamboo => "竹林弹台", Self::Rain => "雨夜石桥", Self::Rooftop => "风起屋顶" }
    }
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FighterTeam { Crimson, Indigo }
impl FighterTeam {
    pub fn title(self) -> &'static str {
        match self { Self::Crimson => "朱砂队", Self::Indigo => "青墨队" }
    }
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FighterPose { Idle, Walk, Jump, Punch, Kick, AirPunch, AirKick, Dash, Dodge, Guard, Special, Hit, Ko }
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FighterStyle { Vermilion, Azure, Bamboo, Violet }
impl FighterStyle {
    pub const ALL: [Self; 4] = [Self::Vermilion, Self::Azure, Self::Bamboo, Self::Violet];
}
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FighterSelection {
    pub player: PlayerId,
    pub style: FighterStyle,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub team: Option<FighterTeam>,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FighterEntity {
    pub player: PlayerId,
    pub style: FighterStyle,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub team: Option<FighterTeam>,
    pub x: f32,
    pub y: f32,
    pub facing: i8,
    pub hp: u32,
    pub energy: u32,
    pub pose: FighterPose,
    pub combo: u32,
    pub action_progress: f32,
    pub windup: bool,
    #[serde(default)] pub dash_ready_at_ms: u64,
    #[serde(default)] pub dodge_ready_at_ms: u64,
    #[serde(default)] pub evading: bool,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FighterHit {
    pub attacker: PlayerId,
    pub target: PlayerId,
    pub style: FighterStyle,
    pub damage: u32,
    pub x: f32,
    pub y: f32,
    pub blocked: bool,
    pub special: bool,
    #[serde(default)] pub evaded: bool,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FighterTick {
    pub seq: u32,
    pub now_ms: u64,
    #[serde(default)] pub wind: i8,
    pub fighters: Vec<FighterEntity>,
    pub hits: Vec<FighterHit>,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FighterView {
    pub phase: FighterPhase,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub arena: Option<FighterArena>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub round_arena: Option<FighterArena>,
    #[serde(default)] pub wind: i8,
    // Optional on the wire for compatibility with the previous server release.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<FighterMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub round_mode: Option<FighterMode>,
    #[serde(default)]
    pub team_pattern: u8,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub winning_team: Option<FighterTeam>,
    pub selections: Vec<FighterSelection>,
    pub fighters: Vec<FighterEntity>,
    pub deadline_ms: u64,
    pub winner: Option<PlayerId>,
    pub result_text: Option<String>,
    pub can_start: bool,
    pub can_config: bool,
    pub you_are_player: bool,
    pub secs: u32,
    pub seq: u32,
}

// ------------------------------- 谁是卧底 -----------------------------------

/// 谁是卧底房间人数上下限（全部为参战者；中途加入者本局观战，下一局参与）。
pub const UNDERCOVER_MIN_PLAYERS: usize = 4;
pub const UNDERCOVER_MAX_PLAYERS: usize = 8;
/// 开局看词阶段的时长（毫秒）：先让所有人看清自己的词，再开始描述。
pub const UNDERCOVER_REVEAL_MS: u64 = 6_000;
/// 描述阶段每名玩家轮流发言的时限（毫秒）。
pub const UNDERCOVER_DESCRIBE_MS: u64 = 25_000;
/// 投票阶段时限（毫秒）。
pub const UNDERCOVER_VOTE_MS: u64 = 25_000;
pub const UNDERCOVER_RUNOFF_MS: u64 = 15_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UndercoverPhase {
    /// 等人、等待房主开始。
    Lobby,
    /// 看词阶段：所有人拿到词并记住自己的词（不能发言/投票），到点自动进入第 1 轮描述。
    Reveal,
    /// 描述阶段：存活玩家按顺序轮流用一句话描述自己的词。
    Describe,
    /// 投票阶段：存活玩家各投一票，全部投完或超时后结算。
    Voting,
    /// 本局结束（阵营已分胜负）。
    Finished,
}

/// 玩家身份：平民拿到同一个词，卧底拿到相近的另一个词。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UndercoverRole {
    Civilian,
    Undercover,
}

impl UndercoverRole {
    pub fn label(&self) -> &'static str {
        match self {
            UndercoverRole::Civilian => "平民",
            UndercoverRole::Undercover => "卧底",
        }
    }
}

/// 获胜阵营。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UndercoverTeam {
    Civilians,
    Undercover,
}

impl UndercoverTeam {
    pub fn label(&self) -> &'static str {
        match self {
            UndercoverTeam::Civilians => "平民阵营",
            UndercoverTeam::Undercover => "卧底阵营",
        }
    }
}

/// 一张投票（当前阶段为已投记录，结算后存于 `last_vote.votes`）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UnderVote {
    pub voter: PlayerId,
    pub target: PlayerId,
}

/// 最近一次投票的结果（下一轮投票开始时被新的结果替换）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UnderVoteResult {
    pub round: u32,
    #[serde(default)]
    pub runoff: bool,
    /// 被淘汰的玩家；平票 / 无人投票时为 None。
    pub eliminated: Option<PlayerId>,
    /// 被淘汰者的身份（淘汰时公开）；未淘汰为 None。
    pub role: Option<UndercoverRole>,
    /// 是否平票（含无人投票）导致本轮无人淘汰。
    pub tie: bool,
    /// 本次计票用到的全部投票（超时未投者不在其中）。
    pub votes: Vec<UnderVote>,
}

/// 本轮的一条描述（投票阶段用于回顾每个人说过什么）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UnderDescription {
    pub player: PlayerId,
    pub text: String,
}

/// 结算阶段公开的一名玩家身份。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UnderRoleView {
    pub player: PlayerId,
    pub role: UndercoverRole,
    /// 结束时是否仍存活（被淘汰或中途离开为 false）。
    pub alive: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReplayName {
    pub player: PlayerId,
    pub name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UnderReplayRole {
    pub player: PlayerId,
    pub role: UndercoverRole,
    pub alive: bool,
    pub left: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UnderRoundReplay {
    pub round: u32,
    pub descriptions: Vec<UnderDescription>,
    pub skipped: Vec<PlayerId>,
    pub attempts: Vec<UnderVoteResult>,
    pub completed: bool,
}

/// 完整复盘只在本局结束后下发，不在游戏进行中泄露词或角色。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UnderReplay {
    pub civilian_word: String,
    pub undercover_word: String,
    pub roles: Vec<UnderReplayRole>,
    pub rounds: Vec<UnderRoundReplay>,
    pub omitted_rounds: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UndercoverView {
    pub phase: UndercoverPhase,
    /// 当前轮次（从 1 开始；Lobby 为 0）。
    pub round: u32,
    /// 本局参赛者（按加入房间顺序；Lobby 阶段为空）。
    pub participants: Vec<PlayerId>,
    /// 仍在场的参赛者（按参赛顺序）。
    pub alive: Vec<PlayerId>,
    /// 描述阶段当前该发言的人。
    pub speaker: Option<PlayerId>,
    /// 当前阶段（或当前发言者）的截止时间（服务端毫秒时间戳；0 = 未开始/已结束）。
    pub deadline_ms: u64,
    /// 你拿到的词（仅本局参赛者，观战者与大厅为 None）。
    pub your_word: Option<String>,
    /// 你的身份：仅在你被淘汰后或本局结束后公开；进行中存活时为 None。
    pub your_role: Option<UndercoverRole>,
    /// 你是否本局参赛者（中途加入的观战者为 false）。
    pub you_are_player: bool,
    /// 你是否仍在场（未出局）。
    pub you_alive: bool,
    /// 投票阶段已投的票：公开模式为全部人的票；盲投模式只包含你自己的那一票（其他人的票在计票后由 `last_vote.votes` 统一公开）。
    pub votes: Vec<UnderVote>,
    /// 已投票的存活玩家数量（公开/盲投都给出，用于「已投 x / y」进度）。
    pub voted_count: u32,
    /// 最近一次投票结果。
    pub last_vote: Option<UnderVoteResult>,
    /// 本轮各人的描述（公开；从第 1 轮描述提交开始累积，新一轮开始时清空）。
    pub round_descriptions: Vec<UnderDescription>,
    /// 当前是否房主可以修改规则（房主 + 等待/结算阶段）。
    pub can_config: bool,
    /// 当前玩家是否可以开始新一局（房主 + 等待/结算阶段 + 至少 4 人）。
    pub can_start: bool,
    /// 投票方式：false = 公开实时票型（默认），true = 盲投（全部投完再亮票）。
    pub blind_vote: bool,
    #[serde(default)]
    pub runoff_enabled: bool,
    /// 加赛时仍可被选择的平票候选人（正常投票为空）。
    #[serde(default)]
    pub runoff_candidates: Vec<PlayerId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub replay: Option<UnderReplay>,
    /// 本局卧底人数（进行中为实际人数；大厅里按当前人数预估：4–5 人 1 名，6–8 人 2 名）。
    pub undercover_count: u8,
    /// 获胜阵营（Finished 阶段）。
    pub winner: Option<UndercoverTeam>,
    pub result_text: Option<String>,
    /// 全部玩家身份（仅 Finished 阶段公开；其余阶段为空）。
    pub roles: Vec<UnderRoleView>,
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
