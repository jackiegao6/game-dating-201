//! 全局状态、配置与随机工具。

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex as StdMutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use engine::{rng::Rng64, draw_guess::DrawGuess, gomoku::Gomoku, tank::TankGame, fighter::FighterGame, undercover::Undercover, Game};
use protocol::{GameKind, TimeControl, ROOM_CODE_ALPHABET};
use tokio::sync::Mutex;

use crate::room::Room;
use crate::store::Store;

#[derive(Clone, Debug)]
pub struct Config {
    pub port: u16,
    pub web_dir: PathBuf,
    /// 断线后保留座位的时长（秒）
    pub offline_keep_secs: u64,
    /// 全员离线且无操作超过该时长（秒）后回收房间
    pub room_idle_secs: u64,
    /// 数据目录：SQLite（用户、积分、战绩）及保留的旧版文件
    pub data_dir: PathBuf,
}

impl Config {
    pub fn from_env() -> Self {
        let port = std::env::var("PORT").ok().and_then(|v| v.parse().ok()).unwrap_or(3000);
        let web_dir = std::env::var("WEB_DIR").map(PathBuf::from).unwrap_or_else(|_| PathBuf::from("web"));
        let offline_keep_secs = std::env::var("OFFLINE_KEEP")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(180);
        let room_idle_secs = std::env::var("ROOM_IDLE")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(1800);
        let data_dir = std::env::var("DATA_DIR").map(PathBuf::from).unwrap_or_else(|_| PathBuf::from("data"));
        Self { port, web_dir, offline_keep_secs, room_idle_secs, data_dir }
    }
}

#[derive(Clone)]
pub struct AppState {
    pub rooms: Arc<Mutex<HashMap<String, Arc<Mutex<Room>>>>>,
    pub config: Arc<Config>,
    /// 用户 / 积分 / 战绩（SQLite）存储
    pub store: Arc<Store>,
    /// 限制昂贵的 PIN 哈希并发；普通游戏与免密登录不占此额度。
    pub auth_permits: Arc<tokio::sync::Semaphore>,
}

impl AppState {
    pub fn new(config: Config) -> Result<Self, String> {
        let store = Store::open(&config.data_dir)?;
        Ok(Self {
            rooms: Arc::new(Mutex::new(HashMap::new())),
            config: Arc::new(config),
            store: Arc::new(store),
            auth_permits: Arc::new(tokio::sync::Semaphore::new(1)),
        })
    }

    pub async fn get_room(&self, id: &str) -> Option<Arc<Mutex<Room>>> {
        self.rooms.lock().await.get(id).cloned()
    }

    pub async fn room_list(&self) -> Vec<(String, Arc<Mutex<Room>>)> {
        self.rooms.lock().await.iter().map(|(k, v)| (k.clone(), v.clone())).collect()
    }
}

pub fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

fn global_rng() -> std::sync::MutexGuard<'static, Rng64> {
    static RNG: OnceLock<StdMutex<Rng64>> = OnceLock::new();
    let m = RNG.get_or_init(|| {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos() as u64)
            .unwrap_or(0x1234_5678);
        StdMutex::new(Rng64::new(nanos ^ (std::process::id() as u64) << 32))
    });
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// 取一个随机 u64（用于游戏随机种子等）。
pub fn random_u64() -> u64 {
    global_rng().next_u64()
}

/// 用户和房间重连凭证：128 位 OS CSPRNG，绝不回退到游戏伪随机数。
pub fn gen_token() -> String {
    let mut bytes=[0u8;16];
    getrandom::fill(&mut bytes).expect("OS secure random source unavailable");
    bytes.iter().map(|b|format!("{b:02x}")).collect()
}

/// 6 位房间码，字符集剔除 0/O/1/I/L。
pub fn gen_room_code() -> String {
    let mut g = global_rng();
    let n = ROOM_CODE_ALPHABET.len();
    (0..protocol::ROOM_CODE_LEN)
        .map(|_| ROOM_CODE_ALPHABET[g.below(n)] as char)
        .collect()
}

pub fn next_conn_id() -> u64 {
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
    NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
}

pub(crate) fn new_game(kind: GameKind, time: Option<TimeControl>, wait_ready: bool) -> Box<dyn Game> {
    match kind {
        GameKind::Gomoku => {
            let mut g = Gomoku::new();
            g.set_auto_start(!wait_ready);
            if let Some(t) = time {
                g.configure(t.total_secs, t.move_secs);
            }
            Box::new(g)
        }
        GameKind::DrawGuess => Box::new(DrawGuess::new(random_u64())),
        GameKind::Tank => Box::new(TankGame::new(random_u64())),
        GameKind::Undercover => Box::new(Undercover::new(random_u64())),
        GameKind::Fighter => Box::new(FighterGame::new()),
    }
}

/// 房间内玩家被移除（主动离开或离线超时）后的统一处理。
pub fn remove_player(room: &mut Room, pid: &str, now: u64) {
    let Some(pos) = room.players.iter().position(|p| p.id == pid) else { return };
    let slot = room.players.remove(pos);
    room.cancel_party_for_departure(&slot.name,now);
    // 记下离开者信息：若离开让本局立即结束，结算时还需要它的昵称与用户 id（算积分/写战绩）
    room.note_removed(&slot.id, &slot.name, &slot.user_id);
    let seats = room.seats();
    let logs = room.game.on_player_removed(&seats, &pid.to_string(), now);
    // 玩家已经移出列表，这里直接写昵称，不用 @pid 占位（否则会渲染成「某位玩家」）
    room.push_log(format!("{} 离开了房间", slot.name), now);
    room.push_logs(logs, now);
    room.ensure_host(now);
    // 五子棋/坦克在玩家离开时会立即判对手胜：马上结算（含离场者的参与积分与战绩）
    room.settle_if_needed(now);
}
