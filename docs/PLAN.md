# 联机网页小游戏厅（Rust + Axum）— 项目规划与需求

> 一条链接扔进群里，点开就能玩。服务端权威状态机，浏览器只负责渲染与输入。

## 1. 目标与非目标

**目标**
- 一个二进制同时提供页面与 WebSocket，部署后得到 `https://xxx/room/ABCD12` 这样的分享链接。
- 房间即开即用：不需要注册，输入昵称即可，断线后凭本地保存的凭证自动回到原座位与原牌局。
- 游戏规则全部在 Rust 侧判定（服务端权威），客户端不持有可信状态。
- 第一版可玩：**五子棋（15×15 无禁手）**、**你画我猜（3–8 人）**。
- 架构上留出扩展位：新增游戏只需实现一个 trait + 一份前端视图。

**非目标（本版不做）**
- 账号体系、持久化数据库、天梯/匹配、语音。
- 作弊对抗级别的高强度限流（只做基本频率限制与输入校验）。
- 谁主卧底 / 象棋 / 德州扑克：列入二期（见 §9）。德州扑克有边池与牌型比较，工作量约等于前两个之和；象棋需要完整的将军/应将/困毙判定与长将规则，都放到状态机稳定之后。

## 2. 前期调研（GitHub 参考）

| 项目 | 用到的点 | 不直接采用的点 |
|---|---|---|
| `GoddoNebianU/ball-fighting` | 房间邀请链接 `/rooms/<id>`、断线保留 30s 会话、凭 token 恢复、心跳、对局内聊天节流 | WebTransport/UDP、二进制快照：实时动作游戏才有必要，回合制用全量 JSON 快照即可 |
| `almondyoung/wuziqi` | Axum WebSocket 五子棋的 `ClientMessage/ServerMessage` 划分、房间广播、15×15 棋盘与 `PlaceStone{r,c}` | 它带 AI/复盘/Postgres，本版不要；AI 可作为二期扩展 |
| `en-parlant-relay`（En Parlant~ 文档） | 6 位房间码、剔除易混淆字符（0/O/1/I/L）、空闲房间 30 分钟清理、60s 周期清扫 | socket.io 依赖；本版用裸 WebSocket + 自己写的 JSON 协议 |
| `wty-gogo/boardgame` | Rust 后端 + 前端分离的目录组织、`room create/join/leave` 事件流 | WebRTC 降级双通道对本场景是额外复杂度；全量快照同步足够 |

结论：用 **axum 原生 WebSocket + 每房间单锁状态机 + 全量快照广播 + token 重连**，不引 socket.io、不引 WebRTC、不引数据库。

## 3. 技术选型

| 层 | 选型 | 说明 |
|---|---|---|
| 语言/运行时 | Rust stable，Tokio | |
| Web 框架 | `axum` 0.8（`ws` feature） | 原生 WebSocket 与普通 WebSocket 帧支持 |
| 静态资源 | `tower-http` 的 `ServeDir` | 与 WS 同端口，避免跨域与 CORS |
| 序列化 | `serde` + `serde_json` | 协议消息为带 `type` 标签的枚举 |
| 随机与房间码 | `rand`，自写 6 位房间码 | 字符表剔除 `0 O 1 I L` |
| 日志 | `tracing` + `tracing-subscriber` | |
| 前端 | **纯 HTML + 原生 ES Module JS + CSS，无构建步骤** | 见下方取舍 |
| 测试 | `cargo test`（状态机单测）+ `node scripts/smoke.mjs`（端到端 WS 冒烟，Node 22 自带 WebSocket） | |

### 前端为什么不用 Leptos / Dioxus

两者都能做，但对本项目的收益不抵成本：
1. 需要额外工具链（`trunk` / `cargo-leptos`）、`wasm32-unknown-unknown` 目标与 `wasm-bindgen`，构建产物在几百 KB 到 MB 级；本机 C 盘仅剩 2.8 GB，Rust 工具链与 WASM 构建缓存都吃空间。
2. 本项目的交互重心是 Canvas 绘制（画板、棋盘）与高频 DOM 局部更新，Rust/WASM 侧仍需与 JS Canvas API 打交道，优势不明显。
3. 纯静态前端由服务端同目录托管，改动即时生效，也便于以后把前端迁到任意框架而不动协议。

前端只做两件事：渲染服务端下发的 `room_state`，以及把用户操作转成 `action` 发出。**浏览器不存任何权威游戏状态**。

## 4. 工程结构

```
04-rust-pro-2/
├── Cargo.toml                 # workspace
├── crates/
│   ├── protocol/              # 线协议：ClientMsg / ServerMsg / RoomView / 各游戏 View 类型
│   ├── engine/                # 纯逻辑状态机（零 IO、零 async）：gomoku, draw_guess, 房间无关
│   └── server/                # axum：房间注册表、连接/会话、重连、心跳、定时清扫、静态托管
├── web/                       # index.html, app.js, ws.js, games/*.js, style.css
├── docs/PLAN.md
└── scripts/
    ├── dev.sh                 # 本地启动（cargo run）
    └── smoke.mjs              # 端到端冒烟：建房→加入→对局→断线→重连→恢复
```

依赖方向：`server → engine → protocol`，`engine` 不依赖 `tokio/axum`。所有规则判断都能在没有网络的情况下单测。

## 5. 核心设计

### 5.1 房间与玩家模型

```
Room {
  id: String              // 6 位房间码，大写，剔除易混淆字符
  host: PlayerId
  players: Vec<PlayerSlot> // 座位顺序即加入顺序
  game: Option<ActiveGame>
  created_at, updated_at
}
PlayerSlot {
  id, name, color
  token: String           // 重连凭证，64 位十六进制随机数，只发给本人
  conn: Option<ConnId>    // None = 离线
  offline_since: Option<Instant>
}
```

- 一个 WebSocket 连接绑定一个 `(RoomId, PlayerId)`。房间状态用 `tokio::sync::Mutex<Room>` 保护；注册表 `Arc<Mutex<HashMap<RoomId, Arc<Mutex<Room>>>>>`。
- 任何变更后 `broadcast()`：对每个在线玩家单独生成 `RoomView`（**按玩家裁剪**），推 `room_state`。回合制游戏的下发体积很小，全量快照比增量补丁更不容易出分叉 bug。

### 5.2 状态机（engine）

```rust
pub trait Game: Send {
    fn kind(&self) -> GameKind;
    fn handle(&mut self, players: &[PlayerId], actor: &PlayerId, action: Action, now: u64) -> Result<Vec<GameEvent>, GameError>;
    fn tick(&mut self, now: u64) -> ();                 // 计时推进
    fn view_for(&self, players: &[PlayerId], actor: &PlayerId) -> View; // 裁剪视图
    fn needs_tick(&self) -> bool;                       // 是否需要每秒驱动
}
```

- `now`（Unix 秒）由外部传入，engine 内部不读系统时钟，测试可注入假时间。
- `View` 会被序列化成 `room_state.game`，每种游戏一个结构体。敏感信息（你画我猜的词）不在 `view_for(猜者)` 里出现，这是编译期结构决定的而非字符串过滤。
- `Action` 为游戏内动作枚举；`GameEvent` 是给房间层记日志/弹 toast 的瞬时事件（`PlayerJoined` 等由房间层自己产生）。

#### 五子棋 `gomoku`
状态：`board[15][15]: Option<Stone>`，`turn: Stone`，`phase: Playing | Won{winner, line} | Draw`，`ready: HashSet<PlayerId>`（再来一局）。
规则：
- 仅 2 人。座位 0 执黑先手，座位 1 执白；第 3 人进入为观战（只读 view，`you` 无座位）。
- `Place{r,c}`：校验对局中、轮到你、格子为空、坐标合法。落子后检查过该点的四方向连续同色数 ≥5 即胜，棋盘满为和。
- `Resign`：当前方认输，对手胜。
- `UndoRequest` / `UndoAnswer{accept}`：悔棋。仅在自己回合、历史 ≥2 手时可申请；对手同意后撤回最近两手（对手应手 + 自己的上一手），仍由申请方落子；对手拒绝或申请方取消则保持原盘；等待回应期间禁止落子；一局结束后历史清空。
- `Rematch{ready}`：两方都 ready 后清盘重开（黑白互换），清理 ready。
- 断线不阻塞：回合仍在断线者手里，等待其重连；离线状态在 `players[].online` 体现。

#### 你画我猜 `draw_guess`
状态：`phase: Lobby | Choosing | Drawing | Reveal | Finished`；`round, max_rounds(默认3)`；`drawer_idx`；`word: Option<String>`；`strokes: Vec<Stroke>`（`points: Vec<(f32,f32)>` 归一化 0..1，`color`, `width`, `is_clear` 简化为整段清空用 `clear` 标志位）；`guesses: Vec<GuessLog>`；`scores: HashMap<PlayerId,u32>`；`deadline`。
规则：
- 3–8 人，房主 `Start` 后进入 Choosing：画手在 3 个候选词中选一个（`PickWord{index}`），若 15s 未选则服务端随机选。选完后 `Drawing`，`deadline = now + 90s`（可配 60/90/120）。
- 画手收到 `Draw{stroke}`：只能画手发；追加到 `strokes` 并广播（作为增量 `draw` 消息实时广播，同时也保留在快照里供重连重绘）。`Clear` 清空画布。
- 猜者发 `Guess{text}`：归一化（去空白、转小写、去标点）后与 `word` 比较。**精确匹配**才得分（不做模糊匹配，避免歧义）：
  - 第一个猜中得 100 分，第二个 80，第三个 60，之后 40；画手在有人猜中时每次 +30（累计到 90 封顶或按人数）。
  - 猜中者的 `GuessLog` 对该词**不再显示内容**（防止泄露给尚未猜中的人）——只在视图里保留「XX 猜中了」。
  - 错误猜测作为普通聊天显示给所有未猜中的人；已猜中的人可见内容。
  - 画手不能猜自己的词；不能连续刷屏（服务端 300ms 节流）。
- 所有猜者都猜中，或时间到，进入 `Reveal`（公布词与得分，停 5s），然后轮换画手进入下一轮 Choosing；`round > max_rounds` 进入 `Finished`，展示排行榜，房主可 `StartAgain`。
- 中途加入者：如果在 Drawing，作为未猜中猜者加入下一轮起计分；本局只观战。
- 断线：画手断线则该轮继续计时，超时后正常结算；玩家重连恢复视图（含完整 strokes、当前阶段、剩余时间，**画面用归一化坐标重绘**）。

### 5.3 线协议（JSON）

客户端 → 服务端：
```jsonc
{ "type": "hello", "name": "小明", "room": "K7M2QX", "token": "可选，重连时带" }
{ "type": "create", "game": "gomoku" | "draw_guess", "name": "小明" }
{ "type": "join", "room": "K7M2QX", "name": "小明", "token": null }
{ "type": "action", "action": { "type": "place", "r": 7, "c": 7 } }   // 或 resign / rematch / start / pick_word / draw / clear / guess
{ "type": "chat", "text": "..." }
{ "type": "leave" }
{ "type": "ping" }
```
服务端 → 客户端：
```jsonc
{ "type": "welcome", "player_id": "p3", "token": "...", "room": "K7M2QX" }
{ "type": "room_state", "state": { "room", "host", "players":[{id,name,online,score}], "you", "game_kind", "game": {...} } }
{ "type": "event", "kind": "toast" | "log", "text": "..." }
{ "type": "draw", "stroke": {...} }        // 你画我猜画手增量广播（实时性）
{ "type": "error", "code": "room_full" | "bad_action" | ..., "message": "..." }
{ "type": "pong" }
```

错误码：`room_not_found`, `room_full`（单房上限 8 人；五子棋超过 2 人转为观战而非拒绝）, `bad_name`（空名或 >16 字符）, `bad_action`, `not_in_room`, `throttled`。

### 5.4 断线重连

1. 客户端在 `welcome` 时把 `{room, token}` 写入 `sessionStorage`（按标签页隔离：刷新页面自动恢复座位；新开标签页则是新玩家；重开标签页则重新入座）。
2. WS 断开后，`js/net.js` 以退避序列 `0.4s, 0.8s, 1.6s, 3s, 5s…（上限 5s）` 重连到 `/ws`，首条消息发 `join{room, token}`。
3. 服务端 `join` 带 token：在房间内按 `token` 查找槽位，命中则**原地复用座位**（保留座位号、颜色、分数、游戏内身份），把 `conn` 指向新连接，清 `offline_since`，回 `welcome` + 全量 `room_state`。原连接若还在，先踢掉旧连接（防止两台设备抢座）。
4. 未带 token 或 token 不匹配：新建座位加入（若房间已开局：五子棋为观战，你画我猜下一轮起参与）。
5. 浏览器 `online` 事件或连接断开时立即触发一次重连；回到页面可见时也检查。
6. 服务端对断线玩家宽容但不永久保留：`offline_since` 超过 `OFFLINE_KEEP=180s` 由清扫任务移除；房主离开/被移除则房主移交给下一个在线玩家。断线期间游戏状态不变（回合制），你画我猜画手断线则由计时自然推进到结算。
7. 空房（无玩家）立刻回收；闲置房间（30 分钟无操作）由清扫回收。
8. 心跳：服务端每 15s 发协议层 WS Ping 帧，连续 45s 未收到 Pong/任何帧则断开连接（走上面的重连链路）。应用层 `ping/pong` 兼容非浏览器客户端。

### 5.5 广播与并发

- 每个房间一个 `broadcast` 函数：克隆玩家列表 → 释放锁 → 并发 `send`（每个连接一个 mpsc 有界队列，满则丢弃旧 `room_state` 并入队最新，避免慢客户端拖垮房间）。第一版简化为 `try_send`，满即踢连接重连。
- 连接任务模型：每连接一个读任务 + 一个写任务（分别持有 `SplitSink/SplitStream`），写任务从 `mpsc::Receiver` 取消息；心跳与清扫由全局定时任务驱动。
- 定时 tick 任务每 1s 遍历 `needs_tick()` 的房间调用 `tick(now)`，有变化再广播；每 10s 执行一次清理（离线超时、闲置房间、空房）。

## 6. 前端页面

- `/` 首页：昵称输入，选择游戏「五子棋 / 你画我猜」→ 创建房间；或输入 6 位房间码加入。
- `/r/<room>`：房间页（路由由前端读取 path）。单页 `index.html`，视图按 `game_kind` 切换：
  - 公共：顶部房间码（一键复制链接）、玩家列表（在线/离线灰点、分数）、连接状态条（重连中…）、底部事件日志/聊天输入。
  - 五子棋：Canvas 或 CSS 网格棋盘 15×15，落子动画省略，最后一手标记；认输/再来一局按钮；观战者只读。
  - 你画我猜：Canvas 画板（鼠标+触摸），调色板 8 色 + 3 档笔宽 + 清空；画手显示词和「换一个词/选词」面板，猜者显示输入框与「已猜中（旁观）」状态；侧栏显示猜词记录、计分板、倒计时环/条。
- 移动端：viewport 自适应，棋盘与画板按正方形最大内接缩放，坐标用 `getBoundingClientRect` 归一化。
- 视觉：深色底、一张卡片式布局、无第三方 UI 库、无构建。**不做花哨动效**。

## 7. 验收标准（Definition of Done）

- [ ] `cargo test` 通过：五子棋横/竖/斜五连判胜、非法落子被拒、认输、双方 ready 重开；你画我猜猜词归一化、首猜 100/次猜 80 计分、画手不能猜、对猜者视图不含词、超时推进。
- [ ] `node scripts/smoke.mjs` 通过（对真实进程）：两个客户端建房/加入/对弈到分胜负；第三个客户端断线 → 用 token 重连 → 收到 `welcome` 且座位与分数保留；房间码非法返回 `room_not_found`。
- [ ] 浏览器手测：两个标签页开五子棋可完整对局；三个标签页开你画我猜可画、猜、计分、轮换；刷新页面后回到原局（在离线保留窗口内）。
- [ ] 单进程 `party-server` 在端口 `PORT`（默认 3000）同时服务页面与 WS；`--release` 二进制可拷贝运行。
- [ ] 生成公网可达的分享链接（本地隧道或平台部署），在浏览器验证两个设备可对局。

## 8. 里程碑

| 阶段 | 内容 | 产出 |
|---|---|---|
| M0 | 工具链与骨架：workspace、protocol、server 起 HTTP+WS 回显、静态页 | `cargo run` 能打开首页 |
| M1 | 房间与会话：create/join/leave、广播快照、token 重连、心跳、清扫 | 两人能互见、刷新型重连 |
| M2 | 五子棋状态机 + 前端棋盘 | 完整对局 |
| M3 | 你画我猜状态机 + 前端画板 | 3 人完整一局 |
| M4 | 单测、WS 冒烟脚本、README、部署与链接验证 | DoD 全部勾选 |

## 9. 二期候选与扩展方式

新增游戏 = `engine` 里加一个模块（`impl Game`）+ `protocol` 里加 View/Action + `web/games/<name>.js` 渲染函数，房间与重连代码不动。

- **谁是卧底**（3–8 人，最简单）：词库、描述轮、投票、票数最高出局、平票重投；视图裁剪要求与「你画我猜」一致，已验证的模式可复用。
- **象棋**：完整走子规则、将军/应将/将死/困毙、长将限制；engine 纯逻辑，适合写大量单测。
- **德州扑克**：需要加筹码、盲注、下注轮状态机、边池、7 选 5 牌型比较；建议独立模块并先写牌型评估器测试。
- 其他：AI 托管（断线后由简单 AI 接替五子棋）、房间内聊天诗句过滤、房间列表页、自定义词库。

## 10. 实施记录（2026-12-23）

已按 M0–M4 完成并通过验证：

- 位置：`crates/protocol`（线协议）、`crates/engine`（状态机，24 个单测）、`crates/server`（axum，房间/连接/重连/心跳/清扫）、`web`（纯静态前端）。
- 与规划的差异：
  - 重连凭证存 `sessionStorage` 而非 `localStorage`，避免同浏览器多标签页互相顶号（同机双开测局更顺手）。
  - 昵称自身存 `localStorage`（`party.name`）。
  - 房间编码逻辑集中在 `ws.rs`（`Create`/`Join`/`Action`/`Draw`/`Guess`/`Leave`），`room.rs` 只保留房间数据与广播。
- 验证结果：
  - `cargo test --workspace`：engine 24 项通过。
  - `node scripts/smoke.mjs`：50 项断言通过（本地与公网隧道均通过），覆盖五子棋完整对局/判胜/断线重连/再来一局换色、你画我猜 3 人完整流程与计分、错误码与 ping/pong。
  - `node scripts/ui-e2e.mjs`（无头 Chrome + CDP）：24 项断言通过（本地与公网链接均通过），覆盖真实页面点击落子、刷新自动重连、画板笔画同步（像素级验证）、猜词输入、计分。
  - 公网链接：本机 cpolar 既有 `website` 隧道（本地 8080 → `https://4d6d6e32.r55.cpolar.top`），`PORT=8080` 启动 release 二进制即可通过该链接访问；浏览器端到端已在此链接上验证。
- 已知限制：部署依赖本机常开与隧道进程；无账号/持久化（服务重启房间清空）；德州扑克/谁是卧底/象棋仍在二期候选。

## 11. 追加变更（2026-12-23 晚）

1. **工具链迁回 C 盘**：用户确认 C 盘空间足够后，把 `CARGO_HOME` / `RUSTUP_HOME` 从 `F:` 迁回默认 `C://Users//gzc//.cargo`、`C://Users//gzc//.rustup`，`cargo\bin` 写入用户 PATH；`CARGO_TARGET_DIR` 改到 C 盘 SSD 的 `C://cargo-target//04-rust-pro-2`（构建不再读机械盘 F:）。旧 `F://rust-home` 与 `F://04-rust-pro-2//target` 已删除；`scripts/env.sh` 仅补 PATH 与 target 目录。
2. **五子棋悔棋**：
   - 协议：`GameAction::UndoRequest`、`GameAction::UndoAnswer { accept }`；`GomokuView.undo_request: Option<PlayerId>`；`can_place` 在等待回应期间为 false。
   - 规则：只能在自己的回合、已有 ≥2 手时申请；对手同意 → 按落子历史撤回最近两手，`last_move` 回退到上一手，仍由申请方落子；对手拒绝或申请方取消（`UndoAnswer{accept:false}` 作为发起人发送）→ 保持原盘；等待回应期间双方都不能落子（返回 `undo_pending`）；换局/认输/有人离开时清空请求与历史。
   - 前端：对局中显示「悔棋」按钮（非自己回合或无棋可悔时禁用）；等待时发起方看到「已申请悔棋…取消」，对手看到「同意 / 拒绝」；日志与 toast 提示。
   - 测试：engine 27 项（新增 3 项悔棋用例）；`smoke.mjs` 60 项断言（新增同意撤回、拒绝保持、等待期间禁止落子）；`ui-e2e.mjs` 28 项断言（新增空盘禁用、申请/同意/撤回后状态与日志）。本地与公网链接均通过；release 与 8080 服务已更新。

## 12. 追加变更（2026-12-23 深夜）：五子棋限时（总限时 + 每步限时，可设置）

- **语义**：总限时 = 整局共用倒计时；每步限时 = 轮到走棋的一方的单步倒计时（换手即重新计时，不重置总限时）。任一超时 → 轮到走棋的一方判负（`GomokuPhase::Won { winner: 对手, line: [] }`，`result_text` 注明「每步限时 / 总限时」）。0 表示不限。默认 总限时 600 秒 / 每步 30 秒；上限钳制 4 小时 / 10 分钟。
- **设置途径**：
  - 首页建房：五子棋卡片下方两个下拉（总限时 不限/5/10/15/30 分钟，每步 不限/15/30/60 秒），通过 `ClientMsg::Create { time }` 下发。
  - 房间内：房主在等待开局或一局结束后看到「限时设置」下拉，发 `GameAction::SetTimeControl { total_secs, move_secs }`，立即生效并写日志；对局进行中与非房主被拒（`wrong_phase` / `not_host`）。修改只影响下一局（`begin` 时重新起表）。
- **与悔棋的交互**：悔棋请求等待对手回应期间暂停计时（`paused_at`，视图 `time_paused=true`，前端冻结倒计时并提示「悔棋等待中，计时暂停」）；回应后把暂停时长补回总限时与每步截止（`resume_clocks`）；同意悔棋时申请方这一手重新获得一个完整的每步限时。
- **协议新增**：`TimeControl { total_secs, move_secs }`、`ClientMsg::Create.time`、`GameAction::SetTimeControl`；`GomokuView` 新增 `total_secs / move_secs / total_deadline_ms / move_deadline_ms / time_paused`。结束（胜/负/和/认输/超时/对手离开）时清零 deadline。
- **服务端**：复用现有 500ms tick 循环（`Gomoku::needs_tick` + `tick`），每次 tick 返回非空日志即触发广播。
- **测试**：engine 35 项（新增 8 项：默认限时、每步超时、落子重置每步/不重置总限时、总限时超时、双不限、悔棋暂停与恢复、拒绝恢复顺延、房主设置权限与下一局生效/上限钳制）；`smoke.mjs` 74 项断言（新增每步 1 秒房超时判负、改限时与换局起表）；`ui-e2e.mjs` 33 项断言（新增等待期改限时、非房主无选择器、开局倒计时与换手重计时）。本地与公网链接均通过，8080 已换新 release。

## 13. 追加变更（2026-12-23 晚）：稳定性与限流三项优化

1. **客户端主动心跳**（`web/js/net.js`）：看门狗每 5 秒检查——连接静默满 25 秒发 `{"type":"ping"}`；发出 ping 后 10 秒内没有收到任何消息（含 `pong`）就 `forceReconnect()` 立即换新连接（旧 socket 的 onclose 被忽略，不重置退避）。服务端每 15 秒的 WS Ping 帧不足以喂到页面 JS，所以静默期需要应用层 ping。注意后台标签页的 Chrome 会节流定时器，e2e 用 `Page.bringToFront` 把测试页切前台再验证。
2. **画笔增量不丢**（`crates/server/src/room.rs`、`ws.rs`）：`Room::send_others` 由 `&self` 静默发送改为 `&mut self -> usize`：同样用有界队列 `try_send`，失败的连接（队列满或已关闭）与 `broadcast` 一样就地踢下线（`conn=None`、`offline_since=now`）并返回被踢人数；`ws.rs` 的 Draw 分支发现踢了人就再 `broadcast` 一次。被踢客户端自动重连拿含完整 `strokes` 的全量快照，不会永久缺笔画。新增 2 个 `#[tokio::test]`（满队列连接被踢 + 快客户端仍收到增量、画手不收自己的增量；broadcast 踢慢客户端不阻塞其他人）。
3. **消息大小上限与节流**：
   - `WebSocketUpgrade.max_message_size/max_frame_size = 512KB`（默认 64MiB）。为此把 `draw_guess` 的笔画预算收紧并显式化：`MAX_STROKES=800`、`MAX_POINTS_PER_STROKE=200`（原 2000）、`MAX_TOTAL_POINTS=18000`，超出直接拒绝追加（不踢旧笔画）；最坏快照约 360KB，落在 512KB 之内。清空画布/进入下一轮时预算归零。
   - `Guess`（你画我猜猜词 + 其他游戏房间聊天）按连接节流 250ms：超限返回 `error{code:"throttled"}`，不入日志也不广播；计时状态放在连接任务局部变量 `last_guess` 里，连接断开即消失。
   - 测试：engine 36（新增笔画预算用例）；server 2；`smoke.mjs` 77 项断言（新增 250ms 节流 3 项、超大消息断开 2 项——经隧道时自动跳过这 2 项，因为隧道会缓冲关闭帧）；`ui-e2e.mjs` 37 项断言（新增主动心跳 4 项 + 猜词间隔）。

## 14. 追加变更（2026-12-23 晚）：你画我猜词库扩容 50 倍 + 一局内不重复

- **词库规模**：从 100 词扩到 **5000 词**（正好 50 倍），按字数平均分配：两字 1667 / 三字 1667 / 四字 1666（任意两类相差 ≤1）。原 100 词中的两字、三字好词保留；去掉了超过 4 字的词（如「埃菲尔铁塔」）以符合字数配额。
- **存放与加载**：`crates/engine/src/words_data/{len2,len3,len4}.txt`（每行一词），`words.rs` 用 `include_str!` + `LazyLock<Vec<&'static str>>` 首次访问时解析一次；改词只动 txt。单测守护：总数 5000、全部唯一、字数仅 2/3/4、分布 1667/1667/1666 且极差 ≤1。
- **一局内不重复**：`DrawGuess` 新增 `used_words: Vec<bool>`（按 WORDS 下标）。每轮 `pick_candidates(3)` 只从未用过的词里抽 3 个候选，**候选一经展示即标记为已用**（无论是否被选中），因此同一局 3 轮×3 候选共 9 个词互不重复，答案当然也不会重现。`Start`（新开一局/再来一局）时清空记录；极端情况（词库被掏空）会清空记录重来兜底。不新增协议字段，视图不变。
- **测试**：engine 38 项（新增词库结构测试 + 3 轮 9 词互不重复/新局重置测试 + 词库耗尽兜底测试）；`smoke.mjs` 90 项断言（新增 3 人完整三轮的「一局内候选词互不重复」端到端校验，约 +10 秒）；`ui-e2e.mjs` 37 项不变。

## 15. 追加变更（2026-12-23 晚）：你画我猜体验补齐 + 房间发现与密码

### 你画我猜
1. **撤销一笔**：`Stroke` 增加 `sid`（一次按下-拖动-抬起算一笔，多个分片共享同一 sid），`DrawEvent` 增加 `undo`。引擎 `draw()` 撤销最近一笔时把末尾同 `sid` 的分片整体弹出并回退点数预算；`ws` 的 Draw 分支照常把 `undo` 事件转发给其他人；前端本地按同样规则回退，工具栏加「撤销一笔」，拖拽进行中不允许撤销。
2. **别名与宽松规则**：`words.rs` 新增 `ALIAS_GROUPS`（43 组双向同义词分组：土豆/马铃薯/洋芋、西红柿/番茄、冰淇淋/冰激凌、熊猫/大熊猫、自行车/单车、卫生间/洗手间…）与 `canonical()`；猜词判定 = `canonical(normalize(guess)) == canonical(normalize(answer))`。新增 `GameAction::SetGuessMode { loose }`（仅房主，仅 Lobby/Finished，下一局生效，写日志），宽松模式额外接受「猜词包含答案」或「答案包含猜词」（如答案「西瓜」猜「大西瓜」）。
3. **首字提示**：`DrawGuess` 增加 `hint_revealed`。`tick` 在作画过半（`deadline - 45s`）揭示、`guess` 在本轮猜错累计达 6 次时揭示，日志写「提示：答案的第一个字是 X」；视图新增 `hint_first_char`（仅作画阶段展示给猜者），每轮重置。
4. **公布阶段**：视图新增 `round_scores: Vec<RoundScore>`（`player/gained/guess_order/is_drawer`，仅 Reveal 阶段填充）、`guesser_total`；公布 5 秒内画布保留完整 strokes 并加 `reveal` 样式与「本轮画作」角标，右侧面板显示答案 + 本轮得分明细；作画面板统一显示「已猜中 x / y」。
5. 视图还新增 `loose_matching`。

### 房间发现与密码
1. **房间密码**：`Room.password: Option<String>`（≤32 字符，trim，空视为无）；`Create`/`Join` 增加可选 `password`；新玩家加入带锁房时比对错误返回 `bad_password`（凭 token 恢复座位不校验密码）；日志写「创建了房间（已设房间密码）」；列表摘要只有 `locked: bool`，不含明文。
2. **公开房间列表**：`ClientMsg::ListRooms → ServerMsg::RoomList { rooms: Vec<RoomSummary> }`；`RoomSummary { room, game_kind, host, players, max_players, phase, locked }`，`phase` 由新增的 `Game::phase_label()` 给出（waiting/playing/ended）；过滤全员离线（等待回收）的房间，按人数降序截断 60 条。
3. **快速加入**：`ClientMsg::QuickJoin { name, game? }` 在服务端挑选候选（公开、未满员、有在线玩家、游戏可选过滤；等待开局的优先，其次人数少的），复用 `join_room` 入座；无候选返回 `no_room`。`Join` 与 `QuickJoin` 共用抽出的 `join_room()`。
4. **首页**：新增房间密码输入、公开房间列表区块（进入首页/点刷新时拉取，行内加入、带锁房行内有密码框）、快速加入按钮；`/r/CODE` 加入页新增可选密码输入。加入失败（`room_not_found/room_full/bad_name/bad_password/no_room`）清掉失效会话并回到发起入口显示原因（`failJoin`），不再卡在加载中。
5. **测试**：engine 46（新增撤销分组、别名、宽松、规则权限、提示时间/猜错触发与重置、得分明细用例）；`smoke.mjs` 116 项断言（新增房间列表/密码/快速加入 11 项 + 画猜扩展 15 项）；`ui-e2e.mjs` 58 项断言（新增规则选择器、撤销同步、公布明细、房间列表/密码/快速加入用例；每个用例结束通过 CDP `/json/close` 关掉标签页，避免旧标签页的 WebSocket 占用隧道并发连接把后续用例拖超时）。本地 8080（release）与公网链接均通过；8080 已换新 release。

## 16. 追加变更（2026-12-23 晚）：你画我猜橡皮擦 / 调色盘 / 两字词不提示

1. **橡皮擦**：前端工具栏加「橡皮擦」开关（再点切回画笔，激活时画布光标 `cell`）。实现复用现有笔画通道：橡皮擦 = `color:"#ffffff"`、按档位 `ERASER_SIZES=[16,28,48]` 的宽笔画（画板底色始终是白色），同一 `sid` 分组，因此撤销一笔 / 清空 / 重放 / 猜者同步 / 全量快照都无需改协议与引擎。服务端 hex 颜色校验（`#` + 6 位十六进制）直接接受 `#ffffff`。代价是并非擦除透明通道，白色画板下等价。
2. **调色盘**：`COLORS` 8 个快捷色旁新增调色盘按钮（conic 渐变圆点 + 右下角当前色圆点，`--cur` 变量）。点击展开面板：`PALETTE` 49 个预设色（7×7：灰阶、红橙、黄、绿、青蓝、蓝紫、粉棕）+ 原生 `<input type="color">` 自定义取色器。选色后自动切回画笔并收起面板；`input` 事件只更新色块不重绘工具栏（避免原生取色器被关掉），`change` 再收起。离开作画阶段/阶段切换时收起面板。颜色仍经服务端 hex 白名单校验，任意 6 位 hex 合法。
3. **两字词不提示**：引擎新增 `HINT_MIN_CHARS = 3` 与 `hint_eligible()`（答案字数 ≥3）；`reveal_hint`、`tick` 过半触发、猜错 6 次触发都要求 eligible，两字词既不揭示也不写日志。视图新增 `hint_enabled: bool`；`hint_first_char` 在两字词恒为 None。前端猜者面板按 `hint_enabled` 显示「两字词不提供首字提示」或「作画过半或猜错多次后会揭示第一个字」。
4. **测试**：engine 47（新增 `two_char_answer_never_gets_hint_by_time_or_wrong_guesses`，并把原有两条提示用例固定为 4 字词「生日蛋糕」）；`smoke.mjs` 119 项（首字提示断言按答案字数分支：≥3 字第 6 次猜错触发、2 字永不提示；新增橡皮擦白色宽笔画转发/进快照断言 3 项）；`ui-e2e.mjs` 69 项（新增调色盘 49 色、选色/自定义色像素同步、橡皮擦覆盖与撤销恢复、提示文案匹配字数）。本地 8080 与公网链接均通过（公网 cpolar 免费隧道偶发握手慢，重试即过）；8080 已换新 release。

## 17. 追加变更（2026-12-24 午）：宽松单字漏洞 / 笔画剥离 / 轮数可设 / no-cache / 公布阶段增强

1. **宽松规则单字漏洞**：`DrawGuess::guess` 的包含匹配增加 `LOOSE_MIN_GUESS_CHARS = 2`：猜词归一化后至少 2 个字才允许 `guess.contains(target) || target.contains(guess)`，单字不再可能蒙中；精确（同词/别名）不受影响。
2. **笔画剥离出常规快照**（协议 + 引擎 + 服务端 + 前端）：
   - 协议：`DrawGuessView` 增加 `strokes_rev: u64`、`strokes_complete: bool`、`rounds_setting: u8`；`ClientMsg::Sync`（只给请求者回一份完整快照）。
   - 引擎：`DrawGuess` 维护 `strokes_rev`（落笔成功 / 撤销成功 / 清空 / 换轮 / 开新局递增，`clear_strokes()` + `bump_strokes()`）；新增 `view_for_light()`（`strokes=[]`、`strokes_complete=false`），`view_for()` 仍是完整视图（`strokes_complete=true`）。`Game` trait 增加默认 `strokes_rev()` / `view_for_light()`。`build_view(seats, host, actor, include_strokes)` 统一实现。
   - 服务端：`Conn` 存 `synced_strokes_rev: Option<u64>`。`Room::broadcast` 只为 `synced != rev` 的连接生成完整视图并把其标记为已同步；其余发轻量视图。`Draw` 被接受时：`mark_strokes_synced(画手)`、`send_others`（增量送达即标记对方同步）；被拒时 `send_full_state(画手)` 只给本人回滚。`send_full_state` 也响应 `ClientMsg::Sync`。新连接 / 重连 `synced_strokes_rev=None` → 首份快照必带完整笔画。
   - 前端：`update` 仅在 `g.strokes_complete === true` 时用快照替换 `strokes`（并清 `cur`），其余保留本地经 `draw` 增量同步的画布；换轮清空由服务端 rev 变化触发 `strokes_complete=true`。
   - 测试：engine `strokes_rev_tracks_changes_and_light_view_omits_strokes`；server `broadcast_sends_full_strokes_only_to_stale_conns`（首次全员完整 → 后续轻量 → 落笔增量 mark/send_others 后仍轻量 → 新连接完整 → Sync 只回本人 → 撤销后新连接拿到完整空画布）；smoke 用 `syncState()` 验证完整笔画，并断言常规快照 `strokes_complete=false` 且 `strokes.length===0`。
3. **每局轮数可设**：`GameAction::SetRounds { rounds }`（0 = 每人画一次，1–5 固定轮数，超出钳制到 5；仅房主、仅 Lobby/Finished，否则 `not_host`/`wrong_phase`）。`DrawGuess` 新增 `rounds_setting`（默认 3）；`planned_max_rounds(seats)`（0 → `seats.len().clamp(3,8)`）；`Start` 时锁定 `max_rounds`。Lobby 视图 `max_rounds` 显示按当前设置与人数估算值。前端大厅/结算页房主出现 `#dg-rounds` 下拉（每人画一次 / 1–5 轮），非房主只见「每局轮数：N 轮」文案。首页卡片文案改为「3–8 人，每轮 90 秒，轮数可设」。
   - 测试：engine `rounds_setting_is_host_only_and_controls_total_rounds`（默认 3、权限、钳制、固定 2 轮两轮后结算、4 人每人画一次 = 4 轮）；smoke `testDrawRounds`（4 人房：非房主拒绝、每人画一次=4 轮、固定 2 轮两轮即 Finished、对局中拒绝）；ui-e2e 大厅改 2 轮并验证第 2 轮出现、最终按 2 轮节奏推进。
4. **静态资源 no-cache**：`main.rs` 加 `middleware::from_fn(no_cache)` 统一给响应加 `Cache-Control: no-cache, must-revalidate`；smoke `testStaticHeaders` 验证 JS/CSS/首页响应头，公网隧道亦保留该头。
5. **公布阶段增强**：
   - 猜词记录猜中的行：引擎在 Reveal/Finished 的视图里本就给 `guesses[].text` 填答案词（作画阶段非本人/非猜中者仍为 null），前端 `renderFeed` 增加回退 `view.word`；补 ui-e2e 断言（画手公布阶段 `#dg-feed` 含答案词）。
   - 「重播画作」：公布阶段 `#dg-replay` 按钮，前端 `replayOnCanvas` 按时间比例逐笔重画（时长 `clamp(笔画数*28ms, 900, 4000)`，30ms 步进），播完保留完整画作。e2e 先把画手页 `Page.bringToFront`（后台标签页定时器被 Chrome 节流），采样像素验证由少到多。
   - 上一轮画作：前端在进入 Reveal 时把当前 `strokes` 与 `word` 存为 `lastArt` 快照（新一局/回大厅清空），在下一轮 Choosing/Drawing 与 Finished 的右栏 `#dg-last-panel` 渲染 480×360 缩略图 + 答案。纯前端能力，无需协议字段（重连/新加入者没有历史画作）。
6. **验证**：engine 50、server 3；smoke 129（直连）/127（隧道跳过 2 项超大消息）；ui-e2e 78。本地 8080 与公网均通过（公网 cpolar 重试若干次）。期间 cpolar 免费隧道重连后随机子域从 `4d6d6e32` 变为 `13966b7.r55.cpolar.top`（旧地址返回 404），文档与记忆已更新。
