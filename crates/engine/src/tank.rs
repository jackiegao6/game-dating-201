//! 坦克大战：2–4 人实时对战，每人 3 条命，最后存活的坦克获胜（限时 3 分钟）。
//!
//! 引擎是纯状态机：server 约每 33ms 调一次 `tick_realtime(now_ms)` 推进模拟并拿到紧凑的
//! `TankTick`（坦克/炮弹位置、被打碎的砖墙格、爆炸点）；完整视图 `TankView` 只在加入/重连/
//! 状态变化时通过 `room_state` 下发。坐标单位为「格」（地图 20×15，一格 = 1.0）。
//!
//! 操作：四向移动（0 上 / 1 右 / 2 下 / 3 左），朝向即炮口方向；按住开火按冷却连发。

use crate::rng::Rng64;
use crate::{Game, GameError, MatchOutcome, PlayerAward, RealtimeFrame, RealtimeInput, RealtimeStep, POINTS_DRAW, POINTS_LOSE, POINTS_WIN};
use protocol::*;

/// 坦克碰撞盒半边长（格）：0.72×0.72 格。
pub const TANK_HALF: f32 = 0.36;
/// 坦克移动速度（格/秒）。
pub const TANK_SPEED: f32 = 4.2;
/// 炮弹碰撞盒半边长（格）。
pub const BULLET_HALF: f32 = 0.09;
/// 炮弹速度（格/秒）。
pub const BULLET_SPEED: f32 = 11.0;
/// 同一辆坦克两发炮弹的最小间隔（毫秒）。
pub const FIRE_COOLDOWN_MS: u64 = 550;
/// 被击毁后到重生的等待（毫秒）。
pub const RESPAWN_DELAY_MS: u64 = 1_500;
/// 出生/重生保护时长（毫秒）：期间敌方炮弹穿过不造成伤害。
pub const INVULN_MS: u64 = 2_000;
/// 单发炮弹最长存活（毫秒），防止飞图外残留。
pub const BULLET_TTL_MS: u64 = 3_500;
/// 单辆坦克同时在场上的炮弹上限。
const MAX_BULLETS_PER_TANK: usize = 3;
/// 单次 tick 的最大模拟时长（毫秒）：服务器卡顿/挂起后不会瞬移。
const MAX_STEP_MS: u64 = 100;
/// 子步长（毫秒）：保证移动与炮弹碰撞不穿透。
const SUBSTEP_MS: u64 = 16;

/// 出生点（格坐标，取 2×2 空地的中心）：左上、右下、右上、左下。
/// 前两位互为对角，2 人开局公平；第 3、4 位依次给右上、左下。
pub const SPAWNS: [(f32, f32); 4] = [(2.0, 2.0), (18.0, 13.0), (18.0, 2.0), (2.0, 13.0)];
/// 出生时的初始朝向（都朝向场地中心方向）。
const SPAWN_DIRS: [u8; 4] = [TANK_DIR_RIGHT, TANK_DIR_LEFT, TANK_DIR_LEFT, TANK_DIR_RIGHT];

/// 3 张 20×15 的地图（左右、上下对称）：`.` 空 / `#` 砖墙（可击碎）/ `@` 钢墙（不可破）。
/// 四角均留 2×2 空地作为出生点，且四个出生点在空地上互相连通。
const MAPS_ROWS: [[&str; 15]; 3] = [
    [
        "....................",
        "....................",
        "....................",
        "..##..@@....@@..##..",
        "..##............##..",
        "......##....##......",
        "..@@..##....##..@@..",
        "....................",
        "..@@..##....##..@@..",
        "......##....##......",
        "..##............##..",
        "..##..@@....@@..##..",
        "....................",
        "....................",
        "....................",
    ],
    [
        "....................",
        "....................",
        "....................",
        "..####........####..",
        "......#......#......",
        "..@@..#......#..@@..",
        "......#......#......",
        "....###......###....",
        "......#......#......",
        "..@@..#......#..@@..",
        "......#......#......",
        "..####........####..",
        "....................",
        "....................",
        "....................",
    ],
    [
        "....................",
        "....................",
        "....................",
        "..@@............@@..",
        "..##...#....#...##..",
        "......##....##......",
        "......##....##......",
        "...@............@...",
        "......##....##......",
        "......##....##......",
        "..##...#....#...##..",
        "..@@............@@..",
        "....................",
        "....................",
        "....................",
    ],
];

/// 0 空 / 1 砖墙（砖）/ 2 钢墙（钢）。
pub const CELL_EMPTY: u8 = 0;
pub const CELL_BRICK: u8 = 1;
pub const CELL_STEEL: u8 = 2;

fn parse_rows(rows: &[&str; 15]) -> Vec<u8> {
    let mut map = Vec::with_capacity((TANK_COLS as usize) * (TANK_ROWS as usize));
    for row in rows {
        for c in row.chars() {
            map.push(match c {
                '#' => CELL_BRICK,
                '@' => CELL_STEEL,
                _ => CELL_EMPTY,
            });
        }
    }
    map
}

/// 第 `idx` 张地图的格子数据（测试 / 客户端预览用）。
pub fn map_cells(idx: usize) -> Vec<u8> {
    parse_rows(&MAPS_ROWS[idx % MAPS_ROWS.len()])
}

/// 方向向量：0 上 / 1 右 / 2 下 / 3 左。
pub fn dir_vec(dir: u8) -> (f32, f32) {
    match dir {
        TANK_DIR_UP => (0.0, -1.0),
        TANK_DIR_RIGHT => (1.0, 0.0),
        TANK_DIR_DOWN => (0.0, 1.0),
        _ => (-1.0, 0.0),
    }
}

#[derive(Debug, Clone)]
struct Tank {
    player: PlayerId,
    x: f32,
    y: f32,
    dir: u8,
    lives: u8,
    kills: u32,
    alive: bool,
    /// 等待重生时的截止时间；0 表示没有在等重生。
    respawn_at_ms: u64,
    invuln_until_ms: u64,
    fire_ready_at_ms: u64,
    input_dir: Option<u8>,
    input_fire: bool,
    /// 自己的出生点下标（0..4）。
    spawn_idx: usize,
}

#[derive(Debug, Clone)]
struct Bullet {
    id: u32,
    owner: PlayerId,
    x: f32,
    y: f32,
    dir: u8,
    born_ms: u64,
}

#[derive(Debug, Clone)]
pub struct TankGame {
    phase: TankPhase,
    map_idx: usize,
    map: Vec<u8>,
    tanks: Vec<Tank>,
    bullets: Vec<Bullet>,
    next_bullet_id: u32,
    seq: u32,
    pending_broken: Vec<u16>,
    pending_blasts: Vec<[f32; 2]>,
    last_tick_ms: u64,
    deadline_ms: u64,
    winner: Option<PlayerId>,
    result_text: Option<String>,
    /// 对局模式（默认每人 3 条命淘汰；可切「先到 N 杀」）。
    mode: TankMode,
    /// 「先到 N 杀」模式的目标击杀数（1..=TANK_KILL_TARGET_MAX）。
    kill_target: u8,
    /// 地图设置：0 = 每局随机抽；1..=TANK_MAPS = 固定那一张。
    map_setting: u8,
    /// 本局结束时的结算结果（胜 +30 / 其余参战 +10 / 平局 +15），由 server 通过 `take_outcome` 取走。
    pending_outcome: Option<MatchOutcome>,
    rng: Rng64,
}

impl TankGame {
    pub fn new(seed: u64) -> Self {
        Self {
            phase: TankPhase::Lobby,
            map_idx: 0,
            map: map_cells(0),
            tanks: Vec::new(),
            bullets: Vec::new(),
            next_bullet_id: 1,
            seq: 0,
            pending_broken: Vec::new(),
            pending_blasts: Vec::new(),
            last_tick_ms: 0,
            deadline_ms: 0,
            winner: None,
            result_text: None,
            mode: TankMode::Elimination,
            kill_target: TANK_KILL_TARGET_DEFAULT,
            map_setting: 0,
            pending_outcome: None,
            rng: Rng64::new(seed),
        }
    }

    pub fn phase(&self) -> TankPhase {
        self.phase
    }

    fn tank_index(&self, pid: &str) -> Option<usize> {
        self.tanks.iter().position(|t| t.player == pid)
    }

    // ---------------------------------------------------------------- 几何与碰撞

    fn tank_overlaps_wall(&self, x: f32, y: f32) -> bool {
        if x - TANK_HALF < 0.0
            || x + TANK_HALF > TANK_COLS as f32
            || y - TANK_HALF < 0.0
            || y + TANK_HALF > TANK_ROWS as f32
        {
            return true;
        }
        let cx0 = (x - TANK_HALF + 1e-4).floor() as i32;
        let cx1 = (x + TANK_HALF - 1e-4).floor() as i32;
        let cy0 = (y - TANK_HALF + 1e-4).floor() as i32;
        let cy1 = (y + TANK_HALF - 1e-4).floor() as i32;
        for cy in cy0..=cy1 {
            for cx in cx0..=cx1 {
                let idx = (cy * TANK_COLS as i32 + cx) as usize;
                if self.map[idx] != CELL_EMPTY {
                    return true;
                }
            }
        }
        false
    }

    /// 把第 `idx` 辆坦克放到 (x,y) 是否被墙/边界/其他存活坦克挡住。
    fn tank_blocked(&self, idx: usize, x: f32, y: f32) -> bool {
        if self.tank_overlaps_wall(x, y) {
            return true;
        }
        for (j, o) in self.tanks.iter().enumerate() {
            if j == idx || !o.alive {
                continue;
            }
            if (x - o.x).abs() < TANK_HALF * 2.0 - 1e-3 && (y - o.y).abs() < TANK_HALF * 2.0 - 1e-3 {
                return true;
            }
        }
        false
    }

    /// 炮弹碰撞盒覆盖到的第一个非空格子。
    fn solid_cell_overlapping(&self, x: f32, y: f32, half: f32) -> Option<(i32, i32)> {
        let cx0 = (x - half).floor() as i32;
        let cx1 = (x + half - 1e-4).floor() as i32;
        let cy0 = (y - half).floor() as i32;
        let cy1 = (y + half - 1e-4).floor() as i32;
        for cy in cy0..=cy1 {
            for cx in cx0..=cx1 {
                if (0..TANK_COLS as i32).contains(&cx) && (0..TANK_ROWS as i32).contains(&cy) {
                    let idx = (cy * TANK_COLS as i32 + cx) as usize;
                    if self.map[idx] != CELL_EMPTY {
                        return Some((cx, cy));
                    }
                }
            }
        }
        None
    }

    // ---------------------------------------------------------------- 回合开始 / 结束

    /// 当前模式的文字说明（日志 / 规则设置）。
    fn mode_label(&self) -> String {
        match self.mode {
            TankMode::Elimination => "每人 3 条命淘汰".to_string(),
            TankMode::Kills => format!("先到 {} 杀", self.kill_target),
        }
    }

    /// 地图设置的文字说明。
    fn map_setting_label(&self) -> String {
        if self.map_setting == 0 {
            "随机地图".to_string()
        } else {
            format!("地图 {}", self.map_setting)
        }
    }

    fn start_round(&mut self, seats: &[PlayerId], now_ms: u64) -> Vec<String> {
        // 固定地图设置优先；0 = 随机抽一张
        let map_idx = if self.map_setting >= 1 {
            ((self.map_setting - 1) as usize) % MAPS_ROWS.len()
        } else {
            self.rng.below(MAPS_ROWS.len())
        };
        self.map_idx = map_idx;
        self.map = map_cells(map_idx);
        self.bullets.clear();
        self.next_bullet_id = 1;
        self.seq = 0;
        self.pending_broken.clear();
        self.pending_blasts.clear();
        self.tanks.clear();
        for (i, p) in seats.iter().take(TANK_MAX_PLAYERS).enumerate() {
            let (x, y) = SPAWNS[i];
            self.tanks.push(Tank {
                player: p.clone(),
                x,
                y,
                dir: SPAWN_DIRS[i],
                lives: TANK_LIVES,
                kills: 0,
                alive: true,
                respawn_at_ms: 0,
                invuln_until_ms: now_ms + INVULN_MS,
                fire_ready_at_ms: now_ms + 300,
                input_dir: None,
                input_fire: false,
                spawn_idx: i,
            });
        }
        self.phase = TankPhase::Playing;
        self.last_tick_ms = now_ms;
        self.deadline_ms = now_ms + TANK_ROUND_MS;
        self.winner = None;
        self.result_text = None;
        let start_log = match self.mode {
            TankMode::Elimination => format!(
                "坦克大战开始！每人 3 条命，最后存活的坦克获胜（地图 {}，限时 3 分钟）",
                map_idx + 1
            ),
            TankMode::Kills => format!(
                "坦克大战开始！先到 {} 杀获胜，被击毁后重生（地图 {}，限时 3 分钟）",
                self.kill_target,
                map_idx + 1
            ),
        };
        vec![start_log]
    }

    fn conclude(&mut self, winner: Option<PlayerId>, result_text: String, log: String, logs: &mut Vec<String>) {
        self.phase = TankPhase::Finished;
        self.deadline_ms = 0;
        // 结算：胜者 +30，其余参战者 +10；平局各 +15（此时 tanks 仍是本局参战名单）。
        let awards: Vec<PlayerAward> = self
            .tanks
            .iter()
            .map(|t| {
                let points = match &winner {
                    Some(w) if w == &t.player => POINTS_WIN,
                    Some(_) => POINTS_LOSE,
                    None => POINTS_DRAW,
                };
                PlayerAward { player: t.player.clone(), points }
            })
            .collect();
        self.pending_outcome = Some(MatchOutcome {
            winner: winner.clone(),
            winner_label: None,
            awards,
            detail: Some(result_text.clone()),
        });
        self.winner = winner;
        self.result_text = Some(result_text);
        self.bullets.clear();
        for t in &mut self.tanks {
            t.input_dir = None;
            t.input_fire = false;
        }
        logs.push(log);
    }

    /// 检查胜负与超时；已结束返回 true。`now_ms=0` 时只做存活判断（离开房间时用）。
    fn evaluate_end(&mut self, now_ms: u64, logs: &mut Vec<String>) -> bool {
        if self.phase != TankPhase::Playing {
            return false;
        }
        // 两种模式共同：只剩 ≤1 辆坦克还在场（淘汰模式的命数掉光，或击杀模式里玩家离场被移除）
        let remaining: Vec<usize> = self
            .tanks
            .iter()
            .enumerate()
            .filter(|(_, t)| t.lives > 0)
            .map(|(i, _)| i)
            .collect();
        if remaining.len() <= 1 {
            if let Some(&i) = remaining.first() {
                let pid = self.tanks[i].player.clone();
                let (text, log) = if self.mode == TankMode::Kills {
                    (
                        "其他坦克已全部离场".to_string(),
                        format!("游戏结束：@{pid} 获胜（最后留在场上的坦克）"),
                    )
                } else {
                    (
                        "其他坦克全部被淘汰".to_string(),
                        format!("游戏结束：@{pid} 获胜（最后存活的坦克）"),
                    )
                };
                self.conclude(Some(pid), text, log, logs);
            } else {
                self.conclude(None, "同归于尽，平局".to_string(), "游戏结束：所有坦克同归于尽，平局".to_string(), logs);
            }
            return true;
        }
        if self.mode == TankMode::Kills {
            // 先到 N 杀：有坦克达到目标即结束（多人同时达到且次数相同则平局）
            let target = self.kill_target as u32;
            let reached: Vec<(usize, u32)> = self
                .tanks
                .iter()
                .enumerate()
                .filter(|(_, t)| t.kills >= target)
                .map(|(i, t)| (i, t.kills))
                .collect();
            if !reached.is_empty() {
                let best = *reached.iter().max_by_key(|(_, k)| *k).unwrap();
                let tied = reached.iter().filter(|(_, k)| *k == best.1).count();
                if tied == 1 {
                    let pid = self.tanks[best.0].player.clone();
                    let text = format!("率先完成 {} 次击毁", target);
                    let log = format!("游戏结束：@{pid} 先到 {target} 杀获胜！");
                    self.conclude(Some(pid), text, log, logs);
                } else {
                    self.conclude(None, "同时达成击杀目标，平局".to_string(), "游戏结束：同时达成击杀目标，平局".to_string(), logs);
                }
                return true;
            }
            if self.deadline_ms > 0 && now_ms >= self.deadline_ms {
                let best = self.tanks.iter().enumerate().max_by_key(|(_, t)| t.kills).map(|(i, t)| (i, t.kills)).unwrap();
                let tied = self.tanks.iter().filter(|t| t.kills == best.1).count();
                if tied == 1 {
                    let pid = self.tanks[best.0].player.clone();
                    let text = format!("时间到，按击毁数判定（击毁 {}）", best.1);
                    let log = format!("时间到！@{pid} 以 {} 次击毁获胜", best.1);
                    self.conclude(Some(pid), text, log, logs);
                } else {
                    self.conclude(None, "时间到，击毁数并列平局".to_string(), "时间到！击毁数并列，平局".to_string(), logs);
                }
                return true;
            }
            return false;
        }
        // 淘汰模式超时：先比剩余命数，再比击毁数
        if self.deadline_ms > 0 && now_ms >= self.deadline_ms {
            let best = remaining.iter().copied().max_by_key(|&i| (self.tanks[i].lives, self.tanks[i].kills)).unwrap();
            let tied = remaining
                .iter()
                .filter(|&&i| (self.tanks[i].lives, self.tanks[i].kills) == (self.tanks[best].lives, self.tanks[best].kills))
                .count();
            if tied == 1 {
                let pid = self.tanks[best].player.clone();
                let lives = self.tanks[best].lives;
                let id = pid.clone();
                let text = format!("时间到，按剩余命数判定（剩余 {lives} 条命）");
                let log = format!("时间到！@{id} 以剩余 {lives} 条命获胜");
                self.conclude(Some(pid), text, log, logs);
            } else {
                self.conclude(None, "时间到，并列平局".to_string(), "时间到！并列平局".to_string(), logs);
            }
            return true;
        }
        false
    }

    // ---------------------------------------------------------------- 每帧推进

    fn respawn_due(&mut self, now_ms: u64) {
        for i in 0..self.tanks.len() {
            if self.tanks[i].alive || self.tanks[i].lives == 0 {
                continue;
            }
            let at = self.tanks[i].respawn_at_ms;
            if at == 0 || now_ms < at {
                continue;
            }
            let base = self.tanks[i].spawn_idx;
            let mut chosen = base;
            let mut pos = SPAWNS[base];
            if self.tank_blocked(i, pos.0, pos.1) {
                let mut found = false;
                for k in 1..SPAWNS.len() {
                    let idx = (base + k) % SPAWNS.len();
                    let p = SPAWNS[idx];
                    if !self.tank_blocked(i, p.0, p.1) {
                        chosen = idx;
                        pos = p;
                        found = true;
                        break;
                    }
                }
                if !found {
                    continue; // 出生点全被占：下一帧再试
                }
            }
            let t = &mut self.tanks[i];
            t.x = pos.0;
            t.y = pos.1;
            t.dir = SPAWN_DIRS[chosen];
            t.alive = true;
            t.respawn_at_ms = 0;
            t.invuln_until_ms = now_ms + INVULN_MS;
            t.fire_ready_at_ms = now_ms + 200;
        }
    }

    fn fire_due(&mut self, now_ms: u64) {
        for i in 0..self.tanks.len() {
            if !self.tanks[i].alive || !self.tanks[i].input_fire || now_ms < self.tanks[i].fire_ready_at_ms {
                continue;
            }
            let owner = self.tanks[i].player.clone();
            if self.bullets.iter().filter(|b| b.owner == owner).count() >= MAX_BULLETS_PER_TANK {
                continue;
            }
            let (dx, dy) = dir_vec(self.tanks[i].dir);
            let bx = self.tanks[i].x + dx * (TANK_HALF + BULLET_HALF + 0.02);
            let by = self.tanks[i].y + dy * (TANK_HALF + BULLET_HALF + 0.02);
            let id = self.next_bullet_id;
            self.next_bullet_id = self.next_bullet_id.wrapping_add(1);
            self.bullets.push(Bullet { id, owner, x: bx, y: by, dir: self.tanks[i].dir, born_ms: now_ms });
            self.tanks[i].fire_ready_at_ms = now_ms + FIRE_COOLDOWN_MS;
        }
    }

    fn move_tanks(&mut self, dt: f32) {
        for i in 0..self.tanks.len() {
            if !self.tanks[i].alive {
                continue;
            }
            let Some(d) = self.tanks[i].input_dir else { continue };
            let (dx, dy) = dir_vec(d);
            let nx = self.tanks[i].x + dx * TANK_SPEED * dt;
            let ny = self.tanks[i].y + dy * TANK_SPEED * dt;
            if dx != 0.0 {
                if !self.tank_blocked(i, nx, self.tanks[i].y) {
                    self.tanks[i].x = nx;
                }
            } else if dy != 0.0 && !self.tank_blocked(i, self.tanks[i].x, ny) {
                self.tanks[i].y = ny;
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn move_bullets(
        &mut self,
        dt: f32,
        now_ms: u64,
        broken: &mut Vec<u16>,
        blasts: &mut Vec<[f32; 2]>,
        logs: &mut Vec<String>,
        state_changed: &mut bool,
    ) {
        let mut i = 0;
        while i < self.bullets.len() {
            let owner = self.bullets[i].owner.clone();
            let dir = self.bullets[i].dir;
            let born = self.bullets[i].born_ms;
            let (dx, dy) = dir_vec(dir);
            let nx = self.bullets[i].x + dx * BULLET_SPEED * dt;
            let ny = self.bullets[i].y + dy * BULLET_SPEED * dt;

            // 出界或超时
            let out = nx < 0.0 || nx > TANK_COLS as f32 || ny < 0.0 || ny > TANK_ROWS as f32;
            if out || now_ms.saturating_sub(born) > BULLET_TTL_MS {
                if out {
                    blasts.push([nx.clamp(0.0, TANK_COLS as f32), ny.clamp(0.0, TANK_ROWS as f32)]);
                }
                self.bullets.remove(i);
                continue;
            }
            // 撞墙：砖被打碎、钢挡住
            if let Some((cx, cy)) = self.solid_cell_overlapping(nx, ny, BULLET_HALF) {
                let idx = (cy * TANK_COLS as i32 + cx) as usize;
                if self.map[idx] == CELL_BRICK {
                    self.map[idx] = CELL_EMPTY;
                    broken.push(idx as u16);
                }
                blasts.push([nx, ny]);
                self.bullets.remove(i);
                continue;
            }
            // 命中坦克（保护期内的坦克直接穿过）
            let mut hit: Option<usize> = None;
            for (ti, t) in self.tanks.iter().enumerate() {
                if !t.alive || t.player == owner {
                    continue;
                }
                if (nx - t.x).abs() < TANK_HALF + BULLET_HALF && (ny - t.y).abs() < TANK_HALF + BULLET_HALF {
                    if now_ms < t.invuln_until_ms {
                        continue;
                    }
                    hit = Some(ti);
                    break;
                }
            }
            if let Some(ti) = hit {
                self.bullets.remove(i);
                let victim = self.tanks[ti].player.clone();
                blasts.push([self.tanks[ti].x, self.tanks[ti].y]);
                if let Some(ki) = self.tank_index(&owner) {
                    self.tanks[ki].kills += 1;
                }
                let owner_kills = self.tank_index(&owner).map(|ki| self.tanks[ki].kills).unwrap_or(0);
                match self.mode {
                    TankMode::Elimination => {
                        let remain = self.tanks[ti].lives.saturating_sub(1);
                        self.tanks[ti].lives = remain;
                        if remain == 0 {
                            self.tanks[ti].alive = false;
                            self.tanks[ti].respawn_at_ms = 0;
                            logs.push(format!("@{owner} 淘汰了 @{victim}！"));
                        } else {
                            self.tanks[ti].alive = false;
                            self.tanks[ti].respawn_at_ms = now_ms + RESPAWN_DELAY_MS;
                            logs.push(format!("@{owner} 击毁了 @{victim}（剩 {remain} 条命）"));
                        }
                    }
                    TankMode::Kills => {
                        // 先到 N 杀：不扣命，1.5 秒后在出生点重生
                        self.tanks[ti].alive = false;
                        self.tanks[ti].respawn_at_ms = now_ms + RESPAWN_DELAY_MS;
                        logs.push(format!("@{owner} 击毁了 @{victim}（累计 {owner_kills} 杀）"));
                    }
                }
                *state_changed = true;
                continue;
            }
            self.bullets[i].x = nx;
            self.bullets[i].y = ny;
            i += 1;
        }
    }

    fn step_realtime(&mut self, now_ms: u64, publish: bool) -> RealtimeStep {
        let mut out = RealtimeStep::default();
        if self.phase != TankPhase::Playing {
            return out;
        }
        let dt_total = now_ms.saturating_sub(self.last_tick_ms);
        if dt_total == 0 {
            return out;
        }
        let dt_total = dt_total.min(MAX_STEP_MS);
        self.last_tick_ms = now_ms;

        let mut broken: Vec<u16> = Vec::new();
        let mut blasts: Vec<[f32; 2]> = Vec::new();

        // 1) 到点重生
        self.respawn_due(now_ms);
        // 2) 朝向：按下方向立即转向（即使被挡住）
        for t in &mut self.tanks {
            if t.alive {
                if let Some(d) = t.input_dir {
                    t.dir = d;
                }
            }
        }
        // 3) 开火（按住开火键按冷却连发）
        self.fire_due(now_ms);
        // 4) 分步模拟移动与炮弹
        let mut remaining = dt_total;
        while remaining > 0 {
            let step_ms = remaining.min(SUBSTEP_MS);
            remaining -= step_ms;
            let dt = step_ms as f32 / 1000.0;
            self.move_tanks(dt);
            self.move_bullets(dt, now_ms, &mut broken, &mut blasts, &mut out.logs, &mut out.state_changed);
        }
        // 5) 判胜 / 超时
        if self.evaluate_end(now_ms, &mut out.logs) {
            out.state_changed = true;
        }
        // Delta events are ordered and retained across the unsent half-step.
        self.pending_broken.extend(broken);
        self.pending_blasts.extend(blasts);
        if publish || self.phase != TankPhase::Playing {
            out.frame = Some(self.publish_frame(now_ms));
        }
        out
    }

    fn publish_frame(&mut self, now_ms: u64) -> RealtimeFrame {
        // seq is the NETWORK sequence, not the simulation-step count.
        self.seq = self.seq.wrapping_add(1);
        RealtimeFrame::Tank(TankTick {
            seq: self.seq,
            now_ms,
            tanks: self.tank_entities(now_ms),
            bullets: self.bullet_entities(),
            broken: std::mem::take(&mut self.pending_broken),
            blasts: std::mem::take(&mut self.pending_blasts),
        })
    }

    fn tank_entities(&self, now_ms: u64) -> Vec<TankEntity> {
        self.tanks
            .iter()
            .map(|t| TankEntity {
                player: t.player.clone(),
                x: t.x,
                y: t.y,
                dir: t.dir,
                lives: t.lives,
                kills: t.kills,
                alive: t.alive,
                invulnerable: self.phase == TankPhase::Playing && t.alive && now_ms < t.invuln_until_ms,
                respawn_at_ms: t.respawn_at_ms,
            })
            .collect()
    }

    fn bullet_entities(&self) -> Vec<BulletEntity> {
        self.bullets
            .iter()
            .map(|b| BulletEntity { id: b.id, owner: b.owner.clone(), x: b.x, y: b.y, dir: b.dir })
            .collect()
    }

    fn tank_input(&mut self, actor: &PlayerId, dir: Option<u8>, fire: bool) -> bool {
        if self.phase != TankPhase::Playing {
            return false;
        }
        let Some(i) = self.tank_index(actor) else { return false };
        self.tanks[i].input_dir = dir.filter(|d| *d <= 3);
        self.tanks[i].input_fire = fire;
        true
    }
}

impl Game for TankGame {
    fn kind(&self) -> GameKind {
        GameKind::Tank
    }

    fn phase_label(&self) -> &'static str {
        match self.phase {
            TankPhase::Lobby => "waiting",
            TankPhase::Playing => "playing",
            TankPhase::Finished => "ended",
        }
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
                if !matches!(self.phase, TankPhase::Lobby | TankPhase::Finished) {
                    return Err(GameError::new("wrong_phase", "游戏已经在进行中"));
                }
                if seats.len() < GameKind::Tank.min_players() {
                    return Err(GameError::new("not_enough_players", "至少需要 2 名玩家才能开始"));
                }
                Ok(self.start_round(seats, now_ms))
            }
            GameAction::SetTankRules { mode, kill_target, map } => {
                if actor != host {
                    return Err(GameError::new("not_host", "只有房主可以设置坦克规则"));
                }
                if !matches!(self.phase, TankPhase::Lobby | TankPhase::Finished) {
                    return Err(GameError::new("wrong_phase", "对局进行中不能修改规则，下一局生效"));
                }
                self.mode = mode;
                self.kill_target = kill_target.clamp(1, TANK_KILL_TARGET_MAX);
                self.map_setting = if map <= TANK_MAPS { map } else { 0 };
                Ok(vec![format!("房主设置坦克规则：{} · {}", self.mode_label(), self.map_setting_label())])
            }
            _ => Err(GameError::new("wrong_game", "坦克大战不支持该动作")),
        }
    }

    fn needs_realtime(&self) -> bool {
        self.phase == TankPhase::Playing
    }

    fn simulate_realtime(&mut self, _seats: &[PlayerId], now_ms: u64, publish: bool) -> RealtimeStep {
        self.step_realtime(now_ms, publish)
    }

    fn flush_realtime(&mut self) -> Option<RealtimeFrame> {
        if self.pending_broken.is_empty() && self.pending_blasts.is_empty() { return None; }
        Some(self.publish_frame(self.last_tick_ms))
    }

    fn realtime_input(&mut self, actor: &PlayerId, input: RealtimeInput, _now_ms: u64) -> bool {
        match input {
            RealtimeInput::Tank { dir, fire } => self.tank_input(actor, dir, fire),
            _ => false,
        }
    }

    fn on_player_removed(&mut self, _seats: &[PlayerId], player: &PlayerId, _now_ms: u64) -> Vec<String> {
        let mut logs = Vec::new();
        let Some(idx) = self.tank_index(player) else { return logs };
        self.tanks.remove(idx);
        self.evaluate_end(0, &mut logs);
        logs
    }

    fn take_outcome(&mut self) -> Option<MatchOutcome> {
        self.pending_outcome.take()
    }

    fn view_for(&self, seats: &[PlayerId], host: &PlayerId, actor: &PlayerId) -> GameView {
        let now = if self.phase == TankPhase::Playing { self.last_tick_ms } else { 0 };
        GameView::Tank(TankView {
            phase: self.phase,
            map: self.map.clone(),
            tanks: self.tank_entities(now),
            bullets: self.bullet_entities(),
            deadline_ms: self.deadline_ms,
            winner: self.winner.clone(),
            result_text: self.result_text.clone(),
            can_start: actor == host && seats.len() >= GameKind::Tank.min_players() && matches!(self.phase, TankPhase::Lobby | TankPhase::Finished),
            you_are_player: self.tanks.iter().any(|t| &t.player == actor),
            mode: self.mode,
            kill_target: self.kill_target,
            map_setting: self.map_setting,
            can_config: actor == host && matches!(self.phase, TankPhase::Lobby | TankPhase::Finished),
            seq: self.seq,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const T0: u64 = 100_000;

    fn seats2() -> Vec<PlayerId> {
        vec!["p1".to_string(), "p2".to_string()]
    }

    fn fresh_started(seed: u64, now: u64) -> (TankGame, Vec<PlayerId>) {
        let seats = seats2();
        let mut g = TankGame::new(seed);
        g.handle(&seats, &seats[0], &seats[0], GameAction::Start, now).unwrap();
        (g, seats)
    }

    /// 构造一个无墙、双方不再无敌、可立即开火的测试局面：p1 在 (5,7.5)，p2 在 (8,7.5)。
    fn duel(seed: u64) -> (TankGame, Vec<PlayerId>) {
        let (mut g, seats) = fresh_started(seed, T0);
        g.map = vec![CELL_EMPTY; (TANK_COLS as usize) * (TANK_ROWS as usize)];
        g.place("p1", 5.0, 7.5);
        g.place("p2", 8.0, 7.5);
        g.arm("p1");
        g.arm("p2");
        (g, seats)
    }

    impl TankGame {
        fn place(&mut self, pid: &str, x: f32, y: f32) {
            let i = self.tank_index(pid).unwrap();
            self.tanks[i].x = x;
            self.tanks[i].y = y;
        }

        /// 去掉保护期、立即可开火、方向朝右。
        fn arm(&mut self, pid: &str) {
            let i = self.tank_index(pid).unwrap();
            self.tanks[i].invuln_until_ms = 0;
            self.tanks[i].fire_ready_at_ms = 0;
            self.tanks[i].dir = TANK_DIR_RIGHT;
        }

        /// 从 `from` 开始模拟 `ms` 毫秒，每 33ms 一步；返回最后一步的 RealtimeStep。
        fn run(&mut self, seats: &[PlayerId], from: &mut u64, ms: u64) -> RealtimeStep {
            let mut out = RealtimeStep::default();
            let steps = (ms / 33).max(1);
            for _ in 0..steps {
                *from += 33;
                out = self.tick_realtime(seats, *from);
            }
            out
        }
    }

    #[test]
    fn maps_are_valid_symmetric_and_spawns_are_clear() {
        for (mi, _) in MAPS_ROWS.iter().enumerate() {
            let rows = &MAPS_ROWS[mi];
            assert_eq!(rows.len(), 15);
            for (r, row) in rows.iter().enumerate() {
                assert_eq!(row.chars().count(), 20, "map{mi} row{r} 宽度");
                assert!(row.chars().all(|c| matches!(c, '.' | '#' | '@')));
                let chars: Vec<char> = row.chars().collect();
                // 左右对称
                for c in 0..10 {
                    assert_eq!(chars[c], chars[19 - c], "map{mi} row{r} 左右不对称");
                }
            }
            // 上下对称
            for r in 0..7 {
                assert_eq!(rows[r], rows[14 - r], "map{mi} 上下不对称");
            }
            let cells = map_cells(mi);
            assert_eq!(cells.len(), 300);
            // 四个出生点（2×2 空地中心 2.0/18.0 与 2.0/13.0）周围 0.36 内无墙
            for (sx, sy) in SPAWNS {
                for cy in ((sy - TANK_HALF + 1e-4).floor() as i32)..=((sy + TANK_HALF - 1e-4).floor() as i32) {
                    for cx in ((sx - TANK_HALF + 1e-4).floor() as i32)..=((sx + TANK_HALF - 1e-4).floor() as i32) {
                        assert_eq!(cells[(cy * 20 + cx) as usize], 0, "map{mi} 出生点 ({sx},{sy}) 被挡");
                    }
                }
            }
            assert!(cells.iter().any(|&c| c == CELL_BRICK), "map{mi} 应有砖墙");
            assert!(cells.iter().any(|&c| c == CELL_STEEL), "map{mi} 应有钢墙");
        }
    }

    #[test]
    fn start_validation_and_initial_state() {
        let seats = seats2();
        let mut g = TankGame::new(1);
        let GameView::Tank(v) = g.view_for(&seats, &seats[0], &seats[0]) else { panic!() };
        assert_eq!(v.phase, TankPhase::Lobby);
        assert!(v.can_start, "大厅里房主且 >=2 人可开始");
        let GameView::Tank(v) = g.view_for(&seats, &seats[0], &"p2".into()) else { panic!() };
        assert!(!v.can_start, "非房主不能开始");
        let single = vec!["p1".to_string()];
        assert_eq!(
            g.handle(&single, &single[0], &single[0], GameAction::Start, T0).unwrap_err().code,
            "not_enough_players"
        );
        assert_eq!(
            g.handle(&seats, &seats[0], &"p2".into(), GameAction::Start, T0).unwrap_err().code,
            "not_host"
        );
        let logs = g.handle(&seats, &seats[0], &seats[0], GameAction::Start, T0).unwrap();
        assert!(logs[0].contains("坦克大战开始"));
        assert_eq!(g.phase(), TankPhase::Playing);
        let GameView::Tank(v) = g.view_for(&seats, &seats[0], &"p2".into()) else { panic!() };
        assert_eq!(v.tanks.len(), 2);
        assert_eq!((v.tanks[0].lives, v.tanks[1].lives), (3, 3));
        assert_eq!((v.tanks[0].x, v.tanks[0].y), SPAWNS[0]);
        assert_eq!((v.tanks[1].x, v.tanks[1].y), SPAWNS[1]);
        assert!(v.tanks.iter().all(|t| t.alive && t.invulnerable && t.kills == 0));
        assert_eq!(v.deadline_ms, T0 + TANK_ROUND_MS);
        assert!(v.can_start == false);
        assert!(v.you_are_player);
        // 对局中不能再 Start，也不接受其他动作
        assert_eq!(
            g.handle(&seats, &seats[0], &seats[0], GameAction::Start, T0 + 10).unwrap_err().code,
            "wrong_phase"
        );
        assert_eq!(
            g.handle(&seats, &seats[0], &seats[0], GameAction::Resign, T0 + 10).unwrap_err().code,
            "wrong_game"
        );
        assert!(g.needs_realtime());
    }

    #[test]
    fn movement_is_four_directional_and_blocked_by_bounds_and_tanks() {
        let (mut g, seats) = fresh_started(3, T0);
        let mut now = T0;
        // p1 出生在 (2,2)，向右走 1 秒（10 步 33ms）
        assert!(g.tank_input(&"p1".into(), Some(TANK_DIR_RIGHT), false));
        g.run(&seats, &mut now, 330);
        let p1 = &g.tanks[0];
        assert!(p1.x > 3.0 && (p1.y - 2.0).abs() < 1e-4, "向右移动且 y 不变: ({},{})", p1.x, p1.y);
        assert_eq!(p1.dir, TANK_DIR_RIGHT);
        // 转向上：x 不变 y 减小
        let x_before = p1.x;
        assert!(g.tank_input(&"p1".into(), Some(TANK_DIR_UP), false));
        g.run(&seats, &mut now, 165);
        let p1 = &g.tanks[0];
        assert!(p1.y < 2.0 && (p1.x - x_before).abs() < 1e-4);
        assert_eq!(p1.dir, TANK_DIR_UP);
        // 一直向上会停在上边界（中心 y >= TANK_HALF）
        g.run(&seats, &mut now, 1500);
        assert!(g.tanks[0].y >= TANK_HALF - 1e-4 && g.tanks[0].y < TANK_HALF + 0.05);
        // 再向左停到左边界
        g.tank_input(&"p1".into(), Some(TANK_DIR_LEFT), false);
        g.run(&seats, &mut now, 1500);
        assert!(g.tanks[0].x >= TANK_HALF - 1e-4 && g.tanks[0].x < TANK_HALF + 0.05);
        // 非法方向按停止处理
        assert!(g.tank_input(&"p1".into(), Some(9), false));
        assert_eq!(g.tanks[0].input_dir, None);

        // 坦克互相阻挡：无墙局面，p1 在 (5,7.5) 向右，p2 在 (8,7.5)
        let (mut g, seats) = duel(4);
        let mut now = T0;
        g.tank_input(&"p1".into(), Some(TANK_DIR_RIGHT), false);
        g.run(&seats, &mut now, 2000);
        assert!(
            g.tanks[0].x <= 8.0 - TANK_HALF * 2.0 + 1e-3,
            "不能穿过另一辆坦克: x={}",
            g.tanks[0].x
        );
        assert!(g.tanks[0].x > 7.0, "应紧贴对方: x={}", g.tanks[0].x);
    }

    #[test]
    fn fire_cooldown_bullet_flight_and_brick_or_steel_collision() {
        let (mut g, seats) = duel(5);
        let mut now = T0;
        // 在 p1 右侧前方 (7,7) 放砖墙；炮弹沿 y=7.5 走 row 7
        g.map[7 * 20 + 7] = CELL_BRICK;
        assert!(g.tank_input(&"p1".into(), None, true));
        let mut broken_seen: Vec<u16> = Vec::new();
        let mut first_shot_tick_bullets = None;
        let mut second_shot_at: Option<u64> = None;
        let mut max_bullet_id = 0u32;
        for step_i in 0..40 {
            now += 33;
            let step = g.tick_realtime(&seats, now);
            if let Some(t) = step.tank_tick() {
                if step_i == 0 {
                    first_shot_tick_bullets = Some(t.bullets.len());
                }
                broken_seen.extend(t.broken.iter().copied());
                for b in &t.bullets {
                    if b.owner == "p1" {
                        max_bullet_id = max_bullet_id.max(b.id);
                    }
                }
            }
            if second_shot_at.is_none() && max_bullet_id >= 2 {
                second_shot_at = Some(now);
            }
            if broken_seen.contains(&((7 * 20 + 7) as u16)) && second_shot_at.is_some() {
                break;
            }
        }
        assert_eq!(first_shot_tick_bullets, Some(1), "按住开火立刻发第一发");
        let first_bullet = g.bullets.iter().find(|b| b.owner == "p1").map(|b| (b.dir, b.y));
        if let Some((dir, y)) = first_bullet {
            assert_eq!((dir, y), (TANK_DIR_RIGHT, 7.5), "剩余炮弹沿右方、y=7.5 飞行");
        }
        assert_eq!(broken_seen, vec![(7 * 20 + 7) as u16], "子弹应打碎 (7,7) 的砖墙且只报一次");
        assert_eq!(g.map[7 * 20 + 7], CELL_EMPTY);
        let second = second_shot_at.expect("按住开火应按冷却发第二发");
        assert!(second - T0 >= 550, "第二发不早于冷却 550ms: 实际 {}", second - T0);

        // 钢墙：挡住但不改变地图
        let (mut g, seats) = duel(6);
        let mut now = T0;
        g.map[7 * 20 + 7] = CELL_STEEL;
        g.tank_input(&"p1".into(), None, true);
        let mut blasted = false;
        for _ in 0..30 {
            now += 33;
            let step = g.tick_realtime(&seats, now);
            if let Some(t) = step.tank_tick() {
                if t.blasts.iter().any(|p| (p[0] - 7.0).abs() < 0.2) {
                    blasted = true;
                    break;
                }
            }
        }
        assert!(blasted, "炮弹应命中钢墙产生爆炸点");
        assert_eq!(g.map[7 * 20 + 7], CELL_STEEL, "钢墙不可破坏");

        // 松手停火：已发出的那发继续飞（id=1），不再产生新弹，最终飞出边界消失
        let (mut g, seats) = duel(7);
        let mut now = T0;
        g.tank_input(&"p1".into(), None, true);
        now += 33;
        let s1 = g.tick_realtime(&seats, now);
        let first = s1.into_tank_tick().unwrap();
        assert_eq!(first.bullets.len(), 1);
        assert_eq!(first.bullets[0].id, 1);
        g.tank_input(&"p1".into(), None, false);
        let mut seen_ids: std::collections::HashSet<u32> = std::collections::HashSet::new();
        for _ in 0..80 {
            now += 33;
            if let Some(t) = g.tick_realtime(&seats, now).into_tank_tick() {
                for b in t.bullets {
                    seen_ids.insert(b.id);
                }
            }
        }
        assert_eq!(seen_ids.into_iter().collect::<Vec<_>>(), vec![1], "松开开火后不再发射新弹");
        assert!(g.bullets.is_empty(), "旧弹最终飞出边界消失");
    }

    #[test]
    fn bullet_damages_lives_respawns_with_invulnerability_then_eliminates() {
        let (mut g, seats) = duel(8);
        let mut now = T0;
        g.tank_input(&"p1".into(), None, true);
        // 命中 p2（间距 3 格，约 0.27s）
        let mut hit_step: Option<RealtimeStep> = None;
        for _ in 0..20 {
            now += 33;
            let step = g.tick_realtime(&seats, now);
            if g.tanks[1].lives == 2 {
                hit_step = Some(step);
                break;
            }
        }
        let step = hit_step.expect("p2 应被击中一次");
        assert!(step.state_changed);
        assert!(step.logs.iter().any(|l| l.contains("击毁了 @p2")), "logs: {:?}", step.logs);
        let (p2_lives, p2_alive, respawn_at) = (g.tanks[1].lives, g.tanks[1].alive, g.tanks[1].respawn_at_ms);
        assert_eq!(p2_lives, 2);
        assert!(!p2_alive, "被击毁后等待重生");
        assert!(respawn_at > now);
        assert_eq!(g.tanks[0].kills, 1);
        // 停止开火，避免重生保护测试被干扰
        g.tank_input(&"p1".into(), None, false);
        // 等待重生：到 respawn_at 后恢复在场 + 无敌
        let respawn_at = { let t = &g.tanks[1]; t.respawn_at_ms };
        let _ = g.tanks[1].respawn_at_ms;
        now = respawn_at + 1;
        let step = g.tick_realtime(&seats, now);
        let tk = &step.tank_tick().unwrap().tanks[1];
        assert!(tk.alive);
        assert!(tk.invulnerable, "重生后 2 秒保护");
        assert_eq!((tk.x, tk.y), SPAWNS[1]);
        assert_eq!(tk.lives, 2);
        let invuln_until = g.tanks[1].invuln_until_ms;
        assert_eq!(invuln_until, now + INVULN_MS);

        // 保护期内炮弹穿过不受伤：把 p2 挪到 p1 正前方再次打靶
        g.place("p2", 8.0, 7.5);
        g.tank_input(&"p1".into(), None, true);
        for _ in 0..20 {
            now += 33;
            g.tick_realtime(&seats, now);
        }
        g.tank_input(&"p1".into(), None, false);
        assert_eq!(g.tanks[1].lives, 2, "保护期内不应掉命");

        // 保护期结束后再打两枪：第二条命、随后淘汰并结束
        now = invuln_until + 1;
        g.arm("p1");
        g.place("p2", 8.0, 7.5);
        // 第二枪：lives 2 → 1
        g.tank_input(&"p1".into(), None, true);
        let mut killed_once = false;
        for _ in 0..20 {
            now += 33;
            g.tick_realtime(&seats, now);
            if g.tanks[1].lives == 1 {
                killed_once = true;
                break;
            }
        }
        assert!(killed_once, "保护期结束后应再掉一命");
        g.tank_input(&"p1".into(), None, false);
        // 等重生（把 p1 移开避免阻挡出生点）
        let respawn_at = g.tanks[1].respawn_at_ms;
        g.place("p1", 5.0, 3.5);
        now = respawn_at + 1;
        g.tick_realtime(&seats, now);
        assert!(g.tanks[1].alive);
        // 第三枪：淘汰 → Finished
        now = g.tanks[1].invuln_until_ms + 1;
        g.arm("p1");
        g.place("p2", 8.0, 7.5);
        g.place("p1", 5.0, 7.5);
        g.tank_input(&"p1".into(), None, true);
        let mut finished = false;
        for _ in 0..20 {
            now += 33;
            let step = g.tick_realtime(&seats, now);
            if g.phase() == TankPhase::Finished {
                assert!(step.logs.iter().any(|l| l.contains("淘汰了 @p2")), "logs: {:?}", step.logs);
                assert!(step.logs.iter().any(|l| l.contains("游戏结束")));
                finished = true;
                break;
            }
        }
        assert!(finished, "第三条命被打掉后应结束");
        assert_eq!(g.winner.as_deref(), Some("p1"));
        assert_eq!(g.tanks[1].lives, 0);
        assert!(!g.tanks[1].alive);
        assert!(!g.needs_realtime());
        let GameView::Tank(v) = g.view_for(&seats, &seats[0], &"p2".into()) else { panic!() };
        assert_eq!(v.phase, TankPhase::Finished);
        assert_eq!(v.winner.as_deref(), Some("p1"));
        assert!(v.result_text.unwrap().contains("淘汰"));
        assert!(!v.can_start, "p2 不是房主");
        let GameView::Tank(vh) = g.view_for(&seats, &seats[0], &"p1".into()) else { panic!() };
        assert!(vh.can_start, "房主结束后可以再来一局");
        // 再来一局：命数/位置/胜者重置
        let logs = g.handle(&seats, &seats[0], &seats[0], GameAction::Start, now + 5000).unwrap();
        assert!(logs[0].contains("坦克大战开始"));
        assert_eq!(g.phase(), TankPhase::Playing);
        assert!(g.tanks.iter().all(|t| t.alive && t.lives == 3 && t.kills == 0));
        assert!(g.winner.is_none());
    }

    #[test]
    fn simultaneous_elimination_is_draw() {
        let (mut g, seats) = fresh_started(9, T0);
        g.map = vec![CELL_EMPTY; 300];
        g.place("p1", 5.0, 7.5);
        g.place("p2", 8.0, 7.5);
        g.arm("p1");
        g.arm("p2");
        g.tanks[0].lives = 1;
        g.tanks[1].lives = 1;
        // 面对面开火：两发子弹同时命中（对称局面）
        // 让 p2 朝左
        g.tanks[1].dir = TANK_DIR_LEFT;
        g.tank_input(&"p1".into(), Some(TANK_DIR_RIGHT), true);
        g.tank_input(&"p2".into(), Some(TANK_DIR_LEFT), true);
        let mut now = T0;
        let mut done = false;
        for _ in 0..30 {
            now += 33;
            g.tick_realtime(&seats, now);
            if g.phase() == TankPhase::Finished {
                done = true;
                break;
            }
        }
        assert!(done);
        assert_eq!(g.tanks[0].lives, 0);
        assert_eq!(g.tanks[1].lives, 0);
        assert!(g.winner.is_none(), "同归于尽平局");
        assert!(g.result_text.as_deref().unwrap().contains("平局"));
    }

    #[test]
    fn timeout_ranks_by_lives_then_kills_or_draws() {
        // p1 剩 3 命 p2 剩 2 命 → p1 胜
        let (mut g, seats) = fresh_started(10, T0);
        g.map = vec![CELL_EMPTY; 300];
        g.tanks[1].lives = 2;
        let deadline = g.deadline_ms;
        let mut now = deadline;
        let step = g.tick_realtime(&seats, now);
        assert_eq!(g.phase(), TankPhase::Finished);
        assert_eq!(g.winner.as_deref(), Some("p1"));
        assert!(step.logs.iter().any(|l| l.contains("时间到")));
        assert!(g.result_text.as_deref().unwrap().contains("时间到"));
        let _ = &mut now;
        // 命数相同、击毁数不同 → 击毁多者胜
        let (mut g, seats) = fresh_started(11, T0);
        g.tanks[0].kills = 2;
        g.tick_realtime(&seats, g.deadline_ms);
        assert_eq!(g.winner.as_deref(), Some("p1"));
        // 命数与击毁都相同 → 平局
        let (mut g, seats) = fresh_started(12, T0);
        g.tick_realtime(&seats, g.deadline_ms);
        assert_eq!(g.phase(), TankPhase::Finished);
        assert!(g.winner.is_none());
        assert!(g.result_text.as_deref().unwrap().contains("平局"));
    }

    #[test]
    fn removing_player_while_playing_ends_game_with_remaining_winner() {
        let (mut g, seats) = duel(13);
        let logs = g.on_player_removed(&seats[1..], &"p2".into(), T0 + 1000);
        assert_eq!(g.phase(), TankPhase::Finished);
        assert_eq!(g.winner.as_deref(), Some("p1"));
        assert!(logs.iter().any(|l| l.contains("获胜")), "logs: {:?}", logs);
        // 大厅/结束后移除不报错
        let mut g2 = TankGame::new(1);
        assert!(g2.on_player_removed(&seats, &"p2".into(), T0).is_empty());
        // 观战者/非参战者被移除不影响对局
        let (mut g, seats) = duel(14);
        assert!(g.on_player_removed(&seats, &"p9".into(), T0).is_empty());
        assert_eq!(g.phase(), TankPhase::Playing);
    }

    #[test]
    fn view_and_light_snapshot_share_entities_and_tick_seq_advances() {
        let (mut g, seats) = fresh_started(15, T0);
        // 清掉房间里的随机墙，避免出生点被挡（出生点本来就空，这里顺带测 tick 载荷）
        let mut now = T0;
        let step = g.run(&seats, &mut now, 66);
        let tick = step.into_tank_tick().unwrap();
        assert!(tick.seq >= 2);
        assert_eq!(tick.now_ms, now);
        assert_eq!(tick.tanks.len(), 2);
        let GameView::Tank(v) = g.view_for(&seats, &seats[0], &seats[0]) else { panic!() };
        assert_eq!(v.seq, g.seq);
        assert_eq!(v.tanks.len(), 2);
        // 视图里的实体与最新 tick 一致（位置/命数/朝向）
        for (a, b) in v.tanks.iter().zip(tick.tanks.iter()) {
            assert_eq!(a.player, b.player);
            assert!((a.x - b.x).abs() < 1e-6 && (a.y - b.y).abs() < 1e-6);
            assert_eq!(a.lives, b.lives);
        }
        // 非参战者的 you_are_player 为 false
        let GameView::Tank(v) = g.view_for(&seats, &seats[0], &"p9".into()) else { panic!() };
        assert!(!v.you_are_player);
    }

    #[test]
    fn outcome_awards_winner_loser_and_draw_then_taken_once() {
        // 淘汰判胜：胜者 +30、其余参战者 +10
        let (mut g, seats) = duel(21);
        g.tanks[1].lives = 1;
        let mut now = T0;
        g.tank_input(&"p1".into(), None, true);
        for _ in 0..30 {
            now += 33;
            g.tick_realtime(&seats, now);
            if g.phase() == TankPhase::Finished {
                break;
            }
        }
        assert_eq!(g.phase(), TankPhase::Finished);
        let out = g.take_outcome().expect("淘汰后应有结算");
        assert_eq!(out.winner.as_deref(), Some("p1"));
        assert_eq!(
            out.awards.iter().map(|a| (a.player.as_str(), a.points)).collect::<Vec<_>>(),
            vec![("p1", POINTS_WIN), ("p2", POINTS_LOSE)]
        );
        assert!(out.detail.as_deref().unwrap_or("").contains("淘汰"));
        assert!(g.take_outcome().is_none(), "同一局只结算一次");

        // 再来一局不会取到旧结算
        g.handle(&seats, &seats[0], &seats[0], GameAction::Start, now + 1_000).unwrap();
        assert!(g.take_outcome().is_none());

        // 同归于尽：各 +15
        let (mut g, seats) = duel(22);
        g.tanks[0].lives = 1;
        g.tanks[1].lives = 1;
        g.tanks[1].dir = TANK_DIR_LEFT;
        g.tank_input(&"p1".into(), Some(TANK_DIR_RIGHT), true);
        g.tank_input(&"p2".into(), Some(TANK_DIR_LEFT), true);
        let mut now = T0;
        for _ in 0..30 {
            now += 33;
            g.tick_realtime(&seats, now);
            if g.phase() == TankPhase::Finished {
                break;
            }
        }
        assert_eq!(g.phase(), TankPhase::Finished);
        assert!(g.winner.is_none(), "同归于尽平局");
        let out = g.take_outcome().expect("平局也应有结算");
        assert!(out.winner.is_none());
        assert_eq!(out.awards.len(), 2);
        assert!(out.awards.iter().all(|a| a.points == POINTS_DRAW), "平局各 +15");
    }

    #[test]
    fn rules_can_be_set_by_host_in_lobby_or_finished_only() {
        let seats = seats2();
        let mut g = TankGame::new(31);
        // 非房主不能改规则
        assert_eq!(
            g.handle(&seats, &seats[0], &"p2".into(), GameAction::SetTankRules { mode: TankMode::Kills, kill_target: 3, map: 2 }, 0)
                .unwrap_err()
                .code,
            "not_host"
        );
        // 房主在大厅设置：目标钳制到 1..=20，地图 0..=3（越界视为随机）
        let logs = g
            .handle(&seats, &seats[0], &seats[0], GameAction::SetTankRules { mode: TankMode::Kills, kill_target: 0, map: 2 }, 1_000)
            .unwrap();
        assert!(logs[0].contains("先到 1 杀") && logs[0].contains("地图 2"), "logs: {logs:?}");
        let GameView::Tank(v) = g.view_for(&seats, &seats[0], &seats[1].clone()) else { panic!() };
        assert_eq!((v.mode, v.kill_target, v.map_setting), (TankMode::Kills, 1, 2));
        assert!(!v.can_config && !v.can_start, "非房主不能改规则/开始");
        g.handle(&seats, &seats[0], &seats[0], GameAction::SetTankRules { mode: TankMode::Elimination, kill_target: 99, map: 9 }, 1_100)
            .unwrap();
        let GameView::Tank(v2) = g.view_for(&seats, &seats[0], &seats[0]) else { panic!() };
        assert_eq!(
            (v2.mode, v2.kill_target, v2.map_setting, v2.can_config),
            (TankMode::Elimination, TANK_KILL_TARGET_MAX, 0, true)
        );

        // 固定地图：map_setting = 2 → 开局用第二张图；对局中不能再改规则
        g.handle(&seats, &seats[0], &seats[0], GameAction::SetTankRules { mode: TankMode::Kills, kill_target: 3, map: 2 }, 1_200).unwrap();
        let logs = g.handle(&seats, &seats[0], &seats[0], GameAction::Start, T0).unwrap();
        assert!(logs[0].contains("先到 3 杀") && logs[0].contains("地图 2"), "logs: {logs:?}");
        assert_eq!(g.map_idx, 1, "map_setting=2 用第二张地图");
        assert_eq!(g.map, map_cells(1));
        assert_eq!(
            g.handle(&seats, &seats[0], &seats[0], GameAction::SetTankRules { mode: TankMode::Elimination, kill_target: 5, map: 0 }, T0 + 10)
                .unwrap_err()
                .code,
            "wrong_phase"
        );
        // 固定地图 3
        let mut g2 = TankGame::new(32);
        g2.handle(&seats, &seats[0], &seats[0], GameAction::SetTankRules { mode: TankMode::Elimination, kill_target: 5, map: 3 }, 0).unwrap();
        g2.handle(&seats, &seats[0], &seats[0], GameAction::Start, T0).unwrap();
        assert_eq!(g2.map_idx, 2);
    }

    #[test]
    fn kills_mode_respawns_without_losing_lives_and_ends_at_target() {
        let seats = seats2();
        let mut g = TankGame::new(33);
        g.handle(&seats, &seats[0], &seats[0], GameAction::SetTankRules { mode: TankMode::Kills, kill_target: 2, map: 0 }, 0).unwrap();
        g.handle(&seats, &seats[0], &seats[0], GameAction::Start, T0).unwrap();
        g.map = vec![CELL_EMPTY; 300];
        g.place("p1", 5.0, 7.5);
        g.place("p2", 8.0, 7.5);
        g.arm("p1");
        g.arm("p2");
        let mut now = T0;
        g.tank_input(&"p1".into(), None, true);
        for _ in 0..20 {
            now += 33;
            g.tick_realtime(&seats, now);
            if g.tanks[0].kills == 1 {
                break;
            }
        }
        assert_eq!(g.phase(), TankPhase::Playing, "先到 2 杀：第一次击毁还不结束");
        assert_eq!(g.tanks[0].kills, 1);
        assert_eq!(g.tanks[1].lives, TANK_LIVES, "击杀模式不扣命");
        assert!(!g.tanks[1].alive, "被击毁后等待重生");
        assert!(g.tanks[1].respawn_at_ms > now);
        g.tank_input(&"p1".into(), None, false);

        // 等重生 + 结束保护，再打一枪 → 达到目标 2 杀，p1 胜
        now = g.tanks[1].respawn_at_ms + 1;
        g.tick_realtime(&seats, now);
        assert!(g.tanks[1].alive);
        g.tanks[1].invuln_until_ms = 0;
        g.place("p2", 8.0, 7.5);
        g.place("p1", 5.0, 7.5);
        g.arm("p1");
        g.tank_input(&"p1".into(), None, true);
        for _ in 0..20 {
            now += 33;
            g.tick_realtime(&seats, now);
            if g.phase() == TankPhase::Finished {
                break;
            }
        }
        assert_eq!(g.phase(), TankPhase::Finished);
        assert_eq!(g.tanks[0].kills, 2);
        assert_eq!(g.winner.as_deref(), Some("p1"));
        assert!(g.result_text.as_deref().unwrap_or("").contains("2 次击毁"), "result: {:?}", g.result_text);
        assert_eq!(g.tanks[1].lives, TANK_LIVES, "击杀模式不扣命");
        let out = g.take_outcome().expect("结算");
        assert_eq!(out.winner.as_deref(), Some("p1"));
        assert!(out.awards.iter().any(|a| a.player == "p1" && a.points == POINTS_WIN));
        assert!(out.awards.iter().any(|a| a.player == "p2" && a.points == POINTS_LOSE));

        // 超时按击毁数判定；并列则平局
        let mut g3 = TankGame::new(34);
        g3.handle(&seats, &seats[0], &seats[0], GameAction::SetTankRules { mode: TankMode::Kills, kill_target: 5, map: 0 }, 0).unwrap();
        g3.handle(&seats, &seats[0], &seats[0], GameAction::Start, T0).unwrap();
        g3.tanks[0].kills = 2;
        g3.tanks[1].kills = 1;
        g3.tick_realtime(&seats, T0 + TANK_ROUND_MS);
        assert_eq!(g3.phase(), TankPhase::Finished);
        assert_eq!(g3.winner.as_deref(), Some("p1"));
        assert!(g3.result_text.as_deref().unwrap_or("").contains("击毁数"));
        let mut g4 = TankGame::new(35);
        g4.handle(&seats, &seats[0], &seats[0], GameAction::SetTankRules { mode: TankMode::Kills, kill_target: 5, map: 0 }, 0).unwrap();
        g4.handle(&seats, &seats[0], &seats[0], GameAction::Start, T0).unwrap();
        g4.tick_realtime(&seats, T0 + TANK_ROUND_MS);
        assert_eq!(g4.phase(), TankPhase::Finished);
        assert!(g4.winner.is_none(), "击毁数并列平局");
    }

    #[test]
    fn split_simulation_keeps_ordered_bricks_and_blasts_until_publish() {
        let (mut g,seats)=duel(5);
        let first=7*20+7;
        let second=6*20+7;
        g.map[first]=CELL_BRICK;g.map[second]=CELL_BRICK;
        g.bullets.push(Bullet{id:1,owner:seats[0].clone(),x:6.85,y:7.5,dir:TANK_DIR_RIGHT,born_ms:T0});
        let a=g.simulate_realtime(&seats,T0+16,false);
        assert!(a.frame.is_none());
        assert_eq!(g.map[first],CELL_EMPTY);
        assert_eq!(g.seq,0,"the simulation pulse does not consume a network sequence");
        g.bullets.push(Bullet{id:2,owner:seats[0].clone(),x:6.85,y:6.5,dir:TANK_DIR_RIGHT,born_ms:T0});
        let b=g.simulate_realtime(&seats,T0+33,true).into_tank_tick().unwrap();
        assert_eq!(b.seq,1);assert_eq!(b.broken,vec![first as u16,second as u16]);assert_eq!(b.blasts.len(),2);
        assert_eq!(g.map[second],CELL_EMPTY);
        let c=g.simulate_realtime(&seats,T0+50,true).into_tank_tick().unwrap();
        assert_eq!(c.seq,2);assert!(c.broken.is_empty()&&c.blasts.is_empty(),"delivered deltas are never replayed");

        let third=5*20+7;
        g.map[third]=CELL_BRICK;
        g.bullets.push(Bullet{id:3,owner:seats[0].clone(),x:6.85,y:5.5,dir:TANK_DIR_RIGHT,born_ms:T0});
        assert!(g.simulate_realtime(&seats,T0+67,false).frame.is_none());
        let Some(RealtimeFrame::Tank(last))=g.flush_realtime()else{panic!("pending event was lost")};
        assert_eq!(last.seq,3);assert_eq!(last.now_ms,T0+67);assert_eq!(last.broken,vec![third as u16]);
        assert!(g.flush_realtime().is_none());
    }

    #[test]
    fn terminal_tank_half_step_publishes_and_settles_once() {
        let (mut g,seats)=duel(5);
        g.tanks[1].lives=1;
        g.bullets.push(Bullet{id:1,owner:seats[0].clone(),x:7.55,y:7.5,dir:TANK_DIR_RIGHT,born_ms:T0});
        let step=g.simulate_realtime(&seats,T0+17,false);
        assert!(step.state_changed);assert_eq!(g.phase,TankPhase::Finished);
        let last=step.into_tank_tick().unwrap();assert_eq!(last.seq,1);assert_eq!(last.blasts.len(),1);
        assert_eq!(g.take_outcome().unwrap().winner,Some(seats[0].clone()));assert!(g.take_outcome().is_none());
        assert!(g.flush_realtime().is_none());
    }

}
