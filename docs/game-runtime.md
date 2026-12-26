# 游戏运行时架构与新增游戏指南

目标：让游戏开发集中在玩法本身，不再复制房间、实时循环、输入管理和广播。现有五款游戏和 JSON 协议保持兼容。

## 分层

- `protocol`：客户端消息、服务端消息、游戏视图、枚举与共享常量的唯一来源。游戏名称、人数、派对顺序、默认规则、下拉项和能力版本定义在 `crates/protocol/src/catalog.rs`；修改 DTO 或目录后重新生成前端协议和目录。
- `engine`：纯逻辑。每款游戏实现 `Game`，注册在 `engine::create_game`。所有时间与随机种子由调用者提供，方便假时钟测试。
- `server/ws/gameplay.rs`：统一 `with_room`，在房间锁内检查连接归属、账号凭证，再调用对应房间方法。实时输入进入同一个 `Game::realtime_input`。
- `server/room/runtime.rs`：统一推进慢计时器和快速实时循环；实时帧只能是一个类型化 `RealtimeFrame`，广播、日志和必要的个性化房间快照有固定顺序。
- `web/js/game-config.generated.js`：由 Rust 编译出的游戏目录，供大厅卡片、房间筛选、个人档案与统一规则渲染器使用。设置动作以 Rust 类型化模板和声明式绑定生成，服务器仍严格校验权限和范围。
- `web/js/game-registry.js`：前端工厂注册表。游戏控制器统一 `update / onMessage / destroy / connectionChanged` 生命周期；房间控制器不关心画布或游戏特有帧。
- `web/js/games/frame-buffer.js`：实时帧按服务端时间取样，限制缓存大小并丢弃旧序号；坦克和格斗共享，具体实体插值由各游戏决定。
- `web/js/games/realtime-runtime.js`：统一 RAF、尺寸监听、键盘事件和输入清理；弹窗/隐藏标签页暂停绘制，恢复时使用最新帧；卸载时统一释放资源。触屏按钮映射及物理规则仍属于游戏模块。

## 新增一个游戏

1. 在 Rust protocol 中增加 GameKind、动作、视图及必要常量，在 catalog.rs 登记元数据与规则描述（新游戏的 min_runtime_version 应大于零，防止旧服务端无法识别其消息）；实时游戏额外提供输入和帧 DTO。
2. 在 engine 中实现 Game，登记 create_game。实时游戏实现统一 realtime_input、simulate_realtime(seats, now, publish)；每次模拟更新权威状态，但仅 publish 为真或终局时构造网络帧。跨半步的事件由引擎保存，并用 flush_realtime 在外部离场/换游戏前排空。扩展类型化 RealtimeInput/RealtimeFrame，而不是新增房间循环。
3. 在 WS 边界映射新输入及 frame 到 JSON；保留不同游戏的可辨识 wire 类型，并重新生成前端协议。
4. 新建游戏前端模块，从 game-registry 注册。实现 update、destroy，按需处理 onMessage 和 connectionChanged；开始按钮加 data-game-start，再来一局按钮按现有规则标记。
5. 实时游戏复用 FrameBuffer 和 createRealtimeRuntime，自行实现渲染、实体插值与按键映射；大厅卡片、筛选、派对资格和标准设置字段自动消费目录，独特画风和结算仍按游戏语义实现。
6. 必要回归：引擎假时钟测试、协议合同、实际 WebSocket 对局与浏览器基本流程。公共运行时变更可使用专项入口：

```bash
source scripts/env.sh
cargo test -p engine -p server
node scripts/protocol-contract-test.mjs
node scripts/game-config-test.mjs
node scripts/frame-buffer-test.mjs
# 在独立临时数据目录启动测试实例后：
RUNTIME_ONLY=1 BASE_URL=http://127.0.0.1:3199 node scripts/smoke.mjs
UI_RUNTIME_ONLY=1 BASE_URL=http://127.0.0.1:3199 CDP_HTTP=http://127.0.0.1:9333 node scripts/ui-e2e.mjs
UI_GAME_CONFIG_ONLY=1 BASE_URL=http://127.0.0.1:3199 CDP_HTTP=http://127.0.0.1:9333 node scripts/ui-e2e.mjs
```

保持 Rust 服务端权威状态、浏览器原生模块与现有部署方式；不为了重构引入新的渲染框架或通用物理引擎。

性能指标、共享实时帧与自适应插值的测试方法见 [实时游戏性能诊断](realtime-performance.md)。
