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

## 18. 追加变更（2026-12-24 下午）：新游戏「坦克大战」（实时对战）

用户选定「经典四向操作 + 混战」新增第三个游戏。最终规则为「每人 3 条命、最后存活获胜 + 3 分钟超时按命数/击毁数判定」（与选项里「先到 5 杀」不同，采用淘汰赛更贴近经典坦克大战；已在 README 限制里说明）。

1. **协议**（`crates/protocol`）：`GameKind::Tank`（标题「坦克大战」，2–4 人）；常量 `TANK_COLS=20` / `TANK_ROWS=15` / `TANK_LIVES=3` / `TANK_ROUND_MS=180_000` / 方向 0 上 1 右 2 下 3 左；`TankPhase { Lobby, Playing, Finished }`、`TankEntity { player,x,y,dir,lives,kills,alive,invulnerable,respawn_at_ms }`、`BulletEntity { id,owner,x,y,dir }`、`TankTick { seq,now_ms,tanks,bullets,broken,blasts }`（实时帧，`broken` 为本帧打碎的砖墙下标，`blasts` 为爆炸点）、`TankView { phase,map,tanks,bullets,deadline_ms,winner,result_text,can_start,you_are_player,seq }`；`ClientMsg::TankInput { dir: Option<u8>, fire: bool }`、`ServerMsg::TankTick { tick }`、`GameView::Tank(TankView)`。
2. **引擎**（`crates/engine/src/tank.rs`，纯状态机无 IO）：
   - `Game` trait 新增默认方法 `needs_realtime()` / `tick_realtime(seats, now_ms) -> RealtimeStep { logs, state_changed, tick }` / `tank_input(actor, dir, fire) -> bool`，其他游戏保持默认（不推进、不产生帧）。
   - 3 张左右对称 20×15 地图（`.` 空 / `#` 砖墙可碎 / `@` 钢墙不可破），出生点 (2,2)/(18,13)/(18,2)/(2,13)（前两位对角公平）。数值：坦克半边长 0.36 格、速度 4.2 格/秒、炮弹 11 格/秒、开火冷却 550ms（按住连发、每坦克最多 3 发在场）、被击毁后 1.5s 重生 + 2s 出生/重生无敌、炮弹 TTL 3.5s。单次 tick 最多模拟 100ms，内部 16ms 子步防穿透。
   - `tick_realtime`：采集输入 → 转向/移动（AABB 撞墙、边界、其他存活坦克）→ 发射 → 分步推进移动与炮弹（撞墙：砖墙打碎并记 `broken`/`blasts`，钢墙只爆炸；命中坦克：扣 1 命 + 击毁数 +1，有命则进入重生等待，无命淘汰；无敌期炮弹穿过）→ 判胜/超时 → 组装 `TankTick` 并递增 `seq`。结束条件：剩余命数 >0 的坦克 ≤1（全灭平局），或 `deadline_ms` 到点按 (命数, 击毁数) 取最大者（并列则平局）。
   - `handle`：仅支持 `Start`（房主、Lobby/Finished、≥2 人才可开局）。`on_player_removed`：移除该玩家的坦克并立即判胜。`tank_input` 仅 Playing 且参战的玩家生效。`view_for` 返回全量 `TankView`（大厅给地图预览、`can_start` 仅房主且 ≥2 人）。
3. **服务端**：`Room::send_all` 广播给所有在线连接（不进日志）；`main.rs` 新增 `realtime_loop`（tokio 33ms interval，MissedTick 跳过），遍历 `needs_realtime()` 的房间 → `tick_realtime` → 写日志 / `send_all(TankTick)` / `state_changed` 时 `broadcast(now)`（仅在击毁、重生、开局、结束时重建全量视图）；启动时 spawn。`ws.rs`：`new_game` 加 `GameKind::Tank`；`ClientMsg::TankInput` 只调 `r.game.tank_input(...)`，不广播（位置由实时循环权威模拟）。
4. **前端**（`web/js/games/tank.js`）：Canvas 逻辑坐标 800×600（20×15 格 × 40px），按容器宽度等比缩放 + devicePixelRatio；`requestAnimationFrame` 循环，收到 `tank_tick` 后按服务端时间做 80ms 插值（坦克/炮弹位置平滑）；本地用 `broken` 清砖墙、`blasts` 画爆炸粒子；无敌护盾闪烁；HUD（阶段 / 自己命数与击毁 / 倒计时 `mm:ss`，≤20s 标红）；右侧玩法说明与参战名单（色点、昵称、♥ 命数、击毁数、状态：无敌/你/复活 Ns/已淘汰）；大厅与结算浮层（开始对局 / 再来一局、胜者文案与原因）；键盘方向键/WASD（`e.code` 优先，多方向取最后按下）与空格/J 开火，触屏虚拟方向键 + 开火（`pointerdown/up/cancel/lostpointercapture`，`@media (pointer: coarse), (max-width: 760px)` 才显示）；输入只在变化时发 `tank_input`；切后台/失焦清空按键并通知停止；离开房间/结束清理监听与 rAF。`app.js` 接入 `createGame('tank')`、`tank_tick` 分发、聊天启用、首页第三张卡片；`style.css` 新增 `.tk*` 样式与首页 `.game-pick` 奇数卡片占满整行。
5. **测试**：engine 59 个单测（新增 9 个 tank 用例：地图对称与出生点、开局视图/权限、移动与碰撞边界、炮弹打碎砖墙与钢墙阻挡、命中扣命/重生无敌/淘汰判胜、超时判定、停火与冷却、同归于尽平局等）；server 3；`smoke.mjs` 165 项断言（新增 `testTank` 36 项：大厅/地图/开始权限/开局状态/3 分钟限时/约 30Hz 帧 seq 递增/按住移动与松开停住/开火炮弹同步/中途加入观战/离开判胜停帧/不足 2 人不能重开）；`ui-e2e.mjs` 114 项断言（新增 `testTankUi` 36 项：首页入口、大厅浮层与开始按钮权限、HUD/倒计时/命数、参战名单、Canvas 像素级渲染位置、方向键与 WASD 输入与位移、空格开火出现炮弹、离开后结算浮层与停帧、无 JS 异常）。另用截图脚本检查了首页/大厅/对局/手机视口/结算五张界面。
6. **验证与发布**：engine 59 + server 3 全过；直连 3100（debug）与 8080（release）smoke 165 项全过；ui-e2e（3100）114 项全过；release 已构建并重启在 8080，公网地址 `https://13966b7.r55.cpolar.top` 仍有效（首页/JS/单条 WSS 验证通过）。注意：cpolar 免费隧道对并发连接有限制，整段 smoke 经公网运行在建立多条并发 WS 时多次失败（`ws error` / `fetch failed`），公网仅验证了静态资源与单连接 WSS 正常，完整回归以 3100/8080 直连为准。

## 19. 追加变更（2026-12-24 傍晚）：战绩留存 / 记住用户 / 跨游戏积分（SQLite + JSONL）

1. **存储层**（`crates/server/src/store.rs`，新依赖 `rusqlite 0.32` + `bundled`，自带 sqlite3 源码无需系统库）：
   - `data/party.db`：SQLite `users(id TEXT PK, nickname TEXT UNIQUE COLLATE NOCASE, token TEXT UNIQUE, points INTEGER DEFAULT 0, created_at INTEGER)`，WAL + busy_timeout。`Store` 用 `Mutex<Connection>` 串行化短 SQL：`login_nickname`（按昵称查找或创建，昵称唯一）、`user_by_token`/`user_by_id`、`add_points`（累加并返回最新值）、`recent_matches`/`append_match`。
   - `data/matches.jsonl`：每局结束追加一行 `MatchRecord`（时间、游戏、房间、玩家、胜者、每人本局积分、结果说明）；启动时 `load_matches` 读回最近 200 条（坏行忽略），`recent_matches(20)` 最新在前。
   - 数据目录默认 `data/`，`DATA_DIR` 可覆盖；`.gitignore` 加 `data/`；`Config.data_dir`、`AppState.store`、`Store::open` 失败则启动退出。2 个 store 单测：昵称唯一（英文大小写不敏感）与积分重启后仍在；战绩追加/重开读回/最新在前。
2. **协议**（`crates/protocol`）：`UserProfile { id, nickname, points }`、`MatchPoint { name, points }`、`MatchRecord { ts, game, room, players, winner, points, detail }`；`ClientMsg::Login { nickname?, token? }`、`ClientMsg::ListMatches`，`Create/Join/QuickJoin` 增加可选 `user_token`；`ServerMsg::LoggedIn { user, token }`、`ServerMsg::MatchList { matches }`、`Welcome` 增加 `user`/`user_token`；`PlayerView` 增加 `points`。
3. **引擎结算**（`engine::MatchOutcome { winner, awards: Vec<PlayerAward{player,points}>, detail }` + `Game::take_outcome()` 默认 `None`，一次性取走同一局不重复结算）：
   - 五子棋（胜 +30 / 负 +10 / 平 +15）：五连、棋盘满和棋、认输、超时判负、玩家离开判胜 5 处调用 `record_outcome`（离开分支在重置开新局前记录，离场者同样有 +10）。
   - 你画我猜：`finish()` 按本局总分排名给分：第 1 +30、第 2 +20、第 3 +10、其余 +5（并列同分同名次同分）；`winner` 取排名第一，`detail = "最高分 N 分"`。
   - 坦克大战：`conclude()` 里胜者 +30、其余参战 +10、平局各 +15（参战名单为 `tanks`；中途被移出房间的玩家不在名单里）。
   - 新增 3 个引擎单测（五连/认输/离开的 award 与 take 一次；你画我猜并列名次；坦克胜/平局）。
4. **服务端**：`PlayerSlot` 增加 `user_id`/`points`；`Room` 增加 `store: Option<Arc<Store>>`（`Room::with_store`；`Room::new` 留给无持久化单测）、`recent_removed`、`settle_if_needed`（在 `broadcast` 开头调用：`take_outcome` → 每个 award 查在座玩家或刚离开者 → `Store::add_points` → 更新玩家积分 → 写日志 `本局积分：甲 +30，乙 +10` → 追加 `MatchRecord` → 清空 `recent_removed`）；`remove_player`（state.rs）先把离开者记入 `recent_removed`，调用 `game.on_player_removed` 后立即 `settle_if_needed`（五子棋/坦克离开判胜时离场者也有参与分与战绩）。`ws.rs`：`resolve_user`（`user_token` 优先，否则按昵称查找/创建）、`seat_user`、`resume_slot`（按房间 token 或同一用户在同房间的已有座位恢复：顶掉旧连接、刷新积分、Welcome 带用户资料）；`Create/Join/QuickJoin` 以用户昵称入座；`Login`（token 无效时回退按昵称登录，否则 `unknown_user`）、`ListMatches`。
5. **前端**（`web/js/app.js` + `style.css`）：
   - 记住用户：`localStorage['party.user'] = { id, nickname, points, token }`；`loadUser/saveUser/adoptUser/syncUserPoints/ensureLogin`；`onOpen` 有凭证先 `login { token }` 静默刷新；`createRoom/joinRoomByCode/quickJoin` 先 `ensureLogin(name, ...)`（与缓存同名用 token，否则 `login { nickname }` 等 `logged_in` 再继续）；首页/加入页昵称框预填 `displayName()`，下方 `user-bar`（已记住你 + 积分徽章 + 切换账号）；`welcome` 带 `user/user_token` 时也写入缓存（兼容不显式登录的旧路径）；`unknown_user` 清缓存回未登录。
   - 积分组件：`.points-badge`（首页 user-bar、房间顶栏 `#points-chip`）、玩家 `.chip` 内 `.pts`；`room_state` 到达时同步自己的积分到 `state.user` 并写回缓存。
   - 最近战绩：首页新增「最近战绩」区块（`#matches-list` + 刷新按钮），`match_list` 到达局部更新；每行显示 时间、游戏、房间码、玩家、胜者/平局、本局积分；首页渲染时与 `list_rooms` 一起请求 `list_matches`。
   - 样式：`.user-bar`、`.points-badge`、`.matches-list`/`.match-row`、`.chip .pts`；首页页脚文案改为「无需密码，昵称自动记住」。
6. **测试**：engine 62（+3）、server 5（+2 store）；`smoke.mjs` 194（新增 `testUsersMatches` 29 项：按昵称注册 0 分/同名再登录同用户/token 登录、welcome 回带用户与凭证、认输结算甲 +10 乙 +30、视图与日志同步、账户积分持久化、`list_matches` 时间/游戏/房间/玩家/胜者/积分/detail、坦克局跨游戏累计到 40、隐式用户凭证）；`ui-e2e.mjs` 133（新增 `testUserPointsUi` 19 项：未登录提示、创建自动登录并写 localStorage、新标签页加入页带出昵称、改昵称切用户、认输后顶栏积分组件 10/30 与玩家列表同步、日志本局积分、回首页记住用户与最近战绩行、切换账号同名找回积分、刷新自动记住昵称与积分）；另截图目检首页（记住用户 + 积分 + 最近战绩）与房间页（顶栏积分组件 + 玩家积分）。旧 smoke 165 与旧 e2e 114 全部回归通过。
7. **发布**：release 重新构建；用临时 `DATA_DIR` 在 3101 端口对 release 跑全量 smoke 验证；生产 8080 重启（默认 `data/`，初始为空库）只做非写入探活（首页/healthz/新 JS/list_matches/ping），避免测试数据污染首页最近战绩。公网地址不变 `https://13966b7.r55.cpolar.top`。

## 20. 追加变更（2026-12-24 晚）：互踢修复 / 积分榜与个人战绩 / 保存画作 / 坦克规则 / 词库分档与纯聊天 / 测试隔离与 JSONL 加固

1. **同账号多标签页互踢修复**：顶号时旧连接用 WebSocket 关闭码 **4001** 关闭（`OutMsg::Close(u16)` + `Outbox::close(code)`；`ws.rs` 写循环发 `CloseFrame { code, reason: "replaced" }`；`resume_slot` 里 `old.out.close(4001)`；慢客户端 / 普通断开仍是默认关闭码）。前端 `net.js`：`onclose` 收到 4001 时置 `intentional = true`、不再自动重连并回调新参数 `onKicked`；`app.js` 的 `handleKicked` 清 `state.session` 与 `sessionStorage`、销毁游戏实例、`go('/')` 回首页并 toast「你已在另一个标签页打开该房间，本页已退出」。测试：smoke `testKickOtherTab`（新连接接管原座位 resumed + 同 player_id、旧连接 4001、房间仍 1 个座位、新连接稳定在线、凭房间 token 接管旧连接也收 4001）；e2e `testKickOtherTabUi`（第二标签页加入页自动带出昵称、直接进入接管、旧页回首页显示提示且 900ms 后仍不重连、新页稳定）。
2. **积分榜 + 个人战绩**：`Store::leaderboard(limit)`（`points > 0`、`ORDER BY points DESC, nickname ASC`）、`Store::matches_for(nickname, limit)`（内存最近 200 条按 players 过滤、ASCII 大小写不敏感）；协议 `ClientMsg::ListLeaderboard / ListPlayerMatches{nickname}`、`ServerMsg::Leaderboard{entries: Vec<LeaderboardEntry{nickname,points}>} / PlayerMatches{nickname, matches}`；ws 加对应处理器。前端首页新增「积分榜」区块（名次圆徽章、可点击昵称、积分徽章、自己高亮、刷新按钮）与「个人战绩面板」（`#player-panel`：标题「X 的最近战绩」+ 最多 20 条对局 + 关闭）；最近战绩 / 积分榜 / 面板里的玩家昵称都改成 `.player-link[data-player]` 按钮，`app` 上一处点击委托统一处理打开面板与关闭；`matchesListHtml` 抽出 `matchRowHtml` 复用。store 单测补积分榜顺序与 0 分不上榜、matches_for 过滤与 limit；smoke 补积分榜 / 个人战绩断言；e2e 补积分榜与非空降序、点击榜一开面板再关闭、从最近战绩点乙看本局（e2e 不硬性依赖甲乙一定在榜——榜满 20 时低分可能不上榜）。
3. **你画我猜「保存画作」**：`draw_guess.js` 新增 `saveArt()`：960 宽离屏 canvas（白底 + 当前画布缩放绘制 + 底部 52px 脚注「答案：… · 画手：…」+ 右下角「联机小游戏厅 · 你画我猜」）→ `toDataURL('image/png')`；文件名 `你画我猜-<答案>-<时间戳>.png`；`window.__dgLastSave` 记录最近一次导出（测试用）；`<a download>` 触发下载 + toast。按钮 `#dg-save` 在 Reveal（与「重播画作」并排）与 Finished（全宽）都显示；Finished 时 `view.word` 为空，改用进入 Reveal 时留存的 `lastArt.word`。e2e `testDrawGuessSaveUi`（阻止真实 `HTMLAnchorElement.click`）：校验 dataURL 前缀、文件名含答案、960 宽含脚注、解码后非白像素 > 200、结算页导出仍带答案。
4. **坦克规则可选**：协议 `TankMode { Elimination, Kills }`、常量 `TANK_KILL_TARGET_DEFAULT=5 / TANK_KILL_TARGET_MAX=20 / TANK_MAPS=3`；`TankView` 增加 `mode / kill_target / map_setting / can_config`；`GameAction::SetTankRules { mode, kill_target, map }`（房主 + Lobby/Finished；目标 clamp 1–20；地图 0–3，越界视为随机；日志「房主设置坦克规则：先到 3 杀 · 地图 2」）。引擎：`start_round` 按 `map_setting` 选固定 / 随机地图、开局日志按模式生成；`move_bullets` 命中在 Kills 模式不扣命、只进 1.5 秒重生并记击杀（日志「累计 N 杀」）；`evaluate_end` 先判「只剩 ≤1 辆存活 / 在场」（Kills 用「最后留在场上的坦克」文案），Kills 模式再判有人达到目标（取最高、并列平局）或超时按击毁数（并列平局），Elimination 沿用命数 + 击毁。前端 `tank.js`：`rulesEditorHtml` 在 lobby / finished 且 `can_config` 时渲染 `#tk-mode / #tk-kills（仅击杀模式） / #tk-map`，非房主只显示「当前规则：…」；`$panel` change 委托整组提交；overlay / 面板文案按模式；`renderBoard` 击杀模式显示 `∞` 与 `击毁 x / N`；HUD 显示 `击毁 x / N`。engine 单测 2 个（权限 / 钳制 / 固定地图 / 对局中拒绝；击杀模式不扣命重生、先到目标胜、超时按击毁、并列平局）；smoke 补 8 项；e2e `testTankRulesUi`。
5. **你画我猜词库分档 + 纯聊天**：协议 `WordLevel { Simple, Mixed, Hard }`（默认 Mixed）、`DrawGuessView.word_level`、`GameAction::SetWordLevel { level }`（房主 + Lobby/Finished，日志「房主设置词库：简单（两字词）」）。引擎 `level_allows`：Simple = 两字、Mixed = 全部、Hard = ≥3 字；`pick_candidates` 按档位过滤（词库耗尽回退重抽时同样按档位），下一轮 / 下一局沿用；`word_level_label` 与前端文案一致。纯聊天：`DrawGuess::guess` 最前面处理 `text.trim().strip_prefix('/')`——清理控制字符、截断 120 字、空则返回空日志；返回 `vec!["@{actor}：{clean}"]`（任何阶段、画手 / 观战者都可用；不进入 guesses、不计猜错、不触发提示、不加分）。前端 `draw_guess.js` 大厅 / 结算加 `#dg-level` 选择器（非房主只读文案）；`app.js` 的 `chatMode` 在作画阶段对画手启用输入框（placeholder「你在作画；/ 开头可发聊天」）、猜者 placeholder「输入你猜的词（/ 开头为聊天），回车发送」。engine 单测 2 个（档位过滤与权限；`/` 聊天不记猜词 / 不触发提示、画手可聊、空聊天、普通错误猜测仍记录）；smoke `testDrawGuessLevelChat` 10 项；e2e `testDrawGuessSaveUi` 顺带覆盖（简单档候选 / 答案两字、画手 `/` 聊天进日志不进猜词记录、猜者 placeholder）。
6. **测试隔离 + JSONL 写入加固与轮转**：`scripts/test-all.sh` 重写为自包含：`cargo test --workspace -j 2` → `cargo build -p server -j 2` → 用 `cygpath -m ${TMPDIR:-/tmp}/party-test-$$` 的临时 `DATA_DIR` 在 `TEST_PORT`（默认 3199）启动 debug 服务 → 健康检查 → 跑 smoke → 若 9333 有无头 Chrome 且未设 `SKIP_UI=1` 则跑 ui-e2e → `trap cleanup EXIT` 停进程 + 删临时目录（失败时打印服务端日志尾部）；README 提醒不要对正式 8080 跑 smoke。`Store`：内存队列 / 写入 / 轮转放在同一把锁内，写入改为单次 `write_all(line+"\n")`；主文件有效行数达 `MAX_MATCH_FILE_LINES=5000` 时轮转为 `matches.jsonl.1`（覆盖旧归档），启动时先读归档再读主文件合并；`open_with_limits` 供测试；新增单测 `matches_file_rotates_and_keeps_archive`（3 行上限：5 条 → 主 2 + 归档 3、重启合并、再写触发轮转）。
   - 排查记录：test-all.sh 连续两次在 `testWordBankNoRepeat` 附近超时（welcome(join) 8s / 第 3 轮选词 8s），服务端日志无异常；根因判断为 SQLite WAL 默认 `synchronous=FULL` 每次加分都 fsync（Temp 目录在杀软扫描下变慢），而 `settle_if_needed` 在持有房间锁时逐个玩家 `add_points`（多事务）。修复：`PRAGMA synchronous=NORMAL` + 新增 `Store::add_points_batch`（单事务批量 UPDATE + 查询最新积分；`add_points` 改为调用它），`Room::settle_outcome` 先收集再批量落账。修复后连续两次 `test-all.sh` 全量通过。
   - 顺带修复 e2e 暴露的前端登录竞态：页面打开时的自动登录（旧 token）响应若晚于用户点击创建/加入、且与用户主动的 `login{nickname}` 请求交错，原 `logged_in` 处理会用旧身份执行 `pendingAuth` 回调（房间玩家名变成旧昵称）——现在 `pending && msg.user.nickname !== pending.name` 时忽略该次自动登录响应；`unknown_user` 时若存在 `pendingAuth` 也不清掉等待中的登录。
7. **测试与验证**：engine 66（+4）、server 6（+1）；smoke 228 项（干净库直连；经隧道跳过 2 项为 226）；ui-e2e 175 项；`bash scripts/test-all.sh` 连续两次全量通过（自动清理临时数据目录与进程）；截图目检首页积分榜 / 个人战绩面板 / 坦克规则控件。
8. **发布与验证**：`cargo build --release -j 2` 成功（55s，3.19MB）。构建过程中 C 盘瞬间写满（ENOSPC），删掉 `target\debug` 构建产物后恢复（C 盘可用约 11GB；占用大头是 `C:\pagefile.sys` 14.7GB、`AppData` 33GB、`.workbuddy` 8.8GB 等，非本项目产物，已提醒用户）。用临时 `DATA_DIR` 在 3101 对 release 跑全量 smoke 229 项通过。**8080 上用户手动启动的旧进程已停掉**（运行中的 exe 无法替换，且旧后端与已热更新的新前端不兼容：新前端发 `list_leaderboard` 等新消息，旧后端会回 `bad_json`），未替用户常驻启动——手动执行 `PORT=8080 bash scripts/start.sh` 即用上新版；公网地址不变。

## 21. 追加变更（2026-12-24 晚）：第四款游戏「谁是卧底」+ 启动地址打印

1. **协议**：`GameKind::Undercover`（title 谁是卧底，4–8 人）；常量 `UNDERCOVER_MIN_PLAYERS=4 / MAX_PLAYERS=8 / DESCRIBE_MS=25_000 / VOTE_MS=25_000`；`GameAction::Vote { target }`；`GameView::Undercover(UndercoverView)`；新增 `UndercoverPhase{Lobby,Describe,Voting,Finished}`、`UndercoverRole{Civilian,Undercover}`（`label()` 平民/卧底）、`UndercoverTeam{Civilians,Undercover}`（label 平民阵营/卧底阵营）、`UnderVote{voter,target}`、`UnderVoteResult{round,eliminated,role,tie,votes}`、`UnderRoleView{player,role,alive}`、`UndercoverView{phase,round,participants,alive,speaker,deadline_ms,your_word,your_role,you_are_player,you_alive,votes,last_vote,can_start,undercover_count,winner,result_text,roles}`。`MatchRecord` 增加可选 `winner_label`（serde default，兼容旧 JSONL），`engine::MatchOutcome` 增加 `winner_label`（五子棋/画猜/坦克填 None）。
2. **引擎** `crates/engine/src/undercover.rs` + `words_data/undercover_pairs.txt`（254 组 `平民词|卧底词`，508 个互不相同的 2–4 字词，LazyLock 解析 + include_str 嵌入）：
   - 开局：房主 + 4–8 人；4–5 人 1 名卧底、6–8 人 2 名（`planned_undercover_count`）；`used_pairs` 尽量不连续重复（全用完清零）；`pick_pair` 随机决定卧底词方向；`words` 每名参赛者一份。
   - 流程：`Lobby → Describe → Voting → … → Finished`。描述按存活参赛顺序轮流（`current_speaker` = alive 中第一个未 described；`describe` 通过 `Game::guess` 提交，非当前发言者/出局/观战返回 not_your_turn / not_alive；空内容 empty_message），提交后重置 25s `deadline_ms`；全员描述完 `enter_voting`（重置 25s，清空 votes）。投票通过 `GameAction::Vote`：校验阶段/存活/目标在场/不能投自己（self_vote/bad_target/not_alive），同一投票人保留最新一票（改票写日志），全部存活者投完立即 `tally_votes`；`tick` 处理 25s 超时（描述跳过该玩家；投票弃权后计票）。计票只看存活者之间有效票，唯一最高票淘汰并在 `last_vote` 公开身份，平票/无人投票 `tie=true` 无人淘汰，均进入下一轮 `begin_next_round`（round+1，从存活第一人重新描述）。`evaluate`：alive 空结束；卧底存活 0 → 平民阵营胜；卧底存活 ≥ 平民存活 → 卧底阵营胜；`finish` 生成 `MatchOutcome{winner:None, winner_label:Some(阵营名), awards: 胜方+30/负方+10（按 participants 顺序）, detail: 原因}` 并写日志（含卧底 @pid）。`on_player_removed`：从 participants/alive/described/votes/words 移除并 `evaluate`；仍在进行则按阶段补位（描述重算当前发言者/全员已描述则进投票；投票若剩余都已投则计票）。`view_for`：`your_word` 只给参赛者；`your_role` 只在出局后/Finished 公开；`roles` 仅 Finished；`votes` 仅 Voting；`can_start` = 房主 + Lobby/Finished + seats≥4；`undercover_count` 大厅按人数预估。
   - 单测 14 个（词对合法性/唯一/≥200；开始权限与人数；词与身份不泄漏（4 人 3+1、6 人 4+2）；描述顺序/观战/抢占/空内容/聊天；投票校验/改票/投完即计；卧底达到人数胜与结算；平民胜与积分；平票下一轮；两阶段超时跳过/弃权；离开（卧底离开判胜、平民离开续局、投票中离开票作废）；再来一局含新玩家与状态重置；词对不重复直到耗尽；大厅/结束聊天与 phase_label）。
3. **服务端**：`ws.rs::new_game` 加 `GameKind::Undercover`；`ClientMsg::Guess` 路由把 `DrawGuess | Undercover` 交给 `r.game.guess`（其余游戏仍普通聊天）；`room.rs::settle_outcome` 把 `outcome.winner_label` 写入 `MatchRecord`。server 单测 `rec()` 补 `winner_label: None`。
4. **前端**：
   - `web/js/games/undercover.js`：横幅（轮次/阶段/倒计时）、词卡（只显示自己的词；出局/结算后显示身份标签；观战提示）、主区（大厅规则与开始按钮、描述阶段轮到谁/等待谁/已描述进度、投票阶段按存活者渲染投票按钮 + 当前票数 + 自己已投标记 + 已投 x/y、结算页胜方横幅/原因/全员身份揭晓/再来一局）、右栏（场上玩家状态：你/房主/发言中/已描述/已投/未投/出局/身份；观战列表；最近投票面板：淘汰者与身份或平票、逐票明细）。点击委托 `[data-uc-start]` → start，`[data-vote]` → vote；200ms 定时器按 `ctx.serverNow()` 刷新倒计时环。`stage.innerHTML` 清空在 destroy。
   - `app.js`：import/createGame/gameTitle 加 undercover；首页新增第 4 张卡片（手绘对话框 SVG + 「谁是卧底 / 4–8 人，轮流描述 + 投票」）；`matchRowHtml` 支持 `winner_label`（显示「平民阵营获胜」且不算平局样式）；`chatMode` 增加 undercover：描述阶段仅当前发言者可用（提示轮到你描述），投票/大厅/结算可用（投票提示点按钮）；其余阶段禁用并显示等待谁。
   - `lobby.css`：`.game-pick` 从 3 列改 2×2；新增 `[data-create="undercover"]` 卡片底色。`style.css` 末尾追加 `.uc-*` 全套样式（含 900px 以下单列）。
   - UI 竞态：无新增；沿用 `ctx.view()` 取房间玩家与房主。
5. **测试**：engine 80（+14）、server 6；`smoke.mjs` 新增 `testUndercover`（+80：建房/大厅/开始权限、4 人词分布 3+1 与原始快照不泄漏另一个词、观战拿不到词/不能发言投票、描述顺序与日志、投票校验/改票/聊天、淘汰平民进第 2 轮与身份公开、出局者不能发言、淘汰卧底平民胜、结算身份揭晓与日志、积分 30/10 与用户账户持久化、战绩 winner=null+winner_label=平民阵营+4 人积分、6 人再来一局 2 卧底与原观战者参战）；干净库 release 跑 smoke 308 项通过（直连；差 1 项为条件分支）。`ui-e2e.mjs` 新增 `testUndercoverUi`（4 个页面：卡片入口、大厅权限与预计卧底数、发词 3+1、轮流描述输入框启禁用与日志、自投禁用、第一轮全员投平民→最近投票面板/名单出局/出局者页面提示、第 2 轮 3 人描述并投卧底→平民阵营获胜/身份揭晓/再来一局仅房主、四页顶栏积分组件 30/10、再来一局清空身份重新发词）；`testLobbyResponsive` 改为 4 张卡片并新增 undercover 卡断言；ui-e2e 258 项全过（旧 175 回归）。
6. **发布**：构建 release（40.56s，3,244,544 字节，19:23）；用临时 `DATA_DIR` 在 3101 对 release 跑 smoke 308 项通过。用户手动启动的旧 8080 进程（PID 42312，旧 release 18:00）已停掉以便替换二进制；未自动常驻，请用户手动 `PORT=8080 bash scripts/start.sh`（控制台会打印公网地址；`bash scripts/public-url.sh` 可随时查 cpolar 当前子域）。
7. **启动地址打印**（同日早先）：新增 `scripts/public-url.sh`（读 `~/.cpolar/logs/cpolar_service.log` 最近 `NewTunnel` 的 `Url`，`stat -L` 判断日志 5 分钟未更新则提示隧道可能未运行）；`start.sh` 启动前打印本机地址与（PORT=8080 时）公网地址，非 8080 注明隧道只转 8080。注意 Git Bash 的 `mktemp` 返回带盘符路径会被 safe-delete 拒绝，改为两次命令替换捕获输出/告警，避免临时文件与 `rm`。

## 22. 分支 `feat/undercover-ux`（2026-12-24 晚）：谁是卧底与全局聊天体验优化（对应评审 1–8）

1. **大厅与名单去重**：`undercover.js` 大厅隐藏独立词卡（`#uc-word.hidden`），只保留 `#uc-play` 一块「怎么玩」4 条要点 + 投票方式 + 开始按钮；舞台内 `场上玩家` 与 `最近投票` 右列移除，改为单列 `.uc-stack`（词卡 → 玩法/阶段 → 最近投票）。卧底状态并进右侧 `玩家席` chip：`app.js gameStatusTag(v,p)` 按阶段追加 `看词 / 发言中 / 已描述 / 已投 / 未投 / 出局 / 卧底 / 平民 / 观战` 小徽标；样式新增 `.room .game-tag.*`（`tabletop.css` 末尾）。
2. **手机输入栏固定 + 轮到自己提醒**：`tabletop.css` ≤900px 时 `.room .input-row { position: fixed; bottom: 0; ... }`，`.room { padding-bottom: 86px + safe-area }`，`.toast` 上移；覆盖所有游戏。`undercover.js` 监测进入「轮到自己描述」时：`navigator.vibrate(120)`、桌面精细指针 `input.focus()` / 手机 `scrollIntoView`、`document.hidden` 时标题闪烁 `轮到你描述 · 谁是卧底`（`visibilitychange` 停止、`destroy` 清理）。
3. **文案修正**：`undercover.js` 描述提示改「在输入框发…」；`app.js chatMode` 投票 placeholder 改「讨论一下，投票点上面的投票按钮」（盲投时为「盲投期间看不到别人的选择」）；`app.js` 两处过时文案「三个游戏通用」→「所有游戏通用」。
4. **看词阶段**（对应开局节奏）：协议 `UndercoverPhase::Reveal` + `UNDERCOVER_REVEAL_MS=6_000`；引擎 `start_game` 进入 Reveal（`speaker=None`、不可 `guess` → `wrong_phase`、`tick` 到点 `begin_describe` 写「第 N 轮描述开始」）；视图 `deadline_ms` 覆盖 Reveal；`needs_tick` / `phase_label`（仍 playing）包含 Reveal；离开在 Reveal 也按退出处理。前端横幅「看词阶段」、倒计时按 6000ms、主区提示先记住词、`chatMode` 禁用并提示；看词剩余 ≤2s 才标红（描述/投票仍 ≤8s）。
5. **日志精简与分层**：引擎去掉「轮到 X 描述」「已投票（x/y）」日志（保留描述、改投、进入投票、计票结果、轮次开始、离开、胜负与积分）；`app.js updateLog` 用玩家昵称判断 `logTone`：`名字 描述：…` / `名字：…` → `.log-line.say`（卡片、左侧强调），其余 `.log-line.sys`（`tabletop.css` 紧凑小字、无卡片阴影）；未逐条写投票过程的断言同步到 engine/smoke/e2e。
6. **本轮描述回顾**：协议 `UnderDescription{player,text}`、`UndercoverView.round_descriptions`；引擎 `descriptions` 在 `submit_description` 累积，`start_game` / `begin_next_round` 清空；前端 `undercover.js descriptionsHtml()` 在描述阶段（已说部分）与投票阶段（全部 4 条）渲染 `.uc-desc-item`，投票前可直接回看。
7. **盲投设置**：协议 `GameAction::SetUndercoverRules{blind_vote}`、`UndercoverView{blind_vote, can_config, voted_count}`；引擎校验仅房主 + Lobby/Finished，写日志「投票方式：盲投（全部投完再亮票）/公开实时票型」，下一局沿用；`view_for` 在 Voting 且盲投时 `votes` 只保留收件人自己的票，`voted_count` 统计存活已投人数（公开/盲投都给），计票后 `last_vote.votes` 全量公开；前端大厅房主 `#uc-vote-mode` 下拉、非房主文案；投票阶段盲投隐藏票数、提示文案与 placeholder 切换，票型面板只在计票后展示完整票。`gomoku.rs action_name` 加 `set_undercover_rules`。
8. **测试**：engine 82（+2：盲投规则/隐藏；描述回顾清空）；server 8（用户新增 ready 测试后）；`smoke.mjs` 359–360 项全过（新增/调整：看词阶段不可发言 & 6 秒后进入描述、描述回顾字段、日志不再「轮到谁」、投票可回顾、结算切盲投权限/日志/同步、6 人局盲投隐藏他人票与 `voted_count`、计票后公开 6 票）；`ui-e2e.mjs` 351–352 项全过（更新大厅文案/玩家席状态、投票方式切换与权限、看词阶段、描述回顾、日志 say/sys 分层、盲投/投票按钮提示、再来一局看词→描述）；`test-all.sh` 全过；截图 100–106 目检（大厅去重、看词、描述/投票桌面 + 手机固定输入栏）。
9. **分支、合并与发布**：改动先在 `feat/undercover-ux` 提交（`4ea6008`），经确认后 `--no-ff` 合并回 `main`（`5853d25`）。release 重新构建（46.3s，3.26MB），临时数据目录 3101 上冒烟 360 项全过；停旧 8080 进程后以 `PORT=8080 bash scripts/start.sh` 启动新版（生产 `data/`，启动日志打印公网地址）；本机 8080 与公网 `https://13966b7.r55.cpolar.top` 验证 healthz、新版前端（reveal/blind_vote/logTone/固定输入栏）与单条 WSS 心跳均正常，只做非写入探活。所有测试临时实例与无头 Chrome 已停，3100/3101/3199 均未监听。
