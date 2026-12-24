# 联机小游戏厅（Rust + Axum + 原生前端）

一条链接丢进群里，点开就能玩。服务端权威状态机（Rust），浏览器只负责渲染和发送操作。

当前可玩：

- **五子棋**：15×15 无禁手，2 人对弈，其余人可观战；认输、**悔棋**（自己回合申请，对手同意后撤回最近两手；可取消/拒绝，等待回应期间暂停计时）、双方确认再来一局（黑白互换）；**限时**：默认总限时 10 分钟 + 每步 30 秒（创建房间时可选，房主在等待开局或一局结束后可改，下一局生效；任一限时到则轮到走棋的一方超时判负；可设为不限）。
- **你画我猜**：3–8 人，每轮画手从 3 个候选词中选 1 个，90 秒作画，其余人猜词；Canvas 画板实时同步，按猜中顺序 100/80/60/40 计分，画手每次被猜中 +30。**每局轮数可设**：默认 3 轮，房主在等待开局/一局结束后可改为 1–5 轮或「每人画一次（按开局人数）」，下一局生效并写日志；猜者只能看到当前轮数文案。
  - **撤销一笔**：画手可撤销最近画的一笔（同一笔分片发送的多个 chunk 共享 `sid`，撤销时整笔一起消失；猜者端同步回退）。
  - **橡皮擦**：工具栏「橡皮擦」开关（再点切回画笔），用更粗的白色笔迹覆盖（画板底色为白）；与画笔共用同一套笔画历史（支持撤销/重放/快照/猜者同步），按画笔的三档大小对应 16/28/48。
  - **调色盘**：工具栏调色盘按钮（圆点显示当前色）展开 49 个预设色 + 原生取色器自定义任意颜色；选色后自动切回画笔并收起面板，选中的颜色随笔画同步到所有端。
  - **猜词判定**：内置同义词/别名分组（如 土豆=马铃薯、冰淇淋=冰激凌、熊猫=大熊猫、自行车=单车，共 43 组，双向生效）；房主还可切换「宽松规则（猜词包含答案或答案包含猜词也算中）」，等待开局/一局结束后可改，下一局生效。宽松的「包含」只对**至少 2 个字**的猜词生效——单字猜「子」「桌」不会命中「桌子」这类答案（防蒙）。
  - **首字提示**：仅对三字及以上答案生效——作画时间过半（45 秒）或本轮猜错累计 6 次时，向猜者揭示答案第一个字（掩码变成「西＿＿」，并写一条日志提示）；每轮重置。**两字词不提示**（视图 `hint_enabled=false`，猜词面板显示「两字词不提供首字提示」）。
  - **公布阶段**：5 秒内保留完整画作并标注「本轮画作」，同时展示本轮得分明细（谁是画手、第几个猜中、各得多少分）与「已猜中 x/y」进度；猜词记录里猜中的行显示答案词（作画阶段仍只显示「猜中了！」）；新增「重播画作」按钮逐笔重放本轮笔画。
  - **上一轮画作**：进入下一轮选词/作画以及最终结算页时，右侧显示上一轮画作缩略图 + 上轮答案（由前端在公布阶段留存快照，仅本标签页有效）。
  - **词库 5000 词**（原 100 词的 50 倍），两字 1667 / 三字 1667 / 四字 1666 平均分配，纯文本存放在 `crates/engine/src/words_data/len*.txt`，编译期嵌入二进制。
  - **一局内不重复**：同一局（从开始到结算）里亮过相的候选词与答案不会再次出现；房主点「再来一局」后才重置。
- **坦克大战**：2–4 人实时对战，服务端 30Hz 权威模拟 + 客户端插值渲染。经典四向操作：方向键 / WASD 移动（朝向即炮口），空格 / J 开火（按住连发，冷却约 0.55 秒），手机端提供虚拟方向键与开火键。每人 3 条命，被炮弹击中掉一条命、掉光淘汰；被击毁 1.5 秒后重生并带 2 秒无敌保护，最后还活着的坦克获胜。单局限时 3 分钟，到点按剩余命数、再按击毁数判定。3 张左右对称的 20×15 地图（`#` 砖墙可被炮弹打碎、`@` 钢墙不可破）；中途加入者为观战，下一局才参战；房主在浮层点「开始对局」/「再来一局」。
- **用户 / 积分 / 战绩**：
  - **记住用户（无密码）**：输入昵称即自动注册/登录，**昵称全局唯一**（同名再登录回到同一账户，不会重复建号）；登录凭证存在浏览器 `localStorage`，下次打开自动以该身份进入并预填昵称，不用重新输入（首页/加入页有「切换账号」）。服务端在 `create` / `join` / `quick_join` / `welcome` 里也回带用户资料与凭证，兼容旧路径。
  - **跨游戏共用积分**：五子棋胜 +30 / 负 +10 / 平 +15；坦克大战胜 +30 / 其余参战 +10 / 平 +15；你画我猜按本局总分排名第 1 +30 / 第 2 +20 / 第 3 +10 / 其余 +5（并列同分同名次同分）。首页昵称下方、房间顶栏、玩家列表（每个昵称旁）都有积分显示；每局结束写一条 `本局积分：甲 +30，乙 +10` 日志。积分存于 SQLite（`data/party.db`），服务重启不丢。
  - **最近战绩**：每局结束把（时间、游戏、房间、玩家、胜者、每人本局积分、结果说明）追加到 `data/matches.jsonl`；首页「最近战绩」展示最近 20 条（启动时从文件恢复）。

规划与需求见 [`docs/PLAN.md`](docs/PLAN.md)。

## 目录结构

```
crates/
  protocol/   线协议 DTO（ClientMsg / ServerMsg / RoomView / 各游戏 View），serde
  engine/     纯游戏状态机（零 IO、无 async）：gomoku、draw_guess（words_data/*.txt 5000 词 + 别名分组）、tank（实时对战），62 个单测
  server/     axum：静态托管 + /ws + 房间/连接/重连/心跳/定时清扫 + 33ms 实时循环；store.rs（SQLite 用户/积分 + matches.jsonl 战绩），5 个单测
web/          纯静态前端（无构建步骤）：index.html, style.css, js/app.js, js/net.js, js/games/*
data/         运行时数据（已 gitignore）：party.db（SQLite 用户/积分）、matches.jsonl（战绩）
scripts/      env.sh, dev.sh, start.sh, smoke.mjs（WS 冒烟）, ui-e2e.mjs（无头 Chrome 端到端）
docs/PLAN.md  调研、选型、状态机/协议/重连设计、验收与里程碑
```

依赖方向：`server → engine → protocol`。

## 本机环境（重要）

Rust 工具链已挪回 C 盘默认位置 `C:\Users\gzc\.cargo`、`C:\Users\gzc\.rustup`（GNU 工具链，链接用 msys64 的 gcc；`C:\Users\gzc\.cargo\bin` 已写入用户 PATH）。编译产物放 C 盘 SSD：`CARGO_TARGET_DIR=C:\cargo-target\04-rust-pro-2`（避开机械盘 F 盘的小文件 IO）。每次构建前先：

```bash
source scripts/env.sh   # 仅补 PATH（cargo + msys64 gcc）并设置 CARGO_TARGET_DIR
```

本机 GNU 工具链在并行编译时 rustc 偶发 `STATUS_STACK_BUFFER_OVERRUN`，遇到请在命令后加 `-j 1` 或 `-j 2`。

## 运行

```bash
source scripts/env.sh
cargo run -p server            # 监听 0.0.0.0:3000，读取 ./web
# 打开 http://127.0.0.1:3000
```

或跑 release：

```bash
source scripts/env.sh
cargo build --release -j 2     # 产物在 C:\cargo-target\04-rust-pro-2\release\party-server.exe（约 1.9 MB）
PORT=8080 bash scripts/start.sh  # 在项目根目录运行，WEB_DIR 默认 web
```

环境变量：

| 变量 | 默认 | 说明 |
|---|---|---|
| `PORT` | `3000` | 监听端口 |
| `WEB_DIR` | `web` | 静态资源目录（相对当前目录） |
| `OFFLINE_KEEP` | `180` | 断线后保留座位/分数的秒数 |
| `ROOM_IDLE` | `1800` | 全员离线且无操作多久回收房间 |
| `DATA_DIR` | `data` | 数据目录：`party.db`（SQLite 用户/积分）与 `matches.jsonl`（战绩） |
| `RUST_LOG` | `info,tower_http=warn` | 日志级别 |

### 公网链接

本机 cpolar 常驻服务已有一条 `website` 隧道（本地 `8080` → `https://13966b7.r55.cpolar.top`，http/wss 都通）。注意 cpolar 免费版重连后随机子域名会变，当前地址以 `~/.cpolar/logs/cpolar_service.log` 里最新的 `*.cpolar.top` 为准。把服务跑在 8080 即可：

```bash
PORT=8080 bash scripts/start.sh
```

分享格式：`https://13966b7.r55.cpolar.top/`（首页建房）或 `https://13966b7.r55.cpolar.top/r/<房间码>`（直接入房）。房间页右上「复制链接」会生成后者。

> 机器需要保持开机、服务进程与 cpolar 服务需在运行；隧道域名是 cpolar 分配的固定子域。换网络/换机器部署时只要让 `party-server` 监听在隧道指向的端口，或换用任意反向代理（Caddy/Nginx 需转发 WebSocket Upgrade）。

## 怎么玩

1. 首页填昵称 → 选游戏创建房间 → 复制链接发群里。
2. 朋友打开链接（`/r/<房间码>`）：首次进入填昵称；已在该房间有座位则凭本标签页 `sessionStorage` 里的 token 自动回到原座位。
3. 五子棋两人到齐自动开局，第 3 人起为观战；你画我猜由房主点开始（至少 3 人）；坦克大战 2–4 人，房主在浮层点「开始对局」（进行中再加入的玩家本局观战，下一局才参战）。
   - **公开房间列表 / 快速加入**：首页下方列出所有还在等人的公开房间（游戏、房间码、房主、人数、阶段、是否带锁），点行内「加入」即可；「快速加入」由服务端挑一个可加入的公开房间（优先等待开局、其次人数少的）并直接入座。全员离线的房间不进列表。
   - **房间密码（可选）**：首页创建时填「房间密码」即加锁（≤32 字）；列表里带「需密码」标记与行内密码框；直接打开 `/r/CODE` 的加入页也有密码输入框；密码错误会留在加入页提示重试；凭 sessionStorage 的 token 重连不需要密码。列表与协议响应里不会出现明文密码。
4. 断线（切 Wi-Fi、刷新、休眠）后前端自动按 0.4s→5s 退避重连，服务端 180 秒内保留座位、分数、棋盘/画布与轮次，`welcome.resumed = true` 恢复。
5. 同一浏览器要在本地多开测局：开新标签页即可（sessionStorage 按标签页隔离，新标签页是新玩家）。

## 协议速览（JSON，字段 `type` 区分）

客户端 → 服务端：

```jsonc
{ "type": "create", "game": "gomoku" | "draw_guess" | "tank", "name": "小明", "time": { "total_secs": 600, "move_secs": 30 }, "password": "可选", "user_token": "可选：登录凭证" }
// time 仅五子棋生效，省略用默认 600/30，0 = 不限；password 非空则房间加锁
{ "type": "join", "room": "K7M2QX", "name": "小明", "token": null, "password": "可选", "user_token": "可选：登录凭证" }   // token 为重连凭证
{ "type": "login", "nickname": "小明" }                                                // 按昵称登录/注册（昵称唯一）→ logged_in
{ "type": "login", "token": "32位hex" }                                                // 或凭浏览器缓存的用户凭证登录 → logged_in
{ "type": "action", "action": { "type": "place", "r": 7, "c": 7 } }   // 或 resign / undo_request / undo_answer{accept} / set_time_control{total_secs,move_secs} / set_guess_mode{loose} / set_rounds{rounds} / rematch / start / pick_word{index} / skip_round
// set_rounds.rounds：0 = 每人画一次（按开局人数），1–5 = 固定轮数（超出钳制到 5）；仅房主、仅等待/结算阶段可改
{ "type": "list_rooms" }                                                              // 拉取公开房间列表 → room_list
{ "type": "list_matches" }                                                            // 拉取最近战绩（最新在前，最多 20 条）→ match_list
{ "type": "quick_join", "name": "小明", "game": "gomoku" | null, "user_token": "可选" }   // 快速加入 → 正常 welcome + room_state
{ "type": "draw", "clear": false, "undo": false, "stroke": { "points": [[0.1,0.2]], "color": "#e11d48", "width": 7, "sid": 3 } }
// clear:true 清空；undo:true 撤销最近一笔（同一 sid 的所有分片）；sid 为一次按下-拖动-抬起的笔画分组号
{ "type": "guess", "text": "..." }   // 你画我猜=猜词；五子棋/坦克大战=房间聊天
{ "type": "tank_input", "dir": 1, "fire": false }   // 坦克大战：方向 0 上 / 1 右 / 2 下 / 3 左 / null 停住，fire = 是否按住开火（只发输入意图，位置由服务端模拟）
{ "type": "sync" }                    // 请求一份发给自己的含完整笔画快照（轻量快照后按需校准，只回本人）
{ "type": "leave" }
{ "type": "ping" }
```

服务端 → 客户端：

```jsonc
{ "type": "welcome", "room": "K7M2QX", "player_id": "p1", "token": "32位hex", "resumed": false,
  "user": { "id": "u…", "nickname": "小明", "points": 120 }, "user_token": "32位hex（用户凭证，存入 localStorage）" }
{ "type": "logged_in", "user": { "id", "nickname", "points" }, "token": "32位hex" }
{ "type": "room_state", "state": { "room", "host", "you", "players": [{ "id","name","online","is_host","points" }],
                                   "game_kind", "game": { ...按收件人裁剪的视图... }, "log": [...], "now_ms" } }
{ "type": "match_list", "matches": [{ "ts": 1766550000000, "game": "gomoku", "room": "K7M2QX", "players": ["甲","乙"],
                                      "winner": "甲", "points": [{ "name": "甲", "points": 30 }, { "name": "乙", "points": 10 }],
                                      "detail": "黑方五连获胜" }] }   // 最近战绩，最新在前
{ "type": "draw", "event": { "clear": false, "stroke": {...} } }   // 画笔增量，发给画手以外的在线玩家
// room_state.game（你画我猜）带 strokes_rev / strokes_complete：常规广播 strokes 为空且 strokes_complete=false，
// 仅新连接/重连、换轮清空、Sync、draw 被拒回滚时给该连接下发完整 strokes（strokes_complete=true）
// room_state.game 在坦克大战里是 { kind:"tank", phase, map[300], tanks, bullets, deadline_ms, winner, result_text, can_start, you_are_player, seq }；
// 进行中位置等以 tank_tick 实时帧为准（约 30Hz），room_state 只在阶段变化 / 击毁 / 重生 / 结束时补发
{ "type": "tank_tick", "tick": { "seq", "now_ms", "tanks": [{ "player","x","y","dir","lives","kills","alive","invulnerable","respawn_at_ms" }],
                                 "bullets": [{ "id","owner","x","y","dir" }], "broken": [格下标], "blasts": [[x,y]] } }
{ "type": "notice", "text": "..." }
{ "type": "error", "code": "not_your_turn" | "room_not_found" | ..., "message": "..." }
{ "type": "pong" }
```

设计要点：

- **服务端权威 + 全量快照**：任何变更后按玩家裁剪生成 `RoomView` 全量下发，不维护增量补丁。`view_for` 决定可见性——你画我猜的答案词只出现在画手与公布阶段的视图里，猜者只拿到 `word_len`（提示触发后再多给 `hint_first_char` 一个字）；猜中记录对尚未猜中者隐藏原文（`guesses[].text = null`）。
- **画笔增量 + 轻量快照**：`draw` 消息不进全量快照广播，直接转发并追加到服务端 `strokes`（`strokes_rev` 递增）。每个连接记录本地已同步到的 `synced_strokes_rev`：常规广播给已同步的连接只发轻量视图（`strokes: []`、`strokes_complete: false`，`view_for_light` 不克隆笔画），只有新连接 / 重连 / 换轮清空 / `sync` / draw 被拒回滚的连接才拿到完整 `strokes`。这样 8 人房里每次猜词、聊天、倒计时快照都不再重发整幅画（最坏 18000 点的笔画只在必要时下发一次）。
- **断线重连**：连接断开只把座位标为离线（`online:false`），`OFFLINE_KEEP` 秒内带 token 重连即恢复原座位并踢掉旧连接；超时由清扫任务移除（五子棋进行中被移除则对手胜，你画我猜画手离开则本轮提前揭晓）。房主离开/被移除自动移交。
- **心跳（双向）**：服务端每 15 秒发 WS Ping，45 秒没收到任何帧（含 Pong）即断开该连接；客户端看门狗每 5 秒检查，连接静默满 25 秒就发应用层 `ping`，发出后 10 秒内没有任何消息（含 `pong`）即判定半开连接并立即重连。浏览器 `online` 事件/页面重新可见时也立即触发重连。
- **慢客户端与增量不丢**：全量快照和画笔增量都用有界队列 `try_send`；队列满（慢客户端）不再静默丢消息，而是把该连接踢下线（标记离线），客户端自动重连带 token 重连后（`synced_strokes_rev=None`）拿到含完整 `strokes` 的快照，不会永久少一笔。画手发出的 draw 被引擎拒绝时只给该连接补发一份完整快照回滚。
- **静态资源缓存**：所有 HTTP 响应带 `Cache-Control: no-cache, must-revalidate`，浏览器每次加载都会校验，发版后普通刷新即生效，不再需要 Ctrl+F5。
- **限制与限流**：单条 WS 消息上限 512KB（出站最大的是你画我猜全量快照，引擎把一轮笔画预算限制在 800 笔 / 单笔 200 点 / 一轮 18000 点，保证合法快照在此上限内）；同一连接两次猜词/聊天至少间隔 250ms，超限返回 `throttled` 且不入日志不广播；聊天/昵称长度截断。
- **实时游戏（坦克大战）**：`Game` trait 增加 `needs_realtime()` / `tick_realtime(seats, now_ms)` / `tank_input(actor, dir, fire)`（默认不启用，其他游戏不受影响）。服务端 `realtime_loop` 每 33ms 遍历需要推进的房间，调 `tick_realtime` 拿到紧凑 `TankTick` 用 `send_all` 广播（不进日志、不重建全量视图）；只有击毁、重生、阶段变化等 `state_changed` 时才再 `broadcast(now)` 一次 `room_state`。引擎内部按 16ms 子步长推进移动与炮弹防穿透；坦克位置、碰撞、命数、重生保护、胜负全部由服务端判定，客户端只发输入意图（方向 + 是否按住开火，输入没变化不重复发）并做 80ms 插值渲染。实时帧共用同一有界出站队列，慢客户端照旧被踢下线、重连后经全量视图补齐。
- **用户 / 积分 / 战绩**：`crates/server/src/store.rs`。用户表 `users(id, nickname UNIQUE COLLATE NOCASE, token UNIQUE, points, created_at)` 存在 SQLite（`rusqlite` 的 bundled 模式，自带 sqlite3 源码，无系统库依赖；`Mutex<Connection>` 串行化短 SQL）。昵称即账号（无密码）：`login { nickname }` 或建房/加入时按昵称自动查找/创建，带有效 `user_token` 则以账户为准；`Welcome` / `LoggedIn` 回带 `user`（id/nickname/points）与 `user_token`。每个座位绑定 `user_id`，`PlayerView.points` 展示累计积分。游戏引擎在分出胜负时通过 `Game::take_outcome()` 一次性产出 `MatchOutcome { winner, awards（每人本局积分）, detail }`（五子棋胜 +30 负 +10 平 +15；坦克胜 +30 其余参战 +10 平 +15；你画我猜按总分名次 30/20/10/5）；`Room::broadcast` 开头统一 `settle_if_needed`：累加积分（写 SQLite 并回填玩家积分）、写一条 `本局积分：甲 +30，乙 +10` 日志、把 `MatchRecord` 追加到 `data/matches.jsonl`（内存保留最近 200 条供 `list_matches` 查询，启动时从文件恢复）。本局中途离开而判负的玩家通过 `Room.recent_removed` 也能记上参与积分与战绩。
- **定时器**：你画我猜的选词 15s / 作画 90s / 揭晓 5s 全部由服务端按 `deadline_ms` 推进（500ms tick），视图下发 `now_ms` 让前端校正时钟显示倒计时。五子棋的总限时/每步限时同理：`total_deadline_ms` / `move_deadline_ms` 由服务端判定超时（轮到走棋的一方判负），前端按 `now_ms` 本地渲染倒计时；悔棋等待回应期间服务端暂停计时（`time_paused`），恢复时把暂停时长补回截止时间。
- **状态机可测**：`engine` 不依赖 tokio/axum，`now_ms` 由外部传入，超时逻辑用假时钟单测覆盖。

## 测试

```bash
source scripts/env.sh
cargo test --workspace          # engine 62 个单测；server 5 个单测

# 端到端（先启动服务，默认 http://127.0.0.1:3000；也可 BASE_URL=https://... 打公网链接）
BASE_URL=http://127.0.0.1:3000 node scripts/smoke.mjs     # WebSocket 级：194 项断言（直连；经隧道时跳过 2 项超大消息断言）

# 浏览器级（需要 Chrome + CDP；Node 22 自带 WebSocket，无需 playwright/puppeteer）
"/c/Program Files/Google/Chrome/Application/chrome.exe" --headless=new \
  --remote-debugging-port=9333 --user-data-dir=F:/tmp/chrome-e2e about:blank &
CDP_HTTP=http://127.0.0.1:9333 BASE_URL=http://127.0.0.1:3000 node scripts/ui-e2e.mjs   # 133 项断言（每个用例结束会关掉自己的标签页）
```

`smoke.mjs` 覆盖：静态资源缓存头；公开房间列表/带锁房密码校验/带 token 重连免密/快速加入；五子棋建房/加入/落子/越权拒绝/悔棋/断线重连/五连判胜/再来一局换色/限时；你画我猜房主开局、选词权限、视图不泄露词、画笔增量、猜错猜中计分、公布、轮换、连续三轮候选不重复；你画我猜扩展——撤销一笔（sid 整笔撤回）、橡皮擦（白色宽笔画转发并进快照）、常规快照不带笔画（strokes_complete=false）与 `sync` 取完整笔画、宽松规则（包含命中、单字不算中）、首字提示（三字及以上第 6 次猜错触发；两字词不提示）、公布阶段本轮得分明细；每局轮数设置（默认 3、非房主拒绝、对局中拒绝、每人画一次、固定 2 轮两轮即结算）；坦克大战——建房大厅（地图 20×15、一人不能开始）、非房主开局被拒、开局 2 辆坦克各 3 条命与出生保护、3 分钟限时、约 30Hz 实时帧（seq 严格递增/时间戳不减/帧内含双方坐标）、按住右键移动与松开停住、开火出现己方炮弹且对手帧同步可见、中途加入者为观战且不占坦克位、对手离开后判胜/停表/清空炮弹/停发实时帧、不足 2 人不能重开；用户/积分/战绩——按昵称登录注册 0 分、同名再登录同一用户、凭 token 登录、welcome 回带用户资料与凭证、认输结算甲 +10/乙 +30、对手视图与日志（`本局积分`）同步、账户积分持久化（再登录仍是新值）、`list_matches` 记录时间/游戏/房间/玩家/胜者/每人积分/结果说明且最新在前、坦克局甲胜跨游戏累计到 40、不带凭证的旧路径按昵称隐式注册；聊天/猜词 250ms 节流；超 512KB 断开；错误码与 ping/pong。
`ui-e2e.mjs` 覆盖：五子棋真实点击落子、胜负文案、刷新后自动重连、再来一局、悔棋按钮、限时倒计时与房主改限时、客户端主动心跳；你画我猜规则选择器（房主可改/猜者只见标签）、轮数选择器（房主可设 2 轮/猜者只见文案）、撤销一笔（两端画布同步清空再重画）、调色盘（49 预设色 + 自定义取色器，颜色同步到猜者）、橡皮擦（覆盖后猜者对应色像素消失、可撤销恢复、再点切回画笔）、两字词无提示文案、公布阶段「本轮画作」+ 得分明细 + 猜中记录显示答案词 + 重播画作（采样像素逐笔增长）、第 2 轮出现「上一轮画作」缩略图与上轮答案；首页公开房间列表、从列表加入、带锁房错误密码重试/正确密码进入、快速加入；坦克大战——首页入口与卡片文案、大厅浮层提示与开始按钮权限、HUD 阶段/3 分钟倒计时/自己命数、参战名单（♥♥♥、击毁 0）、画布像素级渲染（天蓝色己方坦克在左上、红粉色对手在右下）、按住方向键与 WASD 发送 `tank_input` 且画布上坦克真实位移、空格开火发送 fire 并在画布看到黄色炮弹、对手离开后结算浮层（你赢了/结束原因/再来一局）与实时帧停发；记住用户/积分/最近战绩——清缓存后未登录提示、创建房间自动登录并写入 localStorage、新标签页加入页自动带出昵称、加入页改昵称会切换并记住新用户、认输后顶栏积分组件（10/30）与玩家列表同步、日志写明每人加减分、离开回首页显示记住的用户与积分、最近战绩行（时间/游戏/房间/玩家/胜者/每人积分）、切换账号后同名再登录找回原积分、刷新页面凭 localStorage 自动记住昵称并显示积分。画板笔画在猜者页面的像素级同步、候选词输入、计分板与页面无 JS 异常。

## 加一个新游戏（例如谁是卧底）

1. `crates/protocol`：加 `GameKind` 变体、`GameView` 变体、对应视图结构（敏感字段照你画我猜的做法只在 `view_for` 里给到该看的人）。
2. `crates/engine`：新建模块实现 `Game` trait（`handle` / `tick` / `on_seats_changed` / `on_player_removed` / `view_for` / `guess` / `draw` 按需），把 `new_game` 分支加上。
3. `web/js/games/<name>.js`：导出 `createXxx(stage, ctx)` 返回 `{ update(view), onDraw?, destroy }`，在 `app.js` 里按 `game_kind` 选择；房间、重连、心跳、日志全部复用。

## 已知限制

- 房间在内存：服务重启会清空进行中的房间（用户、积分、战绩持久化在 `data/` 里不丢）；房间日志只保留最近 40 条；「上一轮画作」缩略图是前端本地留存（换标签页/重连后没有历史画作）。
- 用户 / 积分：无密码——昵称即账号，谁输入同一昵称都会进入同一账户（不能防冒用；以后加密码需在 `users` 表加 `password_hash` 并在登录/进房时校验）；昵称全局唯一（`COLLATE NOCASE`，仅 ASCII 大小写不敏感），被占用时同名即认领；同一用户在同一房间只保留一个座位（另一个标签页用同一用户加入会顶掉旧连接，换标签页/刷新可无缝接回）；同一浏览器多个标签页共享 `localStorage` 里的记住用户，本地多开当不同玩家需要点「切换账号」或修改昵称；积分规则为固定值不可配置；`data/matches.jsonl` 只追加不清理（内存只保留最近 200 条、首页展示 20 条）；用户 token 以明文存于本地 SQLite（无密码场景下的简单方案，`data/` 已加入 `.gitignore` 不随仓库提交）。
- 五子棋未做禁手；悔棋需对手同意（每次撤回最近两手，不限次数，对手拒绝即保持原盘）；限时只对五子棋生效（总限时 5/10/15/30 分钟或不限，每步 15/30/60 秒或不限，API 可传任意秒数，分别钳制在 4 小时内 / 10 分钟内）；你画我猜词库为人工整理的 5000 个常用词/成语（仍有个别偏难画的词），猜词判定为「同词 + 43 组别名 + 可选宽松包含」，同义别名表覆盖有限（未覆盖到的近义说法仍需精确命中）；橡皮擦实现为白色粗笔画覆盖（画板底色固定为白色，并非真正擦除透明通道）；公开房间列表需手动刷新（进入首页/点刷新时拉取，没有主动推送）；所有真人玩家都离线且无人操作超过 `ROOM_IDLE`（30 分钟）后房间才回收（其间有 5 秒周期的断线超时清扫）；房间密码为内存明文比对（仅用于防路人，不是安全边界）。
- 坦克大战：胜负规则是「每人 3 条命、最后存活获胜 + 3 分钟超时按命数/击毁数判定」，不是「先到 N 杀」；单局 3 分钟固定不可设；没有道具、组队或观战视角切换；中途加入者本局观战；断线期间座位保留 `OFFLINE_KEEP` 秒（坦克原地不动、炮弹照飞），超时被移出房间时对局进行中则视为淘汰（可能直接判对手胜）；无客户端预测，操作延迟约为 RTT + 80ms 插值；触屏虚拟键同时只能按住一个方向（但可同时按住方向与开火）；实时帧走公网隧道在弱网下可能排队，慢客户端会被踢下线由重连恢复。
- 画笔每 60ms 合并一段发送，弱网下会稍延迟但不会丢笔画（重连以服务端快照为准）。
- 限流粒度：猜词/聊天按连接 250ms 一条、每轮 80 条上限；画笔增量未单独限速（仅引擎侧 800 笔 / 18000 点预算与 512KB 帧上限兜底）；没有全连接级速率限制。
- 视频/语音、语音房、匹配大厅、谁是卧底/象棋/德州扑克：二期候选（见 PLAN §9）。
