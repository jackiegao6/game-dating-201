// 浏览器端到端验证（不依赖第三方库，直接用 Chrome DevTools Protocol）。
// 前置：1) 启动 party-server（BASE_URL，默认 http://127.0.0.1:3100）
//       2) 启动无头 Chrome：chrome --headless=new --remote-debugging-port=9333 --user-data-dir=F:/tmp/chrome-e2e about:blank
// 运行：node scripts/ui-e2e.mjs
// 覆盖：首页创建 → 加入 → 五子棋点击落子/胜负/刷新重连/再来一局换色；你画我猜 3 人开局/选词/画板同步/猜词计分/公布答案；
//       公开房间/密码/快速加入；坦克大战键盘移动/开火/画布渲染/离开结算；记住用户/积分组件/排行榜/个人战绩/最近战绩；
//       同账号第二标签页接管（旧页退出不重连）；坦克规则设置（淘汰 ↔ 先到 N 杀、地图）；词库档位/纯聊天/保存画作 PNG；
//       谁是卧底：4 人发词/轮流描述/投票/淘汰/身份揭晓/积分组件/再来一局。

const CDP_HTTP = process.env.CDP_HTTP || 'http://127.0.0.1:9333';
const APP = process.env.BASE_URL || 'http://127.0.0.1:3100';

let passed = 0;
function ok(cond, label) {
  if (cond) {
    passed++;
    console.log(`  PASS  ${label}`);
  } else {
    console.error(`  FAIL  ${label}`);
    throw new Error(`断言失败: ${label}`);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Page {
  constructor(ws) {
    this.ws = ws;
    this.seq = 0;
    this.pending = new Map();
    this.errors = [];
    this.fighterFrames = [];
    ws.addEventListener('message', (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && this.pending.has(m.id)) {
        const { resolve, reject } = this.pending.get(m.id);
        this.pending.delete(m.id);
        if (m.error) reject(new Error(`CDP error ${m.error.message}`));
        else resolve(m.result);
      } else if (m.method === 'Network.webSocketFrameReceived' && m.params.response.opcode===1) {
        try{const frame=JSON.parse(m.params.response.payloadData);if(frame.type==='fighter_tick'){this.fighterFrames.push(frame.tick);if(this.fighterFrames.length>300)this.fighterFrames.shift();}}catch{}
      } else if (m.method === 'Runtime.exceptionThrown') {
        const d = m.params.exceptionDetails;
        this.errors.push(`exception: ${d.text} ${d.exception?.description || ''}`);
      } else if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
        this.errors.push(`console.error: ${m.params.args.map((a) => a.value ?? a.description).join(' ')}`);
      }
    });
  }

  static async open(url, captureFighterFrames=false) {
    const res = await fetch(`${CDP_HTTP}/json/new?about:blank`, { method: 'PUT' });
    const info = await res.json();
    const ws = new WebSocket(info.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', reject, { once: true });
    });
    const p = new Page(ws);
    p.targetId = info.id;
    await p.send('Page.enable');
    await p.send('Runtime.enable');
    if(captureFighterFrames)await p.send('Network.enable');
    await p.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
    await p.send('Page.navigate', { url });
    return p;
  }

  send(method, params = {}) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval(expr) {
    const r = await this.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) {
      throw new Error(`页面脚本异常: ${r.exceptionDetails.text} ${r.exceptionDetails.exception?.description || ''}`);
    }
    return r.result.value;
  }

  async wait(expr, label, timeout = 8000) {
    const t0 = Date.now();
    let last;
    while (Date.now() - t0 < timeout) {
      try {
        last = await this.eval(expr);
        if (last) return last;
      } catch (e) {
        last = e.message;
      }
      await sleep(80);
    }
    throw new Error(`等待超时: ${label} (last=${JSON.stringify(last)})`);
  }

  close() {
    try { this.ws.close(); } catch { /* ignore */ }
    // 同时关掉浏览器标签页：否则旧标签页里的 WebSocket 仍占着连接，
    // 经隧道（并发连接有限）跑测试时会拖垮后面的用例
    if (this.targetId) {
      try { fetch(`${CDP_HTTP}/json/close/${this.targetId}`).catch(() => {}); } catch { /* ignore */ }
    }
  }
}

// Validate the rendered theme, not just a game's state transition.
async function checkThemeResult(page, selector, expectedColor, label) {
  const actual = await page.eval(`getComputedStyle(document.querySelector(${JSON.stringify(selector)})).backgroundColor`);
  ok(actual === expectedColor, `${label} uses tabletop color (${actual})`);
  if (process.env.UI_SCREENSHOT_DIR) {
    const { writeFile } = await import('node:fs/promises');
    const { join } = await import('node:path');
    // Background headless tabs may suspend painting. Activate the test tab and
    // never allow an optional screenshot to stall the actual regression suite.
    let timer;
    try {
      const { data } = await Promise.race([
        (async () => {
          await page.send('Page.bringToFront');
          return page.send('Page.captureScreenshot', { format: 'png' });
        })(),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('screenshot timed out')), 5000); }),
      ]);
      await writeFile(join(process.env.UI_SCREENSHOT_DIR, `result-${label}.png`), Buffer.from(data, 'base64'));
    } catch (error) {
      console.warn(`  Screenshot skipped (${label}): ${error.message}`);
    } finally {
      clearTimeout(timer);
    }
  }
}

async function resetToGuest(page, label) {
  const { identifier } = await page.send('Page.addScriptToEvaluateOnNewDocument', {
    source: 'try { localStorage.clear(); sessionStorage.clear(); } catch {}',
  });
  try {
    await page.send('Page.reload');
    await page.wait("!!document.querySelector('#name-input') && document.querySelector('#user-bar')?.classList.contains('guest')", label);
  } finally {
    await page.send('Page.removeScriptToEvaluateOnNewDocument', {identifier});
  }
}

const txt = (sel) => `(document.querySelector(${JSON.stringify(sel)})?.textContent || '').trim()`;

async function setInput(page, sel, value) {
  await page.eval(`(() => {
    const el = document.querySelector(${JSON.stringify(sel)});
    el.value = ${JSON.stringify(value)};
    el.dispatchEvent(new Event('input', { bubbles: true }));
    return el.value;
  })()`);
}

async function setSelect(page, sel, value) {
  await page.eval(`(() => {
    const el = document.querySelector(${JSON.stringify(sel)});
    const modal = el.closest('dialog');
    const alreadyOpen = modal?.open;
    if (modal && !alreadyOpen) document.querySelector('#room-settings-btn').click();
    el.value = ${JSON.stringify(value)};
    el.dispatchEvent(new Event('change', { bubbles: true }));
    if (modal && !alreadyOpen) document.querySelector('#settings-done').click();
    return el.value;
  })()`);
  await sleep(120);
}

async function clickCell(page, r, c) {
  await page.eval(`(() => {
    const cv = document.querySelector('#gm-canvas');
    const rect = cv.getBoundingClientRect();
    const cell = rect.width / 15;
    const x = rect.left + (${c} + 0.5) * cell;
    const y = rect.top + (${r} + 0.5) * cell;
    const init = { clientX: x, clientY: y, bubbles: true, pointerId: 1, pointerType: 'mouse', isPrimary: true, button: 0 };
    cv.dispatchEvent(new PointerEvent('pointerdown', init));
    cv.dispatchEvent(new PointerEvent('pointerup', init));
    return true;
  })()`);
  await sleep(120);
}

async function ucVote(page, targetName) {
  const clicked = await page.eval(`(() => {
    const btn = [...document.querySelectorAll('.uc-vote')].find((b) => {
      if (b.disabled) return false;
      const t = b.querySelector('.uc-vote-name')?.textContent || '';
      return t === ${JSON.stringify(targetName)} || t === ${JSON.stringify(targetName)} + '（你）';
    });
    if (!btn) return false;
    btn.click();
    return true;
  })()`);
  await sleep(120);
  return clicked;
}

async function testGomokuUi() {
  console.log('\n== 浏览器 · 五子棋 ==');
  const p1 = await Page.open(APP + '/');
  await p1.wait(`!!document.querySelector('#name-input')`, '首页加载');
  ok((await p1.eval(`${txt('.home h1')}`)).includes('联机小游戏厅'), '首页标题渲染');

  await setInput(p1, '#name-input', '页面甲');
  await p1.eval(`document.querySelector('[data-create="gomoku"]').click()`);
  const room = await p1.wait(
    `(() => { const t = ${txt('#room-code')}; return /^[A-Z0-9]{6}$/.test(t) ? t : ''; })()`,
    '创建房间后显示房间码'
  );
  ok(room.length === 6, `创建成功，房间码 ${room}`);
  await p1.wait(`${txt('#game-title')} === '五子棋'`, '标题为五子棋');
  await p1.wait(`!!document.querySelector('#gm-canvas')`, '棋盘 canvas 已挂载');
  await p1.wait(`${txt('#gm-status')}.includes('等待另一位玩家')`, '一人时等待加入');
  // 限时设置：默认 10 分钟 / 30 秒；房主在等待阶段修改立即生效并写日志
  ok((await p1.eval(`${txt('#gm-status')}`)).includes('总限时 10 分钟 · 每步 30 秒'), '等待时显示默认限时 10 分钟 / 30 秒');
  ok((await p1.eval(`!!document.querySelector('#gm-set-total') && !!document.querySelector('#gm-set-move')`)) === true, '房主可见限时选择器');
  await setSelect(p1, '#gm-set-total', '300');
  await p1.wait(`${txt('#gm-status')}.includes('总限时 5 分钟')`, '房主把总限时改为 5 分钟');
  await setSelect(p1, '#gm-set-move', '60');
  await p1.wait(`${txt('#gm-status')}.includes('每步 60 秒')`, '房主把每步限时改为 60 秒');
  await p1.wait(`document.querySelector('#log').innerText.includes('房主更新限时')`, '日志记录限时变更');

  // 第二个标签页：直接打开 /r/CODE，进入昵称输入
  const p2 = await Page.open(`${APP}/r/${room}`);
  await p2.wait(`!!document.querySelector('#join-name')`, '加入页出现');
  await setInput(p2, '#join-name', '页面乙');
  await p2.eval(`document.querySelector('#join-go').click()`);
  await p2.wait(`!!document.querySelector('#gm-canvas')`, '乙进入棋盘');
  await p2.wait(`${txt('#gm-status')}.includes('等待对手落子')`, '乙执白等待');
  await p1.wait(`${txt('#gm-status')}.includes('轮到你了')`, '甲执黑可以落子');
  ok((await p1.eval(`document.querySelectorAll('.chip').length`)) === 2, '玩家列表显示两人');
  ok((await p2.eval(`!document.querySelector('#gm-set-total') && !document.querySelector('#gm-set-move')`)) === true, '非房主看不到限时选择器');
  // 开局后双方都能看到倒计时：总限时约 5 分钟、本步约 60 秒
  const clockText = (sel) => `(document.querySelector(${JSON.stringify(sel)})?.textContent || '')`;
  await p1.wait(`/^(0[45]):[0-9][0-9]$/.test(${clockText('[data-clock="total"] .v')})`, '甲看到总限时倒计时');
  await p1.wait(`/^(01:00|00:5[0-9])$/.test(${clockText('[data-clock="move"] .v')})`, '甲看到本步 60 秒倒计时');
  await p2.wait(`/^(01:00|00:5[0-9])$/.test(${clockText('[data-clock="move"] .v')})`, '乙也看到本步倒计时');
  ok((await p1.eval(`${clockText('[data-clock="total"] .k')}`)) === '总限时', '总限时标签正确');

  // 对局：前 8 手轮流落子，第 9 手甲在 7 行连五
  const moves = [
    ['p1', 7, 7], ['p2', 8, 8],
    ['p1', 7, 8], ['p2', 8, 9],
    ['p1', 7, 9], ['p2', 8, 10],
    ['p1', 7, 10], ['p2', 8, 11],
  ];
  for (const [who, r, c] of moves) {
    const page = who === 'p1' ? p1 : p2;
    await clickCell(page, r, c);
    const other = who === 'p1' ? p2 : p1;
    await other.wait(`${txt('#gm-status')}.includes('轮到你了')`, `${who} 在 (${r},${c}) 落子后轮到对方`);
    if (r === 7 && c === 7) {
      // 换手后每步计时重新开始，轮到的一方显示"你的本步"
      await p2.wait(`/^(01:00|00:5[0-9])$/.test(${clockText('[data-clock="move"] .v')})`, '落子换手后乙的本步计时重新计时');
      ok((await p2.eval(`${clockText('[data-clock="move"] .k')}`)).includes('你的本步'), '轮到的一方本步标签高亮为"你的本步"');
    }
  }
  await clickCell(p1, 7, 11);
  await p1.wait(`${txt('#gm-status')}.includes('你赢了')`, '甲看到获胜');
  await p2.wait(`${txt('#gm-status')}.includes('你输了')`, '乙看到失败');
  await checkThemeResult(p1, '.result-banner', 'rgb(245, 230, 186)', 'gomoku');

  // 刷新页面自动凭 token 重连回原座位
  await p2.eval(`window.__beforeReload = true; 1`);
  await p2.send('Page.reload');
  await p2.wait(`window.__beforeReload === undefined && ${txt('#gm-status')}.includes('你输了') && document.querySelectorAll('.chip').length === 2`, '刷新后恢复对局与座位');
  ok(true, '刷新后凭 sessionStorage 凭证自动重连');
  await p2.wait(`!!document.querySelector('#gm-actions button[data-act="rematch"]')`, '看到再来一局按钮');

  // 双方再来一局 → 换色
  await p2.eval(`document.querySelector('#gm-actions button[data-act="rematch"]').click()`);
  await p1.wait(`!!document.querySelector('#gm-actions button[data-act="rematch"]')`, '甲看到再来一局按钮');
  await p1.eval(`document.querySelector('#gm-actions button[data-act="rematch"]').click()`);
  await p1.wait(`${txt('#gm-status')}.includes('你执白')`, '甲重开后执白');
  await p2.wait(`${txt('#gm-status')}.includes('你执黑')`, '乙重开后执黑');
  ok(true, '再来一局后颜色互换');

  // 悔棋：重开后 B（p2）执黑先手。B(7,7) A(8,8) → 轮到 B，B 点悔棋 → A 同意 → 撤回两手仍轮到 B
  await p2.wait(`${txt('#gm-status')}.includes('轮到你了')`, '重开后轮到黑方');
  ok((await p2.eval(`document.querySelector('#gm-actions button[data-act="undo_request"]')?.disabled`)) === true, '空棋盘时悔棋按钮禁用');
  await clickCell(p2, 7, 7);
  await p1.wait(`${txt('#gm-status')}.includes('轮到你了')`, '重开后 B 落子，轮到 A');
  await clickCell(p1, 8, 8);
  await p2.wait(`${txt('#gm-status')}.includes('轮到你了')`, 'A 落子后轮到 B');
  ok((await p2.eval(`document.querySelector('#gm-actions button[data-act="undo_request"]').disabled`)) === false, '自己回合且有两手时悔棋按钮可用');
  await p2.eval(`document.querySelector('#gm-actions button[data-act="undo_request"]').click()`);
  await p2.wait(`document.querySelector('#gm-actions').innerText.includes('已申请悔棋')`, '发起方看到等待回应');
  await p1.wait(`!!document.querySelector('#gm-actions button[data-act="undo_yes"]')`, '对手看到同意/拒绝按钮');
  await p1.eval(`document.querySelector('#gm-actions button[data-act="undo_yes"]').click()`);
  await p2.wait(`${txt('#gm-status')}.includes('轮到你了') && document.querySelector('#gm-actions button[data-act="undo_request"]').disabled === true`, '同意悔棋后两手撤回，轮到 B 且无可悔之棋');
  await p1.wait(`${txt('#gm-status')}.includes('等待对手落子')`, '悔棋生效后轮到对手');
  ok((await p1.eval(`document.querySelector('#log').innerText.includes('悔棋')`)) === true, '事件日志记录悔棋');
  ok((await p2.eval(`document.querySelector('#log').innerText.includes('悔棋')`)) === true, '发起方日志也有悔棋记录');

  // 客户端主动心跳：静置 27 秒（> 25 秒静默阈值）→ 前端应自行发一次应用层 ping 并收到 pong，
  // 期间不应出现重连提示；之后对局仍可正常落子。
  // 先把 p2 切到前台：Chrome 会节流后台标签页的定时器，导致看门狗不跑。
  await p2.send('Page.bringToFront');
  await sleep(100);
  await p2.eval(`(() => {
    window.__pingCount = 0;
    window.__badgeLog = [];
    if (!WebSocket.prototype.__wrappedByTest) {
      const orig = WebSocket.prototype.send;
      WebSocket.prototype.send = function (data) {
        try {
          const m = JSON.parse(data);
          if (m && m.type === 'ping') window.__pingCount++;
        } catch (e) { /* ignore */ }
        return orig.call(this, data);
      };
      WebSocket.prototype.__wrappedByTest = true;
    }
    const el = document.querySelector('#conn-badge');
    if (el) {
      new MutationObserver(() => window.__badgeLog.push(el.textContent.trim()))
        .observe(el, { childList: true, characterData: true, subtree: true });
    }
    return true;
  })()`);
  // 看门狗每 5 秒检查一次，"静默满 25 秒"后的 0~5 秒内会发 ping，这里最多等 40 秒（留余量防节流抖动）
  let pingCount = 0;
  const idleStart = Date.now();
  while (Date.now() - idleStart < 40000) {
    pingCount = await p2.eval(`window.__pingCount`);
    if (pingCount >= 1) break;
    await sleep(500);
  }
  await sleep(400); // 留出 pong 往返时间
  const badgeLog = await p2.eval(`window.__badgeLog`);
  ok(pingCount >= 1, `静默 25~30 秒后前端主动发了 ping（实际 ${pingCount} 次）`);
  ok(Array.isArray(badgeLog) && badgeLog.every((t) => t === ''), `心跳期间没有触发重连提示（${JSON.stringify(badgeLog)}）`);
  ok((await p2.eval(`document.querySelector('#conn-badge').textContent.trim()`)) === '', '心跳后连接状态仍为已连接');
  await clickCell(p2, 7, 7);
  await p1.wait(`${txt('#gm-status')}.includes('轮到你了')`, '静置 27 秒后仍能正常落子');
  ok(true, '心跳后对局仍可正常进行');

  ok(p1.errors.length === 0, `页面甲无 JS 异常${p1.errors.length ? ': ' + p1.errors.join(' | ') : ''}`);
  ok(p2.errors.length === 0, `页面乙无 JS 异常${p2.errors.length ? ': ' + p2.errors.join(' | ') : ''}`);
  p1.close();
  p2.close();
}

async function countPainted(page) {
  return page.eval(`(() => {
    const cv = document.querySelector('#dg-canvas');
    if (!cv) return -1;
    const g = cv.getContext('2d');
    const d = g.getImageData(0, 0, cv.width, cv.height).data;
    let n = 0;
    for (let i = 0; i < d.length; i += 4) {
      if (d[i] < 235 || d[i + 1] < 235 || d[i + 2] < 235) n++;
    }
    return n;
  })()`);
}

async function submitGuess(page, text) {
  await setInput(page, '#chat-input', text);
  const sent = await page.eval(`(() => {
    const input = document.querySelector('#chat-input');
    if (input.disabled) return false;
    document.querySelector('#chat-form').requestSubmit();
    return true;
  })()`);
  await sleep(150);
  return sent;
}

async function testDrawGuessUi() {
  console.log('\n== 浏览器 · 你画我猜 ==');
  const host = await Page.open(APP + '/');
  await host.wait(`!!document.querySelector('#name-input')`, '首页加载');
  await setInput(host, '#name-input', '画手');
  await host.eval(`document.querySelector('[data-create="draw_guess"]').click()`);
  const room = await host.wait(
    `(() => { const t = ${txt('#room-code')}; return /^[A-Z0-9]{6}$/.test(t) ? t : ''; })()`,
    '创建你画我猜房间'
  );
  await host.wait(`${txt('#game-title')} === '你画我猜'`, '标题为你画我猜');
  await host.wait(`!!document.querySelector('.dg')`, '画板区域已挂载');
  ok((await host.eval(`document.body.innerText.includes('等待房主')`)) === true, '等待开始提示显示');

  const p2 = await Page.open(`${APP}/r/${room}`);
  await p2.wait(`!!document.querySelector('#join-name')`, '加入页');
  await setInput(p2, '#join-name', '猜者一');
  await p2.eval(`document.querySelector('#join-go').click()`);
  await p2.wait(`!!document.querySelector('.dg')`, '猜者一进入');

  const p3 = await Page.open(`${APP}/r/${room}`);
  await p3.wait(`!!document.querySelector('#join-name')`, '加入页');
  await setInput(p3, '#join-name', '猜者二');
  await p3.eval(`document.querySelector('#join-go').click()`);
  await p3.wait(`!!document.querySelector('.dg')`, '猜者二进入');
  await host.wait(`!!document.querySelector('#dg-word button[data-start]')`, '房主看到开始按钮');

  // 猜词规则：房主在等待阶段可切换；猜者看不到选择器，只能看到规则标签
  ok((await p2.eval(`!!document.querySelector('#dg-mode')`)) === false, '非房主看不到规则选择器');
  await setSelect(host, '#dg-mode', 'loose');
  await p2.wait(`!!document.querySelector('.dg-rule-tag')`, '切换宽松规则后猜者看到规则标签');
  await host.wait(`document.querySelector('#log').innerText.includes('猜词规则')`, '日志记录猜词规则变更');
  ok((await host.eval(`document.querySelector('#dg-mode').value`)) === 'loose', '房主选择器保持选中宽松');

  // 每局轮数：房主可在等待阶段改，猜者看不到选择器、只看到当前轮数文案
  ok((await p2.eval(`!!document.querySelector('#dg-rounds')`)) === false, '非房主看不到轮数选择器');
  ok((await p2.eval(`document.querySelector('#dg-word').innerText.includes('每局轮数：3 轮')`)) === true, '默认轮数文案为 3 轮');
  await setSelect(host, '#dg-rounds', '2');
  await host.wait(`document.querySelector('#log').innerText.includes('共 2 轮')`, '日志记录轮数变更');
  await p2.wait(`document.querySelector('#dg-word').innerText.includes('每局轮数：2 轮')`, '猜者看到新轮数 2 轮');
  ok((await host.eval(`document.querySelector('#dg-rounds').value`)) === '2', '房主轮数选择器保持 2 轮');

  await host.eval(`document.querySelector('#dg-word button[data-start]').click()`);
  await host.wait(`document.querySelectorAll('.cand-btn').length === 3`, '画手看到 3 个候选词');
  await p2.wait(`${txt('#dg-word')}.includes('等待')`, '猜者看到等待选词');
  ok((await p2.eval(`document.querySelectorAll('.cand-btn').length`)) === 0, '猜者看不到候选词按钮');

  await host.eval(`document.querySelector('.cand-btn').click()`);
  await host.wait(`document.querySelector('#dg-word .w') && !document.querySelector('.cand-btn')`, '选词后显示题目');
  await host.wait(`getComputedStyle(document.querySelector('#dg-tools')).display !== 'none'`, '画手看到画图工具');
  await p2.wait(`getComputedStyle(document.querySelector('#dg-tools')).display === 'none'`, '猜者没有画图工具');
  const word = (await host.eval(`${txt('#dg-word .w')}`)).trim();
  ok(word.length >= 2, `画手看到词：${word}`);
  const masked = (await p2.eval(`${txt('#dg-word .w')}`)).trim();
  ok(masked.includes('＿') && !masked.includes(word), `猜者看到掩码：${masked}`);
  const hintText = await p2.eval(`${txt('#dg-word')}`);
  ok(
    word.length === 2 ? hintText.includes('两字词不提供首字提示') : hintText.includes('作画过半或猜错多次'),
    `提示文案与字数匹配（${word.length} 字）`
  );
  ok((await p2.eval(`document.querySelector('#chat-input').disabled`)) === false, '猜者输入框可用');

  // 画手在画板上画一笔（每一笔 = 一次按下-拖动-抬起，带独立 sid）
  const drawStrokeOnHost = async () => {
    await host.eval(`(() => {
      const cv = document.querySelector('#dg-canvas');
      const rect = cv.getBoundingClientRect();
      const mk = (type, fx, fy) => new PointerEvent(type, {
        clientX: rect.left + fx * rect.width, clientY: rect.top + fy * rect.height,
        bubbles: true, pointerId: 7, pointerType: 'mouse', isPrimary: true, button: 0,
      });
      cv.dispatchEvent(mk('pointerdown', 0.2, 0.3));
      for (let i = 1; i <= 16; i++) cv.dispatchEvent(mk('pointermove', 0.2 + i * 0.03, 0.3 + Math.sin(i / 2.5) * 0.12));
      cv.dispatchEvent(mk('pointerup', 0.68, 0.3));
      return true;
    })()`);
    await sleep(350);
  };
  const before = await countPainted(p2);
  await drawStrokeOnHost();
  const after = await countPainted(p2);
  ok(after > before + 50, `猜者画面同步到笔画（像素 ${before} → ${after}）`);
  const hostPainted = await countPainted(host);
  ok(hostPainted > 50, '画手本地即时绘制');

  // 撤销上一笔：画手点「撤销一笔」→ 双方画布回到空白；再画一笔恢复
  ok((await host.eval(`!!document.querySelector('#dg-tools button[data-act="undo"]')`)) === true, '画手工具条有撤销一笔按钮');
  await host.eval(`document.querySelector('#dg-tools button[data-act="undo"]').click()`);
  await p2.wait(`(() => {
    const cv = document.querySelector('#dg-canvas');
    const g = cv.getContext('2d');
    const d = g.getImageData(0, 0, cv.width, cv.height).data;
    let n = 0;
    for (let i = 0; i < d.length; i += 4) if (d[i] < 235 || d[i + 1] < 235 || d[i + 2] < 235) n++;
    return n;
  })() <= 5`, '撤销后猜者画布清空');
  ok((await countPainted(host)) <= 5, '撤销后画手画布也清空');
  await drawStrokeOnHost();
  await p2.wait(`(() => {
    const cv = document.querySelector('#dg-canvas');
    const g = cv.getContext('2d');
    const d = g.getImageData(0, 0, cv.width, cv.height).data;
    let n = 0;
    for (let i = 0; i < d.length; i += 4) if (d[i] < 235 || d[i + 1] < 235 || d[i + 2] < 235) n++;
    return n;
  })() > 50`, '撤销后再画一笔，猜者画面重新同步');
  ok(true, '撤销一笔：两端画布同步清空并可继续作画');

  // 调色盘：展开有 49 个预设色；选一个预设色后收起并成为当前色，画出的笔画在猜者端显示为该颜色
  const countColorOn = (page, r, g, b) => page.eval(`(() => {
    const cv = document.querySelector('#dg-canvas');
    const g2 = cv.getContext('2d');
    const d = g2.getImageData(0, 0, cv.width, cv.height).data;
    let n = 0;
    for (let i = 0; i < d.length; i += 4) if (Math.abs(d[i] - ${r}) < 30 && Math.abs(d[i + 1] - ${g}) < 30 && Math.abs(d[i + 2] - ${b}) < 30) n++;
    return n;
  })()`);
  await host.eval(`document.querySelector('#dg-tools .pal-btn').click()`);
  await host.wait(`document.querySelectorAll('#dg-pal-pop .pal-cell').length === 49`, '调色盘展开 49 个预设色');
  await host.eval(`document.querySelector('#dg-pal-pop [data-pal-color="#15803d"]').click()`);
  await host.wait(`!document.querySelector('#dg-pal-pop')`, '选中预设色后调色盘收起');
  ok((await host.eval(`document.querySelector('#dg-tools .pal-btn').style.getPropertyValue('--cur').trim()`)) === '#15803d', '调色盘按钮显示当前色');
  await drawStrokeOnHost();
  await p2.wait(`(() => {
    const cv = document.querySelector('#dg-canvas');
    const g2 = cv.getContext('2d');
    const d = g2.getImageData(0, 0, cv.width, cv.height).data;
    let n = 0;
    for (let i = 0; i < d.length; i += 4) if (Math.abs(d[i] - 21) < 30 && Math.abs(d[i + 1] - 128) < 30 && Math.abs(d[i + 2] - 61) < 30) n++;
    return n;
  })() > 30`, '调色盘预设色笔画同步到猜者');
  ok(true, '调色盘：49 个预设色可选，选色后笔画颜色同步到猜者');

  // 自定义取色器：原生 color 输入改成 #123456 → 确认后面板收起并生效
  await host.eval(`document.querySelector('#dg-tools .pal-btn').click()`);
  await host.wait(`!!document.querySelector('#dg-pal-pop #dg-color-custom')`, '调色盘提供自定义取色器');
  await host.eval(`(() => {
    const el = document.querySelector('#dg-color-custom');
    el.value = '#123456';
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await host.wait(`!document.querySelector('#dg-pal-pop')`, '自定义颜色确认后调色盘收起');
  ok((await host.eval(`document.querySelector('#dg-tools .pal-btn').style.getPropertyValue('--cur').trim()`)) === '#123456', '自定义颜色成为当前色');
  await drawStrokeOnHost();
  await p2.wait(`(() => {
    const cv = document.querySelector('#dg-canvas');
    const g2 = cv.getContext('2d');
    const d = g2.getImageData(0, 0, cv.width, cv.height).data;
    let n = 0;
    for (let i = 0; i < d.length; i += 4) if (Math.abs(d[i] - 18) < 30 && Math.abs(d[i + 1] - 52) < 30 && Math.abs(d[i + 2] - 86) < 30) n++;
    return n;
  })() > 30`, '自定义颜色笔画同步到猜者');
  ok(true, '自定义颜色可选并同步到猜者');

  // 橡皮擦：激活后按同一路径画一遍，白色更粗的笔迹覆盖之前的彩色笔画，猜者端对应色像素消失
  const beforeErase = await countColorOn(p2, 18, 52, 86);
  ok(beforeErase > 30, `橡皮擦前画布上有自定义色笔画（${beforeErase} 像素）`);
  await host.eval(`document.querySelector('#dg-tools [data-tool="eraser"]').click()`);
  ok((await host.eval(`document.querySelector('#dg-tools [data-tool="eraser"]').classList.contains('active')`)) === true, '橡皮擦按钮进入激活态');
  ok((await host.eval(`document.querySelector('#dg-canvas').style.cursor`)) === 'cell', '橡皮擦光标提示切换');
  await drawStrokeOnHost();
  await p2.wait(`(() => {
    const cv = document.querySelector('#dg-canvas');
    const g2 = cv.getContext('2d');
    const d = g2.getImageData(0, 0, cv.width, cv.height).data;
    let n = 0;
    for (let i = 0; i < d.length; i += 4) if (Math.abs(d[i] - 18) < 30 && Math.abs(d[i + 1] - 52) < 30 && Math.abs(d[i + 2] - 86) < 30) n++;
    return n;
  })() <= 2`, '橡皮擦覆盖后猜者画面不再有该颜色像素');
  ok(true, '橡皮擦：猜者端笔画被白色覆盖（画布变白）');
  // 撤销橡皮擦：被擦掉的笔画恢复
  await host.eval(`document.querySelector('#dg-tools button[data-act="undo"]').click()`);
  await p2.wait(`(() => {
    const cv = document.querySelector('#dg-canvas');
    const g2 = cv.getContext('2d');
    const d = g2.getImageData(0, 0, cv.width, cv.height).data;
    let n = 0;
    for (let i = 0; i < d.length; i += 4) if (Math.abs(d[i] - 18) < 30 && Math.abs(d[i + 1] - 52) < 30 && Math.abs(d[i + 2] - 86) < 30) n++;
    return n;
  })() > 30`, '撤销橡皮擦后彩色笔画恢复');
  ok(true, '橡皮擦笔画可撤销，被擦掉的颜色恢复');
  // 再点一次橡皮擦切回画笔
  await host.eval(`document.querySelector('#dg-tools [data-tool="eraser"]').click()`);
  ok((await host.eval(`document.querySelector('#dg-tools [data-tool="eraser"]').classList.contains('active')`)) === false, '橡皮擦再点一次切回画笔');

  // 猜错
  ok(await submitGuess(p2, '肯定不是这个'), '猜者发送错误猜测');
  await p2.wait(`document.querySelector('#dg-feed').innerText.includes('肯定不是这个')`, '错误猜测进入记录');
  const wrongFeed = await p3.eval(`document.querySelector('#dg-feed').innerText`);
  ok(wrongFeed.includes('肯定不是这个'), '其他猜者也能看到错误猜测');

  // 猜错内容不泄露答案：猜者二的"文字"提示里仍然是掩码
  ok(!(await p3.eval(`document.body.innerText`)).includes(word) || word.length < 2, '页面不含答案原文');

  // 猜对（与上一条错误猜测间隔超过 250ms 节流窗口）
  await sleep(300);
  ok(await submitGuess(p2, word), '猜者一提交正确答案');
  await p2.wait(`document.querySelector('#log').innerText.includes('猜中了')`, '事件日志显示猜中与加分');
  await p2.wait(`document.querySelector('#dg-feed').innerText.includes(${JSON.stringify(word)})`, '猜中者自己的记录显示答案');
  await p2.wait(`document.querySelector('#chat-input').placeholder.includes('已猜中')`, '猜中后输入框禁用并提示');
  const s2 = await p3.eval(`document.querySelector('#dg-scores').innerText`);
  ok(s2.includes('100'), '计分板显示 100 分');

  // 第二个猜者猜中 → 公布答案
  ok(await submitGuess(p3, word), '猜者二提交答案');
  await p3.wait(`document.querySelector('#dg-word .w')?.textContent.trim() === ${JSON.stringify(word)}`, '公布阶段显示答案');
  await host.wait(`document.querySelector('#dg-word .w')?.textContent.trim() === ${JSON.stringify(word)}`, '画手看到公布答案');
  const s3 = await host.eval(`document.querySelector('#dg-scores').innerText`);
  ok(s3.includes('80') && s3.includes('60'), '两人猜中得分 100/80，画手累计 60');

  // 公布阶段：展示完整画作（标注「本轮画作」）+ 本轮得分明细
  await host.wait(`document.querySelectorAll('#dg-word .round-row').length === 3`, '公布阶段显示 3 行得分明细');
  const detail = await host.eval(`document.querySelector('#dg-word .round-detail').innerText`);
  ok(detail.includes('画手') && detail.includes('第 1 个猜中') && detail.includes('第 2 个猜中'), '明细标注画手与猜中顺序');
  ok(detail.includes('+100') && detail.includes('+80') && detail.includes('+60'), '明细包含各人本轮得分 +100/+80/+60');
  ok((await host.eval(`document.querySelector('#dg-wrap').classList.contains('reveal')`)) === true, '公布阶段画布进入「本轮画作」状态');
  ok((await host.eval(`document.querySelector('#dg-art-tag').offsetWidth > 0`)) === true, '画布显示「本轮画作」标签');
  const paintedInReveal = await host.eval(`(() => {
    const cv = document.querySelector('#dg-canvas');
    const g = cv.getContext('2d');
    const d = g.getImageData(0, 0, cv.width, cv.height).data;
    let n = 0;
    for (let i = 0; i < d.length; i += 4) if (d[i] < 235 || d[i + 1] < 235 || d[i + 2] < 235) n++;
    return n;
  })()`);
  ok(paintedInReveal > 50, '公布阶段画作仍然显示在画布上');

  // 公布阶段：猜词记录里猜中的行显示答案词（作画阶段只显示「猜中了！」）
  const hostFeedReveal = await host.eval(`document.querySelector('#dg-feed').innerText`);
  ok(hostFeedReveal.includes(word), `公布阶段猜词记录显示答案词（${JSON.stringify(hostFeedReveal)}）`);

  // 重播画作：点击后画布逐笔重放（采样像素由少到多），播完保留完整画作
  // 先把画手页切到前台：Chrome 会节流后台标签页的定时器，后台时 30ms 的逐笔动画会被压到 1s 一次
  await host.send('Page.bringToFront');
  await sleep(100);
  ok((await host.eval(`!!document.querySelector('#dg-replay')`)) === true, '公布阶段有「重播画作」按钮');
  await host.eval(`(() => {
    window.__replaySamples = [];
    const cv = document.querySelector('#dg-canvas');
    const g = cv.getContext('2d');
    const sample = () => {
      const d = g.getImageData(0, 0, cv.width, cv.height).data;
      let n = 0;
      for (let i = 0; i < d.length; i += 4) if (d[i] < 235 || d[i + 1] < 235 || d[i + 2] < 235) n++;
      window.__replaySamples.push(n);
    };
    document.querySelector('#dg-replay').click();
    window.__replayTimer = setInterval(sample, 60);
    return true;
  })()`);
  await sleep(1700);
  const samples = await host.eval(`(() => { clearInterval(window.__replayTimer); return window.__replaySamples; })()`);
  const sampleMin = Math.min(...samples);
  const sampleMax = Math.max(...samples);
  ok(samples.length >= 5 && sampleMin < sampleMax, `重播逐笔重绘（采样 ${samples.length} 次：min=${sampleMin} max=${sampleMax}）`);
  ok(sampleMax > 50, '重播结束后保留完整画作');

  // 进入第 2 轮（本局设为 2 轮）：普通画布清空，右侧出现「上一轮画作」缩略图 + 上轮答案
  await p2.wait(`document.querySelector('#dg-banner')?.innerText.includes('第 2 / 2 轮')`, '进入第 2 轮选词', 9000);
  await p2.wait(
    `!document.querySelector('#dg-last-panel').hidden && document.querySelector('#dg-last-word').innerText.includes(${JSON.stringify(word)})`,
    '上一轮画作面板出现并标注答案'
  );
  const thumbPainted = await p2.eval(`(() => {
    const cv = document.querySelector('#dg-last-canvas');
    const g = cv.getContext('2d');
    const d = g.getImageData(0, 0, cv.width, cv.height).data;
    let n = 0;
    for (let i = 0; i < d.length; i += 4) if (d[i] < 235 || d[i + 1] < 235 || d[i + 2] < 235) n++;
    return n;
  })()`);
  ok(thumbPainted > 50, `上一轮画作已在缩略图画布上绘制（${thumbPainted} 像素）`);
  ok((await p2.eval(`document.querySelector('#dg-word').innerText.includes('每局轮数：2 轮')`)) === false, '对局中面板不再显示大厅轮数设置（隐藏由服务端视图控制）');

  ok(host.errors.length === 0, `画手页无 JS 异常${host.errors.length ? ': ' + host.errors.join(' | ') : ''}`);
  ok(p2.errors.length === 0, `猜者一页无 JS 异常${p2.errors.length ? ': ' + p2.errors.join(' | ') : ''}`);
  ok(p3.errors.length === 0, `猜者二页无 JS 异常${p3.errors.length ? ': ' + p3.errors.join(' | ') : ''}`);
  host.close();
  p2.close();
  p3.close();
}

async function testRoomsUi() {
  console.log('\n== 浏览器 · 公开房间列表 / 快速加入 / 房间密码 ==');
  // 1) 创建公开的五子棋房（等待中）
  const pubHost = await Page.open(APP + '/');
  await pubHost.wait(`!!document.querySelector('#name-input')`, '首页加载（公开房）');
  await setInput(pubHost, '#name-input', '房东甲');
  await pubHost.eval(`document.querySelector('[data-create="gomoku"]').click()`);
  const roomPub = await pubHost.wait(
    `(() => { const t = ${txt('#room-code')}; return /^[A-Z0-9]{6}$/.test(t) ? t : ''; })()`,
    '公开房创建成功'
  );
  // 2) 创建带密码的你画我猜房
  const lockHost = await Page.open(APP + '/');
  await lockHost.wait(`!!document.querySelector('#name-input')`, '首页加载（带锁房）');
  await setInput(lockHost, '#name-input', '锁房东');
  await setInput(lockHost, '#home-password', 'mima123');
  await lockHost.eval(`document.querySelector('[data-create="draw_guess"]').click()`);
  const roomLock = await lockHost.wait(
    `(() => { const t = ${txt('#room-code')}; return /^[A-Z0-9]{6}$/.test(t) ? t : ''; })()`,
    '带锁房创建成功'
  );
  await lockHost.wait(`document.querySelector('#log').innerText.includes('已设房间密码')`, '带锁房日志提示已设密码');

  // 3) 第三个标签页打开首页：公开房间列表里能看到两个房间，带锁房有锁标记与密码框
  const finder = await Page.open(APP + '/');
  await finder.wait(`!!document.querySelector('#name-input')`, '首页加载（发现者）');
  await setInput(finder, '#name-input', '发现者');
  await finder.wait(`!!document.querySelector('.room-row[data-room="${roomPub}"]')`, '列表出现公开房');
  await finder.wait(`!!document.querySelector('.room-row[data-room="${roomLock}"]')`, '列表出现带锁房');
  await setSelect(finder,'#room-filter','draw_guess');
  await finder.wait(`!document.querySelector('.room-row[data-room="${roomPub}"]') && !!document.querySelector('.room-row[data-room="${roomLock}"]')`, '选择游戏筛选');
  await setSelect(finder,'#room-filter','');
  await finder.wait(`!!document.querySelector('.room-row[data-room="${roomPub}"]') && !!document.querySelector('.room-row[data-room="${roomLock}"]')`, '恢复全部游戏');
  const pwSelector = `.room-row[data-room="${roomLock}"] [data-pw]`;
  await setInput(finder,pwSelector,'draft123');
  await finder.eval(`document.querySelector(${JSON.stringify(pwSelector)}).focus(); document.querySelector('#rooms-refresh').click()`);
  await sleep(300);
  ok(await finder.eval(`document.querySelector(${JSON.stringify(pwSelector)}).value==='draft123' && document.activeElement===document.querySelector(${JSON.stringify(pwSelector)})`),'大厅刷新保留密码草稿和焦点');
  ok(
    (await finder.eval(`!!document.querySelector('.room-row[data-room="${roomPub}"] .lock-tag')`)) === false,
    '公开房没有锁标记'
  );
  ok(
    (await finder.eval(`!!document.querySelector('.room-row[data-room="${roomLock}"] .lock-tag') && !!document.querySelector('.room-row[data-room="${roomLock}"] [data-pw]')`)) === true,
    '带锁房显示锁标记与密码输入框'
  );
  const rowText = await finder.eval(`document.querySelector('.room-row[data-room="${roomPub}"]').innerText`);
  ok(rowText.includes('五子棋') && rowText.includes('房东甲') && rowText.includes('1/8') && rowText.includes('等待中'), `列表行信息完整：${rowText.replace(/\s+/g, ' ')}`);

  // 4) 从列表点击公开房的「加入」→ 直接进入房间并开局
  await finder.eval(`document.querySelector('.room-row[data-room="${roomPub}"] [data-join-room]').click()`);
  await finder.wait(`!!document.querySelector('#gm-canvas') && ${txt('#room-code')} === ${JSON.stringify(roomPub)}`, '从列表进入公开房');
  await finder.wait(`${txt('#gm-status')}.includes('等待对手落子')`, '作为第二位玩家进入对局');
  ok(true, '公开房间列表一键加入成功');

  // 5) 带锁房：直接打开 /r/CODE → 加入页要密码；错密码报错留在加入页，对密码进入
  const guest = await Page.open(`${APP}/r/${roomLock}`);
  await guest.wait(`!!document.querySelector('#join-name') && !!document.querySelector('#join-password')`, '加入页有密码输入框');
  await setInput(guest, '#join-name', '访客');
  await setInput(guest, '#join-password', 'wrong');
  await guest.eval(`document.querySelector('#join-go').click()`);
  await guest.wait(`document.body.innerText.includes('房间密码不正确')`, '错误密码提示停留在加入页');
  ok((await guest.eval(`!!document.querySelector('#join-password')`)) === true, '密码错误后仍可重新输入');
  await setInput(guest, '#join-password', 'mima123');
  await guest.eval(`document.querySelector('#join-go').click()`);
  await guest.wait(`!!document.querySelector('.dg') && ${txt('#room-code')} === ${JSON.stringify(roomLock)}`, '正确密码进入带锁房');
  ok(true, '房间密码校验生效');

  // 6) 快速加入：首页点「快速加入」自动进入一个可加入的公开房间
  const quick = await Page.open(APP + '/');
  await quick.wait(`!!document.querySelector('#name-input') && !!document.querySelector('#quick-join')`, '首页有快速加入按钮');
  await setInput(quick, '#name-input', '随机路人');
  await quick.eval(`document.querySelector('#quick-join').click()`);
  await quick.wait(`/^[A-Z0-9]{6}$/.test(${txt('#room-code')}) && !!document.querySelector('#stage')`, '快速加入进入某个房间');
  ok(true, '快速加入成功进入公开房间');

  ok(pubHost.errors.length === 0, `公开房房主页无 JS 异常${pubHost.errors.length ? ': ' + pubHost.errors.join(' | ') : ''}`);
  ok(finder.errors.length === 0, `发现者页无 JS 异常${finder.errors.length ? ': ' + finder.errors.join(' | ') : ''}`);
  ok(guest.errors.length === 0, `访客页无 JS 异常${guest.errors.length ? ': ' + guest.errors.join(' | ') : ''}`);
  ok(quick.errors.length === 0, `快速加入页无 JS 异常${quick.errors.length ? ': ' + quick.errors.join(' | ') : ''}`);
  pubHost.close();
  lockHost.close();
  finder.close();
  guest.close();
  quick.close();
}

// 统计坦克 canvas 上接近指定 RGB 的像素：数量、质心、横向范围（相对 canvas 尺寸的比例）
async function tankColorStats(page, r, g, b, tol = 28) {
  return page.eval(`(() => {
    const cv = document.querySelector('#tk-canvas');
    if (!cv) return null;
    const g2 = cv.getContext('2d');
    const d = g2.getImageData(0, 0, cv.width, cv.height).data;
    let n = 0, sx = 0, sy = 0;
    for (let y = 0; y < cv.height; y++) {
      for (let x = 0; x < cv.width; x++) {
        const i = (y * cv.width + x) * 4;
        if (Math.abs(d[i] - ${r}) < ${tol} && Math.abs(d[i + 1] - ${g}) < ${tol} && Math.abs(d[i + 2] - ${b}) < ${tol}) {
          n++; sx += x; sy += y;
        }
      }
    }
    return { n, cx: n ? sx / n : -1, cy: n ? sy / n : -1, w: cv.width, h: cv.height };
  })()`);
}

// 记录页面发出的 tank_input（挂在 WebSocket.prototype.send 上，先重置再收集）
async function hookTankInputs(page) {
  await page.eval(`(() => {
    window.__tkInputs = [];
    if (!WebSocket.prototype.__tkHook) {
      const orig = WebSocket.prototype.send;
      WebSocket.prototype.send = function (data) {
        try {
          const m = JSON.parse(data);
          if (m && m.type === 'tank_input') window.__tkInputs.push({ dir: m.dir, fire: m.fire });
        } catch (e) { /* ignore */ }
        return orig.call(this, data);
      };
      WebSocket.prototype.__tkHook = true;
    }
    return true;
  })()`);
}

async function tankKey(page, type, code, keyName, vk) {
  await page.send('Input.dispatchKeyEvent', {
    type,
    code,
    key: keyName,
    windowsVirtualKeyCode: vk,
    nativeVirtualKeyCode: vk,
  });
}

async function testTankUi() {
  console.log('\n== 浏览器 · 坦克大战 ==');
  const p1 = await Page.open(APP + '/');
  await p1.wait(`!!document.querySelector('#name-input')`, '首页加载（坦克）');
  ok((await p1.eval(`!!document.querySelector('[data-create="tank"]')`)) === true, '首页有坦克大战入口');
  ok((await p1.eval(`document.querySelector('[data-create="tank"]').innerText.includes('2–4 人实时对战')`)) === true, '坦克卡片文案正确');
  await setInput(p1, '#name-input', '坦克甲');
  await p1.eval(`document.querySelector('[data-create="tank"]').click()`);
  const room = await p1.wait(
    `(() => { const t = ${txt('#room-code')}; return /^[A-Z0-9]{6}$/.test(t) ? t : ''; })()`,
    '创建坦克房'
  );
  ok(room.length === 6, `创建成功，房间码 ${room}`);
  await p1.wait(`${txt('#game-title')} === '坦克大战'`, '标题为坦克大战');
  await p1.wait(`!!document.querySelector('#tk-canvas') && !!document.querySelector('#tk-overlay')`, '战场与浮层已挂载');
  ok((await p1.eval(`document.querySelector('#tk-wrap').dataset.phase`)) === 'lobby', '大厅阶段 data-phase=lobby');
  const ov1 = await p1.eval(`${txt('#tk-overlay')}`);
  ok(ov1.includes('坦克大战') && ov1.includes('至少 2 人'), '一人时浮层提示至少 2 人');
  ok((await p1.eval(`!!document.querySelector('[data-tk-start]')`)) === false, '一人时没有开始按钮');
  ok((await p1.eval(`document.querySelector('#tk-hud').textContent.includes('准备中')`)) === true, 'HUD 显示准备中');
  ok((await p1.eval(`document.querySelector('#tk-panel').textContent.includes('每人 3 条命')`)) === true, '大厅右侧展示玩法说明');

  // 第二人通过 /r/CODE 加入
  const p2 = await Page.open(`${APP}/r/${room}`);
  await p2.wait(`!!document.querySelector('#join-name')`, '加入页');
  await setInput(p2, '#join-name', '坦克乙');
  await p2.eval(`document.querySelector('#join-go').click()`);
  await p2.wait(`!!document.querySelector('#tk-canvas')`, '乙进入战场');
  await p2.wait(`document.querySelector('#tk-wrap').dataset.phase === 'lobby' && document.body.innerText.includes('等待房主开始')`, '乙看到等待房主开始');
  await p1.wait(`!!document.querySelector('#tk-overlay [data-tk-start]')`, '房主看到开始按钮');
  ok((await p2.eval(`!!document.querySelector('[data-tk-start]')`)) === false, '非房主没有开始按钮');

  await hookTankInputs(p1);
  await hookTankInputs(p2);
  await p1.send('Page.bringToFront');
  await sleep(100);
  await p1.eval(`document.querySelector('#tk-overlay [data-tk-start]').click()`);
  await p1.wait(`document.querySelector('#tk-wrap').dataset.phase === 'playing'`, '甲进入对局');
  await p2.wait(`document.querySelector('#tk-wrap').dataset.phase === 'playing'`, '乙进入对局');
  ok((await p1.eval(`document.querySelector('#tk-overlay').hidden`)) === true, '开局后浮层隐藏');
  await p1.wait(`${txt('#tk-phase-label')} === '对局中'`, 'HUD 阶段为对局中');
  await p1.wait(`/^0[23]:[0-5][0-9]$/.test(${txt('#tk-timer')})`, 'HUD 显示 3 分钟倒计时');
  await p1.wait(`document.querySelectorAll('#tk-board .tk-row').length === 2`, '参战名单显示两辆坦克');
  const board1 = await p1.eval(`document.querySelector('#tk-board').innerText`);
  ok(board1.includes('坦克甲') && board1.includes('坦克乙'), '名单含两位玩家昵称');
  ok((board1.match(/♥♥♥/g) || []).length === 2, '两辆坦克都显示 3 条命');
  ok(board1.includes('击毁 0'), '击毁数从 0 开始');
  await p1.wait(`document.querySelector('#tk-score').textContent.includes('3 命')`, 'HUD 显示自己的命数');
  await p1.wait(`/^[1-9][0-9]*$/.test(document.querySelector('#tk-wrap').dataset.seq || '')`, '已收到实时帧（data-seq 在增长）');
  await p1.wait(`/^(0[23]:[0-5][0-9])$/.test(${txt('#tk-timer')})`, '倒计时持续刷新');

  // 画面渲染：天蓝色己方坦克在左上出生点，红粉色对手坦克在右下出生点
  await p1.wait(`(() => {
    const cv = document.querySelector('#tk-canvas');
    const d = cv.getContext('2d').getImageData(0, 0, cv.width, cv.height).data;
    let n = 0;
    for (let i = 0; i < d.length; i += 4) {
      if (Math.abs(d[i] - 15) > 12 || Math.abs(d[i + 1] - 21) > 12 || Math.abs(d[i + 2] - 32) > 12) n++;
    }
    return n > 1500;
  })()`, '画布已绘制地图与坦克（非纯背景）');
  const blue0 = await tankColorStats(p1, 56, 189, 248);
  ok(!!blue0 && blue0.n > 80, `画布上渲染出己方坦克（天蓝色像素 ${blue0?.n}）`);
  ok(
    blue0.cx / blue0.w > 0.04 && blue0.cx / blue0.w < 0.18 && blue0.cy / blue0.h > 0.06 && blue0.cy / blue0.h < 0.24,
    `己方坦克初始位置在左上出生点（${(blue0.cx / blue0.w).toFixed(2)}, ${(blue0.cy / blue0.h).toFixed(2)}）`
  );
  const red0 = await tankColorStats(p1, 251, 113, 133);
  ok(!!red0 && red0.n > 80 && red0.cx / red0.w > 0.8 && red0.cy / red0.h > 0.7, `对手坦克渲染在右下出生点（红色像素 ${red0?.n}）`);

  // 键盘方向键：按住 → 发送 dir=1；画布上己方坦克向右移动；松开 → 发送 dir=null
  await tankKey(p1, 'rawKeyDown', 'ArrowRight', 'ArrowRight', 39);
  await sleep(500);
  await tankKey(p1, 'keyUp', 'ArrowRight', 'ArrowRight', 39);
  await sleep(220);
  const inputs1 = await p1.eval(`window.__tkInputs`);
  ok(inputs1.some((x) => x.dir === 1), `按住右方向键发送了 dir=1 的输入（共 ${inputs1.length} 条）`);
  ok(inputs1[inputs1.length - 1].dir === null && inputs1[inputs1.length - 1].fire === false, '松开方向键后发送 dir=null');
  const blue1 = await tankColorStats(p1, 56, 189, 248);
  ok(
    blue1.n > 80 && blue1.cx > blue0.cx + 0.03 * blue0.w,
    `按住右键后画布上的己方坦克向右移动（横向 ${(blue0.cx / blue0.w).toFixed(2)} → ${(blue1.cx / blue1.w).toFixed(2)}）`
  );
  ok(Math.abs(blue1.cy - blue0.cy) < 0.03 * blue0.h, '右移后纵向位置基本不变');
  ok(true, '键盘移动：输入 → 服务端模拟 → 客户端插值渲染位移');

  // 空格开火：按住期间发送 fire=true、画布出现黄色炮弹；松开发送 fire=false
  await p1.eval(`window.__tkInputs = []`);
  await tankKey(p1, 'rawKeyDown', 'Space', ' ', 32);
  let sawShell = false;
  for (let i = 0; i < 8 && !sawShell; i++) {
    await sleep(45);
    const shot = await tankColorStats(p1, 254, 240, 138, 36);
    if (shot && shot.n >= 6) sawShell = true;
  }
  await tankKey(p1, 'keyUp', 'Space', ' ', 32);
  await sleep(160);
  const inputs2 = await p1.eval(`window.__tkInputs`);
  ok(inputs2.some((x) => x.fire === true), '按住空格发送了 fire=true');
  ok(inputs2[inputs2.length - 1].fire === false, '松开空格后发送 fire=false');
  ok(sawShell, '按住空格后画布上出现炮弹（黄色像素）');

  // Shared runtime must release held input immediately when a native modal opens.
  await p1.eval('window.__tkInputs=[];document.activeElement?.blur()');
  await tankKey(p1,'rawKeyDown','ArrowRight','ArrowRight',39);
  await p1.wait('window.__tkInputs.some(x=>x.dir===1)','held movement before modal');
  await p1.eval("document.querySelector('#room-settings-btn').click()");
  await p1.wait("document.querySelector('#room-settings').open&&__tkInputs.at(-1).dir===null&&!__tkInputs.at(-1).fire",'modal releases held input');
  ok(true,'shared runtime releases movement on modal open');
  await tankKey(p1,'keyUp','ArrowRight','ArrowRight',39);
  await p1.eval("document.querySelector('#settings-done').click()");

  // 切到乙：WASD 也能移动（按住 A 向左 → dir=3），画布上对手坦克向左移动
  await p2.send('Page.bringToFront');
  await sleep(120);
  await p2.wait(`document.querySelector('#tk-wrap').dataset.phase === 'playing' && ${txt('#tk-phase-label')} === '对局中'`, '乙的 HUD 也显示对局中');
  await p2.wait(`/^0[23]:[0-5][0-9]$/.test(${txt('#tk-timer')})`, '乙也看到倒计时');
  const board2 = await p2.eval(`document.querySelector('#tk-board').innerText`);
  ok(board2.includes('坦克甲') && board2.includes('坦克乙'), '乙的计分板也显示双方');
  await p2.wait(`document.querySelector('#tk-score').textContent.includes('3 命')`, '乙的 HUD 显示自己的命数');
  await p2.eval(`window.__tkInputs = []`);
  await tankKey(p2, 'rawKeyDown', 'KeyA', 'a', 65);
  await sleep(420);
  await tankKey(p2, 'keyUp', 'KeyA', 'a', 65);
  await sleep(220);
  const p2Inputs = await p2.eval(`window.__tkInputs`);
  ok(p2Inputs.some((x) => x.dir === 3), 'WASD：按住 A 发送 dir=3（左）');
  ok(p2Inputs[p2Inputs.length - 1].dir === null, '松开 A 后停止');
  const red1 = await tankColorStats(p2, 251, 113, 133);
  ok(red1.n > 80 && red1.cx < red0.cx - 0.02 * red0.w, `乙的坦克在画布上向左移动（横向 ${(red0.cx / red0.w).toFixed(2)} → ${(red1.cx / red1.w).toFixed(2)}）`);

  // 乙点「离开」→ 只剩房主存活 → 房主看到结算浮层与「再来一局」
  await p2.eval(`document.querySelector('#leave-btn').click()`);
  await p2.wait(`!!document.querySelector('#name-input')`, '乙离开回到首页');
  await p1.wait(`document.querySelector('#tk-wrap').dataset.phase === 'finished'`, '甲看到对局结束');
  await p1.send('Page.bringToFront');
  await sleep(120);
  await p1.wait(`document.querySelector('#tk-overlay').hidden === false && ${txt('#tk-overlay')}.includes('你赢了')`, '结算浮层显示你赢了');
  ok((await p1.eval(`document.querySelector('#tk-overlay').textContent.includes('其他坦克全部被淘汰')`)) === true, '结算浮层显示结束原因');
  ok((await p1.eval(`!!document.querySelector('#tk-overlay [data-tk-start]')`)) === true, '房主看到再来一局按钮');
  ok((await p1.eval(`${txt('#tk-phase-label')} === '已结束'`)) === true, 'HUD 阶段变为已结束');
  ok((await p1.eval(`document.querySelector('#tk-timer').textContent.trim() === ''`)) === true, '结束后倒计时清空');
  ok((await p1.eval(`document.querySelector('#log').innerText.includes('获胜')`)) === true, '日志记录获胜');
  const seqA = await p1.eval(`document.querySelector('#tk-wrap').dataset.seq`);
  await checkThemeResult(p1, '.tk-ov-card', 'rgb(251, 247, 235)', 'tank');
  await sleep(420);
  const seqB = await p1.eval(`document.querySelector('#tk-wrap').dataset.seq`);
  ok(seqA === seqB, `结束后不再收到实时帧（seq 停在 ${seqB}）`);

  ok(p1.errors.length === 0, `坦克甲页无 JS 异常${p1.errors.length ? ': ' + p1.errors.join(' | ') : ''}`);
  ok(p2.errors.length === 0, `坦克乙页无 JS 异常${p2.errors.length ? ': ' + p2.errors.join(' | ') : ''}`);
  p1.close();
  p2.close();
}

async function testUserPointsUi() {
  console.log('\n== 浏览器 · 记住用户 / 积分组件 / 最近战绩 ==');
  const sfx = Date.now().toString(36).slice(-3);
  const nameA = `积分甲${sfx}`;
  const nameB = `积分乙${sfx}`;

  // 干净起点：清掉之前用例在浏览器里留下的用户缓存与房间会话
  const p1 = await Page.open(APP + '/');
  await p1.wait(`!!document.querySelector('#name-input')`, '首页加载（用户用例）');
  await resetToGuest(p1, '清空缓存后回到未登录状态');
  ok((await p1.eval(`${txt('#user-bar')}.includes('自动记住你')`)) === true, '未登录时提示会自动记住用户');

  // 输入昵称 → 点创建：先自动登录/注册（无密码，昵称唯一）再建房
  await setInput(p1, '#name-input', nameA);
  await p1.eval(`document.querySelector('[data-create="gomoku"]').click()`);
  const room = await p1.wait(
    `(() => { const t = ${txt('#room-code')}; return /^[A-Z0-9]{6}$/.test(t) ? t : ''; })()`,
    '自动登录并创建五子棋房'
  );
  ok(room.length === 6, `自动登录并建房成功（${room}）`);
  await p1.wait(`!!document.querySelector('#gm-canvas')`, '进入棋盘');
  await p1.wait(`document.querySelector('#points-chip')?.textContent.includes('0')`, '顶栏积分组件显示 0');
  ok(
    (await p1.eval(`document.querySelector('#points-chip').classList.contains('points-badge') && document.querySelector('#points-chip').textContent.includes('积分')`)) === true,
    '房间顶栏有积分组件（积分 0）'
  );
  const chipA0 = await p1.eval(`document.querySelector('#players .chip.me')?.innerText || ''`);
  ok(chipA0.includes(nameA) && chipA0.includes('0'), `玩家列表显示昵称与积分（${chipA0.replace(/\s+/g, ' ')}）`);
  const stored = await p1.eval(`JSON.parse(localStorage.getItem('party.user') || 'null')`);
  ok(
    !!stored && stored.nickname === nameA && typeof stored.token === 'string' && stored.token.length === 32,
    '登录后用户凭证写入浏览器缓存（localStorage）'
  );

  // 第二个页面直接打开房间链接：加入页自动带出已记住的昵称（跨标签页记住用户）
  const p2 = await Page.open(`${APP}/r/${room}`);
  await p2.wait(`!!document.querySelector('#join-name')`, '加入页');
  ok((await p2.eval(`document.querySelector('#join-name').value`)) === nameA, '新标签页的加入页自动带出已记住的昵称');
  await setInput(p2, '#join-name', nameB);
  await p2.eval(`document.querySelector('#join-go').click()`);
  await p2.wait(`!!document.querySelector('#gm-canvas')`, '乙进入棋盘');
  await p2.wait(`${txt('#gm-status')}.includes('等待对手落子')`, '乙执白等待');
  ok(
    (await p2.eval(`localStorage.getItem('party.user') && JSON.parse(localStorage.getItem('party.user')).nickname`)) === nameB,
    '加入页改昵称会切换并记住新用户'
  );
  await p1.wait(`document.querySelectorAll('#players .chip').length === 2`, '甲看到两人');

  // 甲认输 → 乙胜：结算积分 甲 +10、乙 +30，顶栏积分组件与玩家列表同步更新
  await p1.eval(`window.confirm = () => true; document.querySelector('#gm-actions button[data-act="resign"]').click(); 1`);
  await p1.wait(`${txt('#gm-status')}.includes('你输了')`, '甲看到认输结果');
  await p2.wait(`${txt('#gm-status')}.includes('你赢了')`, '乙看到获胜结果');
  await p1.wait(`document.querySelector('#points-chip')?.textContent.includes('10')`, '甲的顶栏积分组件更新为 10');
  await p2.wait(`document.querySelector('#points-chip')?.textContent.includes('30')`, '乙的顶栏积分组件更新为 30');
  const chipsA = await p1.eval(
    `[...document.querySelectorAll('#players .chip')].map((c) => c.innerText.replace(/\\s+/g, ' '))`
  );
  ok(
    chipsA.some((t) => t.includes(nameA) && t.includes('10')) && chipsA.some((t) => t.includes(nameB) && t.includes('30')),
    `玩家列表积分同步（${chipsA.join(' | ')}）`
  );
  await p1.wait(`document.querySelector('#log').innerText.includes('本局积分')`, '房间日志记录本局积分');
  const logTxt = await p1.eval(`document.querySelector('#log').innerText`);
  ok(logTxt.includes(`${nameA} +10`) && logTxt.includes(`${nameB} +30`), '日志写明每人本局加减分');

  // 关掉乙的页面，甲点「离开」回首页 → 首页显示记住的用户与积分、最近战绩
  p2.close();
  await p1.eval(`document.querySelector('#leave-btn').click()`);
  await p1.wait(`!!document.querySelector('#name-input') && !!document.querySelector('#user-bar')`, '甲离开回到首页');
  await p1.wait(`document.querySelector('#user-bar')?.textContent.includes(${JSON.stringify(nameA)})`, '首页显示记住的用户昵称');
  ok(
    (await p1.eval(`document.querySelector('#user-bar .points-badge')?.textContent.replace(/\\s+/g, '') || ''`)) === '积分10',
    '首页积分组件显示甲 10 分'
  );
  ok((await p1.eval(`document.querySelector('#name-input').value`)) === nameA, '首页昵称框自动填入已记住的昵称');
  await p1.wait(
    `[...document.querySelectorAll('#matches-list .match-row')].some((r) => r.innerText.includes(${JSON.stringify(room)}))`,
    '首页最近战绩出现刚结束的一局'
  );
  const mr = await p1.eval(
    `(() => { const rows = [...document.querySelectorAll('#matches-list .match-row')]; const hit = rows.find((r) => r.innerText.includes(${JSON.stringify(room)})); return hit ? hit.innerText.replace(/\\s+/g, ' ') : ''; })()`
  );
  ok(mr.includes('五子棋') && mr.includes(nameA) && mr.includes(nameB), `最近战绩展示游戏与玩家：${mr}`);
  ok(mr.includes('胜者') && mr.includes(nameB), '最近战绩展示胜者');
  ok(mr.includes('+10') && mr.includes('+30'), '最近战绩展示每人本局积分');
  ok(/\d{2}:\d{2}/.test(mr), '最近战绩带时间');

  // 积分榜：按积分降序、只列有积分的用户；点击榜单上的玩家查看其个人战绩
  await p1.wait(`document.querySelectorAll('#leaderboard-list .lb-row').length > 0`, '首页出现积分榜');
  await checkThemeResult(p1, '#leaderboard-list .lb-rank.r1', 'rgb(245, 210, 123)', 'leaderboard');
  const lbRows = await p1.eval(
    `[...document.querySelectorAll('#leaderboard-list .lb-row')].map((r) => ({ name: r.querySelector('.player-link')?.textContent.trim() || '', pts: Number(r.querySelector('.pb-num')?.textContent || 0) }))`
  );
  ok(
    lbRows.length <= 20 && lbRows.every((r, i) => i === 0 || lbRows[i - 1].pts >= r.pts),
    `积分榜按积分降序（${lbRows.slice(0, 3).map((r) => r.name + ' ' + r.pts).join(' / ')}…）`
  );
  ok(lbRows.length > 0, '积分榜非空');
  ok(lbRows.every((r) => r.pts > 0), '积分榜不列 0 分用户');
  // 若甲（10 分）与乙（30 分）都在榜，验证按积分降序（榜满 20 时低分可能不上榜，不作硬性要求）
  const rankB = lbRows.findIndex((r) => r.name === nameB && r.pts === 30);
  const rankA = lbRows.findIndex((r) => r.name === nameA && r.pts === 10);
  if (rankB >= 0 && rankA >= 0) ok(rankB < rankA, '积分榜中乙（30）排在甲（10）前面');
  // 点击积分榜第一名的玩家 → 弹出个人战绩面板
  const topName = lbRows[0].name;
  await p1.eval(`document.querySelector('#leaderboard-list .player-link')?.click()`);
  await p1.wait(
    `!!document.querySelector('#player-panel') && document.querySelector('#player-panel').innerText.includes(${JSON.stringify(topName)})`,
    '点击积分榜玩家弹出个人战绩面板'
  );
  await p1.eval(`document.querySelector('#player-panel-close').click()`);
  ok((await p1.eval(`!document.querySelector('#player-panel')`)) === true, '关闭个人战绩面板');
  // 再从最近战绩里点乙的昵称 → 面板列出本局（含玩家与胜者）
  await p1.eval(`(() => {
    const rows = [...document.querySelectorAll('#matches-list .match-row')];
    const hit = rows.find((r) => r.innerText.includes(${JSON.stringify(room)}));
    const btn = hit && [...hit.querySelectorAll('.player-link')].find((b) => b.textContent.trim() === ${JSON.stringify(nameB)});
    if (btn) btn.click();
    return !!btn;
  })()`);
  await p1.wait(
    `[...document.querySelectorAll('#player-matches .match-row')].some((r) => r.innerText.includes(${JSON.stringify(room)}))`,
    '个人战绩面板列出该玩家参与的对局'
  );
  const pmTxt = await p1.eval(`document.querySelector('#player-matches').innerText.replace(/\\s+/g, ' ')`);
  ok(pmTxt.includes(nameA) && pmTxt.includes(nameB) && pmTxt.includes('胜者'), `个人战绩行展示玩家与胜者：${pmTxt}`);
  await p1.wait("document.querySelector('#profile-account-points')?.textContent==='30' && document.querySelector('[data-profile-game=gomoku] [data-stat=played]')?.textContent==='1'",'档案显示真实累计积分和对局数');
  ok(await p1.eval("document.querySelector('#player-panel').matches(':modal') && document.querySelector('[data-profile-game=gomoku] [data-stat=rate]').textContent==='100%' && !!document.querySelector('#player-matches [data-personal-outcome=win]')"),'个人档案包含胜率及结果标签');
  ok(await p1.eval("document.querySelectorAll('.profile-game-card').length===5 && document.querySelectorAll('.profile-stamp.unlocked').length===1 && !!document.querySelector('.profile-head .paper-avatar')"),'五组统计、头像与首局成就');
  await p1.send('Emulation.setDeviceMetricsOverride',{width:320,height:900,deviceScaleFactor:1,mobile:true});
  ok(await p1.eval("document.querySelector('#player-panel').getBoundingClientRect().width<=320 && document.querySelector('.profile-scroll').scrollWidth<=document.querySelector('.profile-scroll').clientWidth+1"),'个人档案 320px 无横向溢出');
  if(process.env.UI_PROFILE_SCREENSHOT_DIR) {
    const {writeFile}=await import('node:fs/promises');
    const {join}=await import('node:path');
    let timer;
    try {
      await p1.send('Page.bringToFront');
      const {data}=await Promise.race([p1.send('Page.captureScreenshot',{format:'png'}),new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('screenshot timeout')),5000)})]);
      await writeFile(join(process.env.UI_PROFILE_SCREENSHOT_DIR,'profile-mobile.png'),Buffer.from(data,'base64'));
    } catch(e) { console.warn('Optional profile screenshot skipped: '+e.message); }
    finally {clearTimeout(timer);}
  }
  await p1.eval("document.querySelector('#profile-filter-tank').click()");
  await p1.wait("document.querySelector('#profile-filter-tank').getAttribute('aria-pressed')==='true' && document.querySelector('#player-matches').textContent.includes('暂无此类战绩')",'坦克筛选空态');
  ok(await p1.eval("document.querySelector('[data-profile-game=gomoku] [data-stat=played]').textContent==='1'"),'切换筛选不改变统计');
  await p1.eval("document.querySelector('#profile-filter-gomoku').click()");
  await p1.wait("!!document.querySelector('#player-matches [data-personal-outcome=win]')",'五子棋战绩重新加载');
  await p1.send('Emulation.setDeviceMetricsOverride',{width:1280,height:900,deviceScaleFactor:1,mobile:false});
  await p1.eval(`document.querySelector('#player-panel-close').click()`);
  ok((await p1.eval(`!document.querySelector('#player-panel')`)) === true, '再次关闭个人战绩面板');
  await p1.eval("document.querySelector('#user-nick').click()");
  await p1.wait("document.querySelector('#profile-account-points')?.textContent==='10' && !!document.querySelector('#player-matches [data-personal-outcome=loss]')",'我的档案可从昵称进入');
  ok(await p1.eval("document.querySelector('#player-panel').innerText.includes('我的档案')"),'本人档案标识');
  await p1.send('Page.bringToFront');
  await p1.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
  await p1.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
  await p1.wait("!document.querySelector('#player-panel')",'Escape closes profile');
  ok(await p1.eval("document.activeElement?.id==='user-nick'"),'关闭档案恢复焦点');


  // 切换账号：清掉记住的用户；再输入已存在的昵称 → 回到同一账户（积分 10 还在）
  await p1.eval(`document.querySelector('#switch-user').click()`);
  await p1.wait(
    `document.querySelector('#user-bar')?.classList.contains('guest') && document.querySelector('#name-input').value === ''`,
    '切换账号后回到未登录、昵称框清空'
  );
  await setInput(p1, '#name-input', nameA);
  await p1.eval(`document.querySelector('[data-create="gomoku"]').click()`);
  await p1.wait(`/^[A-Z0-9]{6}$/.test(${txt('#room-code')}) && !!document.querySelector('#gm-canvas')`, '以已存在昵称再次建房');
  await p1.wait(`document.querySelector('#points-chip')?.textContent.includes('10')`, '同名昵称找回同一账户：顶栏积分仍是 10');
  const chipAgain = await p1.eval(`document.querySelector('#players .chip.me')?.innerText || ''`);
  ok(chipAgain.includes(nameA) && chipAgain.includes('10'), `玩家列表沿用账户积分（${chipAgain.replace(/\s+/g, ' ')}）`);
  await p1.eval(`document.querySelector('#leave-btn').click()`);
  await p1.wait(`!!document.querySelector('#name-input')`, '第二次离开回到首页');

  // 刷新首页：凭浏览器缓存自动登录并记住昵称（不用重新输入）
  await p1.send('Page.reload');
  await p1.wait(`!!document.querySelector('#name-input') && document.querySelector('#name-input').value === ${JSON.stringify(nameA)}`, '刷新后自动记住昵称');
  await p1.wait(`document.querySelector('#user-bar')?.textContent.includes('已记住你')`, '刷新后显示已记住用户');
  await p1.wait(`document.querySelector('#user-bar .points-badge')?.textContent.replace(/\\s+/g, '') === '积分10'`, '刷新后自动登录并显示积分 10');
  ok(true, '刷新页面后凭 localStorage 自动登录，无需重新输入昵称');

  ok(p1.errors.length === 0, `用户用例页无 JS 异常${p1.errors.length ? ': ' + p1.errors.join(' | ') : ''}`);
  ok(p2.errors.length === 0, `乙页无 JS 异常${p2.errors.length ? ': ' + p2.errors.join(' | ') : ''}`);
  p1.close();
  p2.close();
}

async function testKickOtherTabUi() {
  console.log('\n== 浏览器 · 同账号第二标签页接管房间（旧页退出） ==');
  const sfx = Date.now().toString(36).slice(-3);
  const name = `接管${sfx}`;
  const p1 = await Page.open(APP + '/');
  await p1.wait(`!!document.querySelector('#name-input')`, '首页加载（接管用例）');
  await resetToGuest(p1, '清缓存后未登录');
  await setInput(p1, '#name-input', name);
  await p1.eval(`document.querySelector('[data-create="gomoku"]').click()`);
  const room = await p1.wait(
    `(() => { const t = ${txt('#room-code')}; return /^[A-Z0-9]{6}$/.test(t) ? t : ''; })()`,
    '旧标签页建房'
  );
  await p1.wait(`!!document.querySelector('#gm-canvas') && ${txt('#gm-status')}.includes('等待另一位玩家')`, '旧标签页进入等待');

  // 第二个标签页：同一浏览器（共享 localStorage 的同一用户）打开房间链接，以同一账号加入 → 接管原座位
  const p2 = await Page.open(`${APP}/r/${room}`);
  await p2.wait(`!!document.querySelector('#join-name')`, '第二标签页加入页');
  ok((await p2.eval(`document.querySelector('#join-name').value`)) === name, '第二标签页自动带出同一昵称');
  await p2.eval(`document.querySelector('#join-go').click()`);
  await p2.wait(`!!document.querySelector('#gm-canvas') && ${txt('#room-code')} === ${JSON.stringify(room)}`, '第二标签页接管并进入房间');
  await p2.wait(`${txt('#gm-status')}.includes('等待另一位玩家') && document.querySelectorAll('#players .chip').length === 1`, '第二标签页是原座位（仍只有 1 名玩家）');

  // 旧标签页：连接被顶替（关闭码 4001）→ 回到首页并提示，不自动重连
  await p1.wait(`!!document.querySelector('#name-input') && !document.querySelector('#gm-canvas')`, '旧标签页退出房间回到首页');
  const toastTxt = await p1.eval(`${txt('#toast')}`);
  ok(toastTxt.includes('另一个标签页'), `旧标签页提示已被另一标签页接管：${toastTxt}`);
  await sleep(900);
  ok(
    (await p1.eval(`!!document.querySelector('#name-input') && !document.querySelector('#gm-canvas') && location.pathname === '/'`)) === true,
    '旧标签页停在首页不自动重连（无循环互踢）'
  );
  await sleep(500);
  ok(
    (await p2.eval(`!!document.querySelector('#gm-canvas') && ${txt('#room-code')} === ${JSON.stringify(room)}`)) === true,
    '新标签页稳定留在房间'
  );
  ok(p1.errors.length === 0, `旧标签页无 JS 异常${p1.errors.length ? ': ' + p1.errors.join(' | ') : ''}`);
  ok(p2.errors.length === 0, `新标签页无 JS 异常${p2.errors.length ? ': ' + p2.errors.join(' | ') : ''}`);
  p1.close();
  p2.close();
}

async function testTankRulesUi() {
  console.log('\n== 浏览器 · 坦克大战规则设置（模式 / 击杀目标 / 地图） ==');
  const sfx = Date.now().toString(36).slice(-3);
  const p1 = await Page.open(APP + '/');
  await p1.wait(`!!document.querySelector('#name-input')`, '首页加载（坦克规则）');
  await resetToGuest(p1, '清缓存后未登录（坦克规则）');
  await setInput(p1, '#name-input', `规则主${sfx}`);
  await p1.eval(`document.querySelector('[data-create="tank"]').click()`);
  const room = await p1.wait(
    `(() => { const t = ${txt('#room-code')}; return /^[A-Z0-9]{6}$/.test(t) ? t : ''; })()`,
    '创建坦克房'
  );
  await p1.wait(`!!document.querySelector('#tk-mode') && document.querySelector('#tk-mode').value === 'elimination'`, '房主大厅看到规则控件（默认淘汰模式）');
  ok((await p1.eval(`document.querySelector('#tk-kills') === null`)) === true, '淘汰模式不显示击杀目标选择器');

  const p2 = await Page.open(`${APP}/r/${room}`);
  await p2.wait(`!!document.querySelector('#join-name')`, '加入页（坦克规则）');
  await setInput(p2, '#join-name', `规则客${sfx}`);
  await p2.eval(`document.querySelector('#join-go').click()`);
  await p2.wait(`!!document.querySelector('#tk-canvas') && document.querySelector('#tk-wrap').dataset.phase === 'lobby'`, '乙进入坦克房大厅');
  ok((await p2.eval(`!!document.querySelector('#tk-mode')`)) === false, '非房主看不到规则控件');
  ok(
    (await p2.eval(`document.querySelector('#tk-panel').innerText.includes('当前规则') && document.querySelector('#tk-panel').innerText.includes('每人 3 条命')`)) === true,
    '非房主只看到当前规则说明'
  );
  await p1.wait(`!!document.querySelector('#tk-overlay [data-tk-start]')`, '房主可开始');

  // 房主切到「先到 N 杀」→ 出现击杀目标选择器；目标 3、地图 2
  await setSelect(p1, '#tk-mode', 'kills');
  await p1.wait(`!!document.querySelector('#tk-kills')`, '切到击杀模式后出现击杀目标选择器');
  await p1.wait(`document.querySelector('#tk-overlay').innerText.includes('先到 5 杀')`, '浮层文案显示先到 5 杀');
  await setSelect(p1, '#tk-kills', '3');
  await p1.wait(`document.querySelector('#tk-panel').innerText.includes('先到 3 杀')`, '击杀目标改为 3 杀');
  await setSelect(p1, '#tk-map', '2');
  await p1.wait(`document.querySelector('#tk-map').value === '2'`, '地图改为地图 2');
  await p2.wait(`document.querySelector('#tk-panel').innerText.includes('先到 3 杀') && document.querySelector('#tk-panel').innerText.includes('地图 2')`, '乙看到新规则');
  await p1.wait(`document.querySelector('#log').innerText.includes('先到 3 杀') && document.querySelector('#log').innerText.includes('地图 2')`, '日志记录规则变更');

  // 开局：双方面板 / HUD / 名单显示击杀模式
  await p1.send('Page.bringToFront');
  await sleep(100);
  await p1.eval(`document.querySelector('#tk-overlay [data-tk-start]').click()`);
  await p1.wait(`document.querySelector('#tk-wrap').dataset.phase === 'playing'`, '甲进入对局');
  await p2.wait(`document.querySelector('#tk-wrap').dataset.phase === 'playing'`, '乙进入对局');
  await p1.wait(`document.querySelector('#tk-score')?.textContent.includes('击毁 0 / 3')`, 'HUD 显示击杀进度 0 / 3');
  await p1.wait(`document.querySelector('#tk-board').innerText.includes('击毁 0 / 3')`, '名单显示击毁进度');
  ok((await p1.eval(`document.querySelector('#tk-board').innerText.includes('∞')`)) === true, '击杀模式命数显示 ∞');
  ok((await p1.eval(`document.querySelector('#tk-panel').innerText.includes('先完成 3 次击毁')`)) === true, '对局面板提示先完成 3 次击毁');
  ok((await p1.eval(`!!document.querySelector('#tk-mode')`)) === false, '对局中房主也看不到规则控件');

  // 乙离开 → 甲胜；结算后房主仍可改规则且保持击杀模式
  await p2.eval(`document.querySelector('#leave-btn').click()`);
  await p1.wait(`document.querySelector('#tk-wrap').dataset.phase === 'finished'`, '对局结束');
  await p1.wait(`document.querySelector('#tk-overlay').hidden === false && ${txt('#tk-overlay')}.includes('你赢了')`, '结算浮层显示你赢了');
  ok((await p1.eval(`${txt('#tk-overlay')}.includes('离场')`)) === true, '击杀模式结算文案');
  await p1.wait(`!!document.querySelector('#tk-mode') && document.querySelector('#tk-mode').value === 'kills'`, '结算后房主仍可改规则且保持击杀模式');
  ok((await p1.eval(`document.querySelector('#tk-kills')?.value`)) === '3', '击杀目标保持 3');
  ok(p1.errors.length === 0, `坦克规则房主页无 JS 异常${p1.errors.length ? ': ' + p1.errors.join(' | ') : ''}`);
  ok(p2.errors.length === 0, `坦克规则客页无 JS 异常${p2.errors.length ? ': ' + p2.errors.join(' | ') : ''}`);
  p1.close();
  p2.close();
}

async function testDrawGuessSaveUi() {
  console.log('\n== 浏览器 · 你画我猜：词库档位 / 纯聊天 / 保存画作 ==');
  const sfx = Date.now().toString(36).slice(-3);
  const host = await Page.open(APP + '/');
  await host.wait(`!!document.querySelector('#name-input')`, '首页加载（保存画作）');
  await resetToGuest(host, '清缓存后未登录（保存画作）');
  await setInput(host, '#name-input', `画档主${sfx}`);
  await host.eval(`document.querySelector('[data-create="draw_guess"]').click()`);
  const room = await host.wait(
    `(() => { const t = ${txt('#room-code')}; return /^[A-Z0-9]{6}$/.test(t) ? t : ''; })()`,
    '创建你画我猜房'
  );
  await host.wait(`!!document.querySelector('.dg') && !!document.querySelector('#dg-level')`, '房主大厅有词库难度选择器');

  const p2 = await Page.open(`${APP}/r/${room}`);
  await p2.wait(`!!document.querySelector('#join-name')`, '加入页（猜者一）');
  await setInput(p2, '#join-name', `画档甲${sfx}`);
  await p2.eval(`document.querySelector('#join-go').click()`);
  await p2.wait(`!!document.querySelector('.dg')`, '猜者一进入');

  const p3 = await Page.open(`${APP}/r/${room}`);
  await p3.wait(`!!document.querySelector('#join-name')`, '加入页（猜者二）');
  await setInput(p3, '#join-name', `画档乙${sfx}`);
  await p3.eval(`document.querySelector('#join-go').click()`);
  await p3.wait(`!!document.querySelector('.dg')`, '猜者二进入');
  await host.wait(`!!document.querySelector('#dg-word button[data-start]')`, '房主看到开始按钮');

  // 词库档位：猜者无选择器只见文案；房主改简单档（两字词）；轮数设为 1 轮
  ok((await p2.eval(`!!document.querySelector('#dg-level')`)) === false, '非房主看不到词库选择器');
  ok((await p2.eval(`document.querySelector('#dg-word').innerText.includes('标准（全部词库）')`)) === true, '默认词库文案为标准');
  await setSelect(host, '#dg-level', 'simple');
  await host.wait(`document.querySelector('#log').innerText.includes('简单（两字词）')`, '日志记录词库档位变更');
  await p2.wait(`document.querySelector('#dg-word').innerText.includes('词库难度：简单（两字词）')`, '猜者看到新词库档位');
  await setSelect(host, '#dg-rounds', '1');
  await host.wait(`document.querySelector('#log').innerText.includes('共 1 轮')`, '设为 1 轮');

  await host.eval(`document.querySelector('#dg-word button[data-start]').click()`);
  await host.wait(`document.querySelectorAll('.cand-btn').length === 3`, '画手看到 3 个候选词');
  const cands = await host.eval(`[...document.querySelectorAll('.cand-btn')].map((b) => b.textContent.trim())`);
  ok(cands.every((w) => w.length === 2), `简单档候选全为两字词（${cands.join(' / ')}）`);
  await host.eval(`document.querySelector('.cand-btn').click()`);
  await host.wait(`document.querySelector('#dg-word .w') && !document.querySelector('.cand-btn')`, '选词后显示题目');
  const word = (await host.eval(`${txt('#dg-word .w')}`)).trim();
  ok(word.length === 2, `简单档答案为两字词（${word}）`);
  await host.wait(`getComputedStyle(document.querySelector('#dg-tools')).display !== 'none'`, '画手看到画图工具');

  // 画手作画时也能用 "/" 发纯聊天：进日志、不进猜词记录
  ok((await host.eval(`document.querySelector('#chat-input').disabled`)) === false, '画手作画时输入框可用（可发 / 聊天）');
  ok(await submitGuess(host, '/大家加油'), '画手发送 / 聊天');
  await p2.wait(`document.querySelector('#log').innerText.includes('大家加油')`, '聊天进入事件日志');
  ok((await p2.eval(`document.querySelector('#dg-feed').innerText`)).includes('还没有人猜'), '聊天不进入猜词记录');
  ok((await p2.eval(`document.querySelector('#chat-input').placeholder.includes('/')`)) === true, '猜者输入框提示 / 开头为聊天');

  // 画出一笔
  await host.eval(`(() => {
    const cv = document.querySelector('#dg-canvas');
    const rect = cv.getBoundingClientRect();
    const mk = (type, fx, fy) => new PointerEvent(type, {
      clientX: rect.left + fx * rect.width, clientY: rect.top + fy * rect.height,
      bubbles: true, pointerId: 7, pointerType: 'mouse', isPrimary: true, button: 0,
    });
    cv.dispatchEvent(mk('pointerdown', 0.2, 0.3));
    for (let i = 1; i <= 16; i++) cv.dispatchEvent(mk('pointermove', 0.2 + i * 0.03, 0.3 + Math.sin(i / 2.5) * 0.12));
    cv.dispatchEvent(mk('pointerup', 0.68, 0.3));
    return true;
  })()`);
  await sleep(350);

  // 画手跳过本轮 → 公布阶段（1 轮，5 秒后结算）
  await host.eval(`window.confirm = () => true; document.querySelector('#dg-tools [data-act="skip"]').click(); 1`);
  await p2.wait(`!!document.querySelector('#dg-save')`, '公布阶段出现「保存画作」按钮');
  await host.wait(`!!document.querySelector('#dg-save')`, '画手也有「保存画作」按钮');
  await p2.wait(`document.querySelector('#dg-word .w')?.textContent.trim() === ${JSON.stringify(word)}`, '公布答案');

  // 猜者页点击保存：阻止真实下载，检查导出的 PNG（文件名 / 尺寸 / 画作像素）
  const saved = await p2.eval(`(async () => {
    window.__origAClick = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () {};
    document.querySelector('#dg-save').click();
    HTMLAnchorElement.prototype.click = window.__origAClick;
    const s = window.__dgLastSave;
    if (!s) return null;
    const img = await new Promise((resolve, reject) => { const im = new Image(); im.onload = () => resolve(im); im.onerror = reject; im.src = s.dataUrl; });
    const c = document.createElement('canvas'); c.width = img.width; c.height = img.height;
    const g = c.getContext('2d'); g.drawImage(img, 0, 0);
    const d = g.getImageData(0, 0, c.width, c.height).data;
    let nonWhite = 0;
    for (let i = 0; i < d.length; i += 4) { if (d[i] < 230 || d[i + 1] < 230 || d[i + 2] < 230) nonWhite++; }
    return { filename: s.filename, width: s.width, height: s.height, prefix: s.dataUrl.slice(0, 22), nonWhite, word: s.word };
  })()`);
  ok(!!saved && saved.prefix === 'data:image/png;base64,', '导出的是 PNG dataURL');
  ok(saved.filename.startsWith('你画我猜-') && saved.filename.includes(word) && saved.filename.endsWith('.png'), `导出文件名含答案：${saved.filename}`);
  ok(saved.width === 960 && saved.height > 520, `导出尺寸 960 宽并含底部脚注（${saved.width}×${saved.height}）`);
  ok(saved.nonWhite > 200, `导出图片包含画作与脚注像素（非白像素 ${saved.nonWhite}）`);
  ok(saved.word === word, '导出记录带本轮答案');

  // 1 轮 → 公布 5 秒后结算；结算页仍能保存（此时答案来自留存的上一轮画作）
  await p2.wait(`!!document.querySelector('#dg-word .rank-row')`, '进入结算页', 9000);
  await checkThemeResult(p2, '#dg-word .rank-row', 'rgb(244, 232, 198)', 'draw-guess');
  ok((await p2.eval(`!!document.querySelector('#dg-save')`)) === true, '结算页仍有「保存画作」按钮');
  const saved2 = await p2.eval(`(() => {
    window.__origAClick = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () {};
    document.querySelector('#dg-save').click();
    HTMLAnchorElement.prototype.click = window.__origAClick;
    const s = window.__dgLastSave;
    return { filename: s.filename, word: s.word, hasImage: s.dataUrl.length > 5000 };
  })()`);
  ok(saved2.filename.includes(word) && saved2.word === word, `结算页保存的画作用留存的答案命名（${saved2.filename}）`);
  ok(saved2.hasImage, '结算页导出的 PNG 仍有内容');

  ok(host.errors.length === 0, `画手页无 JS 异常${host.errors.length ? ': ' + host.errors.join(' | ') : ''}`);
  ok(p2.errors.length === 0, `猜者一页无 JS 异常${p2.errors.length ? ': ' + p2.errors.join(' | ') : ''}`);
  ok(p3.errors.length === 0, `猜者二页无 JS 异常${p3.errors.length ? ': ' + p3.errors.join(' | ') : ''}`);
  host.close();
  p2.close();
  p3.close();
}


async function testLobbyResponsive() {
  console.log('\n== Lobby responsive layout ==');
  const page = await Page.open(APP);
  try {
    await page.wait("!!document.querySelector('.lobby .game-pick .pick-btn')", 'lobby loaded');
    for (const width of [1280, 820, 390, 320]) {
      await page.send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: width < 500 });
      await sleep(120);
      const result = await page.eval(`(() => {
        const play = document.querySelector('.lobby-play').getBoundingClientRect();
        const activity = document.querySelector('.lobby-activity').getBoundingClientRect();
        const games = [...document.querySelectorAll('.game-pick [data-create]')];
        const viewport = document.documentElement.clientWidth;
        return {
          viewport,
          noOverflow: document.documentElement.scrollWidth <= viewport + 1,
          columns: Math.abs(play.top - activity.top) < 2,
          stacked: activity.top > play.bottom,
          games: games.length === 5 && games.every(el => {
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.left >= -1 && r.right <= viewport + 1;
          }),
          join: !!document.querySelector('#join-btn'),
          undercoverCard: !!document.querySelector('[data-create="undercover"]'),
          community: !!document.querySelector('#rooms-list') && !!document.querySelector('#leaderboard-list') && !!document.querySelector('#matches-list')
        };
      })()`);
      ok(result.noOverflow && result.games, `lobby fits viewport ${width}px`);
      ok(result.undercoverCard, `lobby shows undercover card at ${width}px`);
      ok(width > 820 ? result.columns : result.stacked, `lobby adapts to ${width}px`);
      ok(result.join && result.community, `lobby controls preserved at ${width}px`);
      if (process.env.UI_SCREENSHOT_DIR && (width === 1280 || width === 390)) {
        const { writeFile } = await import('node:fs/promises');
        const { join } = await import('node:path');
        const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
        await writeFile(join(process.env.UI_SCREENSHOT_DIR, `lobby-${width}.png`), Buffer.from(data, 'base64'));
      }
    }
    ok(page.errors.length === 0, 'lobby has no JS errors');
  } finally {
    page.close();
  }
}

async function testUndercoverUi() {
  console.log('\n== 浏览器 · 谁是卧底（发词 / 描述 / 投票 / 结算 / 再来一局） ==');
  const sfx = Date.now().toString(36).slice(-3);
  const host = await Page.open(APP + '/');
  await host.wait(`!!document.querySelector('#name-input')`, '首页加载（谁是卧底）');
  await resetToGuest(host, '清缓存后未登录（谁是卧底）');
  const hostName = `卧底主${sfx}`;
  await setInput(host, '#name-input', hostName);
  ok((await host.eval(`!!document.querySelector('[data-create="undercover"]')`)) === true, '首页有「谁是卧底」入口卡片');
  await host.eval(`document.querySelector('[data-create="undercover"]').click()`);
  const room = await host.wait(
    `(() => { const t = ${txt('#room-code')}; return /^[A-Z0-9]{6}$/.test(t) ? t : ''; })()`,
    '创建谁是卧底房'
  );
  await host.wait(`!!document.querySelector('.uc') && !!document.querySelector('#uc-play')`, '大厅加载');
  ok((await host.eval(`${txt('#game-title')}`)) === '谁是卧底', '房间标题显示谁是卧底');
  ok((await host.eval(`document.querySelector('#uc-play').innerText.includes('至少 4 人')`)) === true, '不足 4 人时提示至少 4 人');
  ok((await host.eval(`!!document.querySelector('[data-uc-start]')`)) === false, '不足 4 人没有开始按钮');
  ok((await host.eval(`document.querySelector('#uc-word').hidden === true`)) === true, '大厅不重复显示词卡');
  ok((await host.eval(`document.querySelector('#uc-play').innerText.includes('平民') && document.querySelector('#uc-play').innerText.includes('卧底') && document.querySelector('#uc-play').innerText.includes('看词')`)) === true, '大厅用一块规则说明玩法（含看词阶段）');
  ok((await host.eval(`document.querySelector('#uc-play').innerText.includes('4–8 人') && document.querySelector('#uc-play').innerText.includes('投票方式')`)) === true, '大厅规则包含人数与投票方式');
  ok((await host.eval(`!!document.querySelector('#uc-vote-mode') && document.querySelector('#uc-vote-mode').value === 'public'`)) === true, '房主大厅看到投票方式选择器（默认公开实时票型）');

  const names = { p2: `卧底甲${sfx}`, p3: `卧底乙${sfx}`, p4: `卧底丙${sfx}` };
  const p2 = await Page.open(`${APP}/r/${room}`);
  await p2.wait(`!!document.querySelector('#join-name')`, '加入页（卧底甲）');
  await setInput(p2, '#join-name', names.p2);
  await p2.eval(`document.querySelector('#join-go').click()`);
  await p2.wait(`!!document.querySelector('.uc')`, '卧底甲进入大厅');

  const p3 = await Page.open(`${APP}/r/${room}`);
  await p3.wait(`!!document.querySelector('#join-name')`, '加入页（卧底乙）');
  await setInput(p3, '#join-name', names.p3);
  await p3.eval(`document.querySelector('#join-go').click()`);
  await p3.wait(`!!document.querySelector('.uc')`, '卧底乙进入大厅');

  await host.wait(`document.querySelectorAll('#players .chip').length === 3`, '三人时右侧玩家席显示 3 人');
  ok((await host.eval(`!!document.querySelector('[data-uc-start]')`)) === false, '3 人时仍不能开始');

  const p4 = await Page.open(`${APP}/r/${room}`);
  await p4.wait(`!!document.querySelector('#join-name')`, '加入页（卧底丙）');
  await setInput(p4, '#join-name', names.p4);
  await p4.eval(`document.querySelector('#join-go').click()`);
  await p4.wait(`!!document.querySelector('.uc')`, '卧底丙进入大厅');
  await host.wait(`!!document.querySelector('[data-uc-start]')`, '四人到齐房主可开始');
  ok((await p4.eval(`!!document.querySelector('[data-uc-start]')`)) === false, '非房主没有开始按钮');
  ok((await host.eval(`document.querySelector('#uc-play').innerText.includes('4 名卧底') || document.querySelector('#uc-play').innerText.includes('1 名卧底')`)) === true, '大厅显示按人数预估的卧底数');
  ok((await p2.eval(`!document.querySelector('#uc-vote-mode') && document.querySelector('#uc-play').innerText.includes('公开实时票型')`)) === true, '非房主只看到投票方式文案');

  // 房主切换投票方式：盲投 → 日志与所有端同步 → 再切回公开
  await setSelect(host, '#uc-vote-mode', 'blind');
  await host.wait(`document.querySelector('#uc-vote-mode').value === 'blind' && document.querySelector('#log').innerText.includes('盲投')`, '房主切到盲投');
  await p2.wait(`document.querySelector('#uc-play').innerText.includes('盲投（全部投完再亮票）')`, '非房主看到盲投文案');
  ok((await host.eval(`!!document.querySelector('#uc-vote-mode')`)) === true, '房主可改投票方式');
  ok((await p2.eval(`!document.querySelector('#uc-vote-mode')`)) === true, '非房主仍不能改投票方式');
  await setSelect(host, '#uc-vote-mode', 'public');
  await host.wait(`document.querySelector('#uc-vote-mode').value === 'public' && document.querySelector('#log').innerText.includes('公开实时票型')`, '房主切回公开票型');
  await p2.wait(`document.querySelector('#uc-play').innerText.includes('公开实时票型')`, '非房主同步回公开票型');

  await setSelect(host, '#uc-runoff-mode', 'on');
  await host.wait("document.querySelector('#uc-runoff-mode').value === 'on' && document.querySelector('#log').innerText.includes('平票加赛')", 'host enables runoff');
  await p2.wait("document.querySelector('#uc-play').innerText.includes('一次加赛')", 'guest sees runoff rule');
  ok(true, 'runoff option synced to everyone');

  // 房主开局：先进入看词阶段（6 秒，不可发言），再开始第 1 轮描述；每人只拿到自己的词
  await host.eval(`document.querySelector('[data-uc-start]').click()`);
  const players = [
    { tag: 'host', page: host, name: hostName },
    { tag: 'p2', page: p2, name: names.p2 },
    { tag: 'p3', page: p3, name: names.p3 },
    { tag: 'p4', page: p4, name: names.p4 },
  ];
  await host.wait(`document.querySelector('#uc-phase').innerText.includes('看词阶段') && !!document.querySelector('#uc-your-word')`, '开局进入看词阶段');
  ok((await host.eval(`[...document.querySelectorAll('#players .chip')].some((el) => el.innerText.includes(${JSON.stringify(hostName)}) && el.innerText.includes('看词'))`)) === true, '看词阶段玩家席显示「看词」状态');
  ok((await host.eval(`document.querySelector('#chat-input').disabled && document.querySelector('#chat-input').placeholder.includes('看词阶段')`)) === true, '看词阶段输入框禁用并提示看词');
  ok((await host.eval(`document.querySelector('#uc-word').innerText.includes('先记住你的词')`)) === true, '看词阶段词卡提示先记住词');
  const wordOf = {};
  await Promise.all(players.map(async pl => {
    await pl.page.wait(`!!document.querySelector('#uc-your-word')`, `${pl.name} 拿到词`);
    const snapshot=await pl.page.eval(`({word:${txt('#uc-your-word')},hiddenRole:document.querySelector('#uc-word .uc-role')===null})`);
    wordOf[pl.tag] = snapshot.word;
    ok(wordOf[pl.tag].length >= 2, `${pl.name} 的词可见（${wordOf[pl.tag]}）`);
    ok(snapshot.hiddenRole, `${pl.name} 看不到身份标签`);
  }));
  const wc = {};
  for (const w of Object.values(wordOf)) wc[w] = (wc[w] || 0) + 1;
  const dw = Object.keys(wc);
  ok(dw.length === 2 && dw.some((w) => wc[w] === 3) && dw.some((w) => wc[w] === 1), `4 人局两个词：3 平民 + 1 卧底（${dw.join(' / ')}）`);
  const ucWord = dw.find((w) => wc[w] === 1);
  const ucPlayer = players.find((pl) => wordOf[pl.tag] === ucWord);
  const civPlayers = players.filter((pl) => pl.tag !== ucPlayer.tag);

  await host.wait(`document.querySelector('#uc-banner').innerText.includes('第 1 轮') && document.querySelector('#uc-phase').innerText.includes('轮到你描述')`, '看词结束房主第 1 轮先描述', 15000);
  ok((await host.eval(`document.querySelector('#chat-input').disabled`)) === false, '轮到自己时输入框可用');
  ok((await host.eval(`document.querySelector('#chat-input').placeholder.includes('轮到你描述')`)) === true, '输入框提示轮到你描述');
  await p2.wait(`document.querySelector('#chat-input').disabled && document.querySelector('#chat-input').placeholder.includes('等待')`, '等待时输入框禁用', 15000);
  ok((await p2.eval(`document.querySelector('#uc-play').innerText.includes(${JSON.stringify(hostName)})`)) === true, '等待者看到当前发言者昵称');
  ok((await host.eval(`[...document.querySelectorAll('#players .chip')].some((el) => el.innerText.includes(${JSON.stringify(hostName)}) && el.innerText.includes('发言中'))`)) === true, '玩家席标记发言中');

  // 房主描述 → 轮到下一个（卧底甲）；描述进入日志与本轮描述回顾
  ok(await submitGuess(host, '是一种常见的东西'), '房主发送描述');
  await p2.wait(`!document.querySelector('#chat-input').disabled && document.querySelector('#chat-input').placeholder.includes('轮到你描述')`, '轮到卧底甲描述');
  await host.wait(`document.querySelector('#chat-input').disabled`, '房主描述后输入框禁用');
  await p3.wait(`document.querySelector('#log').innerText.includes(${JSON.stringify(hostName + ' 描述：是一种常见的东西')})`, '描述进入事件日志（带昵称）');
  ok((await p3.eval(`document.querySelector('#log').innerText.includes('第 1 轮描述开始')`)) === true, '日志记录第 1 轮描述开始');
  ok((await p3.eval(`!document.querySelector('#log').innerText.includes('轮到 ${names.p2} 描述')`)) === true, '日志不再逐条写「轮到谁」');
  ok((await host.eval(`!!document.querySelector('#log .log-line.say') && !!document.querySelector('#log .log-line.sys')`)) === true, '日志区分玩家发言卡片与系统小字');
  ok((await p2.eval(`document.querySelectorAll('#uc-play .uc-desc-item').length === 1 && document.querySelector('#uc-play').innerText.includes('是一种常见的东西')`)) === true, '描述阶段展示本轮已描述回顾');
  ok((await host.eval(`[...document.querySelectorAll('#players .chip')].some((el) => el.innerText.includes(${JSON.stringify(hostName)}) && el.innerText.includes('已描述'))`)) === true, '玩家席标记已描述');
  ok((await host.eval(`[...document.querySelectorAll('#players .chip')].some((el) => el.innerText.includes(${JSON.stringify(names.p2)}) && el.innerText.includes('发言中'))`)) === true, '玩家席同步标记下一位发言中');

  // 其余三人依次描述 → 进入投票
  ok(await submitGuess(p2, '我也有一个'), '卧底甲描述');
  await p3.wait(`!document.querySelector('#chat-input').disabled && document.querySelector('#chat-input').placeholder.includes('轮到你描述')`, '轮到卧底乙描述');
  ok(await submitGuess(p3, '大家都有'), '卧底乙描述');
  await p4.wait(`!document.querySelector('#chat-input').disabled && document.querySelector('#chat-input').placeholder.includes('轮到你描述')`, '轮到卧底丙描述');
  ok(await submitGuess(p4, '我也一样'), '卧底丙描述');

  await host.wait(`document.querySelector('#uc-phase').innerText.includes('投票阶段') && document.querySelectorAll('.uc-vote').length === 4`, '进入投票阶段');
  await p2.wait(`document.querySelectorAll('.uc-vote').length === 4`, '卧底甲看到 4 个投票按钮');
  ok((await host.eval(`document.querySelectorAll('#uc-play .uc-desc-item').length === 4 && document.querySelector('#uc-play').innerText.includes('本轮描述')`)) === true, '投票页展示本轮 4 条描述回顾');
  ok((await host.eval(`document.querySelector('#uc-play').innerText.includes('我也一样')`)) === true, '描述回顾包含最后一位的发言');
  ok((await host.eval(`document.querySelector('#chat-input').placeholder.includes('投票按钮')`)) === true, '投票阶段输入框提示点投票按钮（不再写左侧）');
  ok((await host.eval(`document.querySelector('#uc-timer-text').textContent.trim().endsWith('s')`)) === true, '投票倒计时显示');
  ok((await host.eval(`[...document.querySelectorAll('.uc-vote')].filter((b) => b.querySelector('.uc-vote-name').textContent.includes('（你）'))[0].disabled`)) === true, '自己的投票按钮禁用');
  ok((await host.eval(`[...document.querySelectorAll('.uc-vote')].filter((b) => !b.disabled).length`)) === 3, '其余 3 人可投');
  ok((await host.eval(`[...document.querySelectorAll('.uc-vote')].filter((b) => b.disabled).length`)) === 1, '仅自己的按钮禁用');
  ok((await host.eval(`document.querySelector('#chat-input').disabled`)) === false, '投票阶段可讨论（输入框可用）');

  // 第 1 轮：全员投一名平民 → 平民出局，公开身份，进入第 2 轮
  const civ0 = civPlayers[0], civ1 = civPlayers[1];
  const rest = players.filter(x => x.tag !== civ0.tag && x.tag !== civ1.tag);
  for (const pl of players) {
    const targetName = pl.tag === civ0.tag || pl.tag === rest[0].tag ? civ1.name : civ0.name;
    ok(await ucVote(pl.page, targetName), 'first tied vote: ' + pl.name);
  }
  for (const pl of players) await pl.page.wait("document.querySelector('#uc-phase').innerText.includes('平票加赛') && document.querySelectorAll('.uc-vote').length === 2", 'runoff candidates');
  ok(await host.eval("document.querySelector('#uc-replay-panel').hidden && !document.querySelector('.uc-reveal-pair') && document.querySelectorAll('#uc-play .uc-desc-item').length === 4"), 'runoff retains descriptions without revealing both words');
  for (const pl of players) {
    const targetName = pl.tag === civ0.tag ? civ1.name : civ0.name;
    ok(await ucVote(pl.page, targetName), `${pl.name} 投票给 ${targetName}`);
  }
  await host.wait(`document.querySelector('#uc-banner').innerText.includes('第 2 轮') && !!document.querySelector('.uc-turn')`, '淘汰平民后进入第 2 轮');
  await host.wait(`document.querySelector('#uc-last-panel').hidden === false && document.querySelector('#uc-last').innerText.includes(${JSON.stringify(civ0.name)})`, '最近投票面板显示淘汰者');
  ok((await host.eval(`document.querySelector('#uc-last').innerText.includes('被淘汰') && document.querySelector('#uc-last').innerText.includes('平民')`)) === true, '最近投票面板公开身份（平民）');
  ok((await host.eval(`document.querySelector('#uc-last').innerText.includes('→')`)) === true, '最近投票面板列出每人投给谁');
  ok((await host.eval(`[...document.querySelectorAll('#players .chip')].some((el) => el.innerText.includes(${JSON.stringify(civ0.name)}) && el.innerText.includes('出局'))`)) === true, '玩家席标记出局玩家');
  ok((await civ0.page.eval(`document.querySelector('#uc-word').innerText.includes('你已被淘汰')`)) === true, '出局者看到已被淘汰');
  ok((await civ0.page.eval(`document.querySelector('#uc-word .uc-role')?.textContent.trim()`)) === '平民', '出局者看到自己平民身份');
  ok((await civ0.page.eval(`document.querySelector('#chat-input').disabled`)) === true, '出局者不能发言（输入框禁用）');

  // 第 2 轮：存活 3 人依次描述（按参战顺序）→ 投票淘汰卧底 → 平民阵营胜
  const alive = players.filter((pl) => pl.tag !== civ0.tag);
  for (let i = 0; i < alive.length; i++) {
    const pl = alive[i];
    await pl.page.wait(`!document.querySelector('#chat-input').disabled && document.querySelector('#chat-input').placeholder.includes('轮到你描述')`, `第 2 轮轮到 ${pl.name}`);
    ok(await submitGuess(pl.page, `第二轮描述${i}`), `${pl.name} 第 2 轮描述`);
  }
  await host.wait(`document.querySelector('#uc-banner').innerText.includes('第 2 轮') && document.querySelector('#uc-phase').innerText.includes('投票阶段') && document.querySelectorAll('.uc-vote').length === 3`, '第 2 轮进入投票');
  for (const pl of alive) {
    const targetName = pl.tag === ucPlayer.tag ? alive.find((x) => x.tag !== ucPlayer.tag).name : ucPlayer.name;
    ok(await ucVote(pl.page, targetName), `${pl.name} 第 2 轮投票给 ${targetName}`);
  }
  await host.wait(`!!document.querySelector('.uc-winner') && document.querySelector('.uc-winner').innerText.includes('平民阵营获胜')`, '结算显示平民阵营获胜');
  await checkThemeResult(host, '.uc-winner', 'rgb(220, 232, 205)', 'undercover');
  await p2.wait(`document.querySelector('.uc-winner')?.innerText.includes('平民阵营获胜')`, '非房主页也看到结算');
  ok((await host.eval(`document.querySelector('#uc-play').innerText.includes('身份揭晓')`)) === true, '结算页有身份揭晓');
  ok((await host.eval(`document.querySelectorAll('.uc-role-row').length`)) === 4, '身份揭晓列出全部 4 人');
  ok((await host.eval(`document.querySelector('.uc-role-row.undercover .uc-role-name')?.textContent.trim()`)) === ucPlayer.name, '身份揭晓标出卧底是谁');
  ok((await host.eval(`document.querySelectorAll('.uc-role-row.civilian').length`)) === 3, '其余 3 人为平民');
  ok((await host.eval(`document.querySelector('.uc-role-row.undercover').innerText.includes('出局')`)) === true, '卧底标为出局');
  ok((await host.eval(`document.querySelector('#uc-last').innerText.includes('卧底') && document.querySelector('#uc-last').innerText.includes(${JSON.stringify(ucPlayer.name)})`)) === true, '最近投票面板公开卧底身份');
  ok((await host.eval(`[...document.querySelectorAll('#players .chip')].some((el) => el.innerText.includes(${JSON.stringify(ucPlayer.name)}) && el.innerText.includes('卧底'))`)) === true, '结算后玩家席标出卧底身份');
  ok((await host.eval(`!!document.querySelector('[data-uc-start]') && document.querySelector('[data-uc-start]').innerText.includes('再来一局')`)) === true, '房主有再来一局按钮');
  ok((await p2.eval(`!document.querySelector('[data-uc-start]')`)) === true, '非房主没有再来一局按钮');

  const pairText = await host.eval("document.querySelector('.uc-reveal-pair')?.innerText || ''");
  ok(pairText.includes(dw.find(w=>wc[w]===3)) && pairText.includes(ucWord), 'both words revealed at settlement');
  ok(await host.eval("!document.querySelector('#uc-replay-panel').hidden && document.querySelectorAll('.uc-replay-round').length === 2 && document.querySelectorAll('.uc-replay-attempt').length === 3"), 'replay shows both rounds and three vote attempts');
  await host.eval("document.querySelector('.uc-replay-round').open = true");
  ok(await host.eval("document.querySelector('#uc-replay').innerText.includes('是一种常见的东西') && document.querySelector('#uc-replay').innerText.includes('加赛票型')"), 'replay shows first descriptions and runoff');
  ok(await host.eval("!!document.querySelector('#uc-runoff-mode')"), 'host may configure runoff for next game on settlement');
  await host.send('Emulation.setDeviceMetricsOverride',{width:320,height:900,deviceScaleFactor:1,mobile:true});
  ok(await host.eval("document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1 && document.querySelector('.uc-reveal-pair').getBoundingClientRect().right <= document.documentElement.clientWidth"), 'replay and word reveal fit 320px');
  await host.send('Emulation.setDeviceMetricsOverride',{width:1280,height:900,deviceScaleFactor:1,mobile:false});
  await setSelect(host, '#uc-runoff-mode', 'off');
  await host.wait("document.querySelector('#uc-runoff-mode').value === 'off' && document.querySelector('#log').innerText.includes('关闭平票加赛')", 'host disables runoff at settlement');

  // 积分组件按身份结算：平民 +30、卧底 +10
  for (const pl of players) {
    const expect = pl.tag === ucPlayer.tag ? 10 : 30;
    await pl.page.wait(`document.querySelector('#points-chip .pb-num')?.textContent.trim() === '${expect}'`, `${pl.name} 积分显示 ${expect}`);
    ok(true, `${pl.name} 顶栏积分组件显示 ${expect}`);
  }
  ok((await host.eval(`document.querySelector('#log').innerText.includes('本局积分')`)) === true, '日志显示本局积分结算');

  // 再来一局：先看词再描述，清空上局投票/身份，重新发词
  await host.eval(`document.querySelector('[data-uc-start]').click()`);
  await host.wait(`document.querySelector('#uc-phase').innerText.includes('看词阶段') && !!document.querySelector('#uc-your-word') && document.querySelector('#uc-last-panel').hidden === true`, '再来一局进入看词阶段', 10000);
  await p2.wait(`!!document.querySelector('#uc-your-word') && document.querySelector('#uc-last-panel').hidden === true`, '新一局其他人也重新拿词', 10000);
  await host.wait(`document.querySelector('#uc-phase').innerText.includes('轮到你描述')`, '新一局看词结束房主先描述', 12000);
  ok((await host.eval(`document.querySelector('#chat-input').placeholder.includes('轮到你描述')`)) === true, '新一局房主先描述');
  ok((await host.eval(`document.querySelectorAll('.uc-role-row').length`)) === 0, '新一局不显示上局身份揭晓');
  ok(await host.eval("document.querySelector('#uc-replay-panel').hidden && !document.querySelector('.uc-reveal-pair')"), 'new match clears old replay and revealed words');
  ok((await host.eval(`[...document.querySelectorAll('#players .chip')].some((el) => el.innerText.includes(${JSON.stringify(hostName)}) && el.innerText.includes('发言中'))`)) === true, '新一局玩家席重新标记发言中');

  for (const pl of players) {
    ok(pl.page.errors.length === 0, `${pl.name} 页面无 JS 异常${pl.page.errors.length ? ': ' + pl.page.errors.join(' | ') : ''}`);
  }
  for (const pl of players) pl.page.close();
}


async function testTabletopRooms() {
  console.log('\n== Tabletop room theme / responsive layout ==');
  const games = [
    ['gomoku', '#gm-canvas'],
    ['draw_guess', '#dg-canvas'],
    ['tank', '.tk-wrap'],
    ['undercover', '#uc-root'],
    ['fighter', '.fg-wrap'],
  ];
  const sfx = Date.now().toString(36).slice(-5);
  for (const [kind, gameSelector] of games) {
    const page = await Page.open(APP + '/');
    try {
      await page.wait("!!document.querySelector('#name-input')", 'lobby ready');
      // Creating with a unique nickname switches identity; no storage reset is needed.
      await setInput(page, '#name-input', `Theme-${kind.slice(0,3)}-${sfx}`);
      await page.eval(`document.querySelector('[data-create="${kind}"]').click()`);
      await page.wait(`!!document.querySelector(${JSON.stringify(gameSelector)}) && document.querySelector('.room')?.dataset.gameKind === ${JSON.stringify(kind)}`, `${kind} room ready`);
      const code = await page.eval(txt('#room-code'));
      for (const width of [1280, 820, 390, 320]) {
        await page.send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: width < 500 });
        await sleep(100);
        const info = await page.eval(`(() => {
          const room = document.querySelector('.room');
          const stage = document.querySelector('#stage').getBoundingClientRect();
          const side = document.querySelector('.side').getBoundingClientRect();
          const viewport = document.documentElement.clientWidth;
          const shell = getComputedStyle(document.querySelector('#stage'));
          const chat = getComputedStyle(document.querySelector('#log'));
          const title = document.querySelector('.topbar .title').getBoundingClientRect();
          const code = document.querySelector('.topbar .roomcode').getBoundingClientRect();
          const leave = document.querySelector('#leave-btn').getBoundingClientRect();
          return {
            viewport, scrollWidth: document.documentElement.scrollWidth,
            paper: shell.backgroundColor === 'rgb(251, 247, 235)',
            chatPaper: chat.backgroundColor === 'rgb(247, 243, 232)',
            tint: getComputedStyle(room).getPropertyValue('--game-tint').trim() !== '',
            mobileTopbar: Math.abs(title.top + title.height/2 - leave.top - leave.height/2) < 8 && code.top >= title.bottom - 1,
            twoColumns: Math.abs(stage.top-side.top) < 2,
            stacked: side.top >= stage.bottom - 1,
            fits: document.documentElement.scrollWidth <= viewport+1 && stage.left >= -1 && stage.right <= viewport+1 && side.right <= viewport+1,
            controls: !!document.querySelector('#room-player-count') && !!document.querySelector('#chat-form') && !!document.querySelector('#points-chip') && !!document.querySelector('#leave-btn')
          };
        })()`);
        ok(info.fits, `${kind} room has no horizontal overflow (${width}px: ${info.scrollWidth}/${info.viewport})`);
        ok(width > 900 ? info.twoColumns : info.stacked, `${kind} room is responsive at ${width}px`);
        ok(info.paper && info.chatPaper && info.tint && info.controls, `${kind} tabletop theme and controls at ${width}px`);
      if (width <= 520) ok(info.mobileTopbar, `${kind} compact mobile header at ${width}px`);
        if (process.env.UI_SCREENSHOT_DIR && (width === 1280 || width === 390)) {
          const { writeFile } = await import('node:fs/promises');
          const { join } = await import('node:path');
          const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
          await writeFile(join(process.env.UI_SCREENSHOT_DIR, `room-${kind}-${width}.png`), Buffer.from(data, 'base64'));
        }
      }
      if (kind === 'gomoku') {
        const guest = await Page.open(APP + '/r/' + code);
        try {
          await guest.wait("!!document.querySelector('#join-name')", 'join form ready');
          await guest.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 900, deviceScaleFactor: 1, mobile: true });
          ok(await guest.eval(`getComputedStyle(document.querySelector('.join-card')).backgroundColor === 'rgb(251, 247, 235)' && document.documentElement.scrollWidth <= document.documentElement.clientWidth+1`), 'join screen uses paper theme on mobile');
          if (process.env.UI_SCREENSHOT_DIR) {
            const { writeFile } = await import('node:fs/promises');
            const { join } = await import('node:path');
            const { data } = await guest.send('Page.captureScreenshot', { format: 'png' });
            await writeFile(join(process.env.UI_SCREENSHOT_DIR, 'join-390.png'), Buffer.from(data, 'base64'));
          }
        } finally { guest.close(); }
      }
      ok(page.errors.length === 0, `${kind} theme page has no JavaScript errors`);
    } finally { page.close(); }
  }
}


async function testArchiveScrollAudit() {
  console.log('\n== Populated own-history scroll audit ==');
  const baseline=process.env.ARCHIVE_BASELINE==='1';
  const page=await Page.open(APP);
  try{
    await page.wait("!!document.querySelector('#name-input')",'archive lobby');
    await resetToGuest(page,'clean archive lobby');
    await setInput(page,'#name-input','AuditOwner');
    await page.eval("document.querySelector('#account-login-btn').click()");
    await page.wait("document.querySelector('#user-nick')?.textContent==='AuditOwner'",'own account');
    await page.send('Emulation.setDeviceMetricsOverride',{width:390,height:650,deviceScaleFactor:1,mobile:true});
    await page.eval("document.querySelector('#user-nick').click()");
    await page.wait("document.querySelectorAll('#player-matches .match-row').length===20 && !document.querySelector('#profile-next').disabled",'seeded own records');
    const before=await page.eval(`(()=>{
      const el=document.querySelector('.profile-scroll'), r=el.getBoundingClientRect();
      return {x:r.left+r.width/2,y:r.top+r.height/2,range:el.scrollHeight-el.clientHeight}
    })()`);
    for(let i=0;i<10;i++){
      await page.send('Input.dispatchMouseEvent',{type:'mouseWheel',x:before.x,y:before.y,deltaY:80,deltaX:0});
      await sleep(60);
    }
    ok(await page.eval("document.querySelector('.profile-scroll').scrollTop>0"),'populated own history scrolls');
    const during=await page.eval(`(()=>{
      const el=document.querySelector('.profile-scroll');el.scrollTop=el.scrollHeight;
      window.__archiveScrollNode=el;
      const top=el.scrollTop,range=el.scrollHeight-el.clientHeight;
      document.querySelector('#profile-next').click();
      const next=document.querySelector('.profile-scroll');
      return {same:el===next,top,loadingTop:next.scrollTop,range,loadingRange:next.scrollHeight-next.clientHeight,loadingRows:document.querySelectorAll('#player-matches .match-row').length}
    })()`);
    console.log('ARCHIVE_LOADING_METRICS '+JSON.stringify(during));
    if(!baseline)ok(during.same&&during.loadingRows===20&&Math.abs(during.top-during.loadingTop)<2,'next page retains scroll node, content height and reading position while loading');
    await page.wait("document.querySelector('.profile-pages').textContent.includes('第 2 页') && !document.querySelector('#profile-next').disabled && document.querySelectorAll('#player-matches .match-row').length===20",'second page loaded');
    if(!baseline){
      ok(await page.eval("window.__archiveScrollNode===document.querySelector('.profile-scroll')"),'actual response preserves scroll container');
      const refresh=await page.eval(`(()=>{
        const el=document.querySelector('.profile-scroll');el.scrollTop=Math.max(100,el.scrollHeight-el.clientHeight-60);const top=el.scrollTop;
        document.querySelector('#profile-refresh').click();return {same:el===document.querySelector('.profile-scroll'),top,actual:el.scrollTop,rows:document.querySelectorAll('#player-matches .match-row').length}
      })()`);
      ok(refresh.same&&refresh.rows===20&&Math.abs(refresh.top-refresh.actual)<2,'refresh keeps existing rows and scroll position');
      await page.wait("document.querySelector('#player-matches').getAttribute('aria-busy')==='false'",'refresh complete');
      await page.eval("document.querySelector('#profile-filter-tank').click()");
      await page.wait("document.querySelector('#profile-filter-tank').getAttribute('aria-pressed')==='true' && document.querySelector('#player-matches').getAttribute('aria-busy')==='false'",'filter response');
      ok(await page.eval("window.__archiveScrollNode===document.querySelector('.profile-scroll')"),'filter also retains stable native scroll region');
      ok(await page.eval("getComputedStyle(document.documentElement).overflowY==='hidden'"),'modal prevents background page scrolling');
      await page.eval("document.querySelector('#player-panel-close').click()");
      ok(await page.eval("document.activeElement?.id==='user-nick'"),'own archive close restores original focus');
      ok(await page.eval("getComputedStyle(document.documentElement).overflowY!=='hidden'"),'closing modal restores document scrolling');
      const anchorChecks=await page.eval(`(async()=>{
        const {updateLog}=await import('/js/room-views.js');
        const {setAnchoredMarkup}=await import('/js/dom-patch.js');
        const el=document.createElement('div');el.style.cssText='position:fixed;left:-10000px;top:0;width:240px;height:110px;overflow:auto';document.body.append(el);
        try{
          const shell={log:el,logKey:''};
          const mk=i=>({ts:1700000000000+i*1000,text:'测试聊天 '+i});
          const rows=Array.from({length:40},(_,i)=>mk(i));const v={players:[],log:rows};
          updateLog(shell,v);
          const followsInitially=el.scrollHeight-el.clientHeight-el.scrollTop<=2;
          const child=el.firstElementChild;updateLog(shell,v);const unchanged=child===el.firstElementChild;
          el.scrollTop=250;
          const edge=el.getBoundingClientRect().top;
          const anchor=[...el.children].find(row=>row.getBoundingClientRect().bottom>edge+1);
          const value=anchor.textContent,offset=anchor.getBoundingClientRect().top-edge;
          updateLog(shell,{...v,log:[...rows.slice(1),mk(40)]});
          const now=[...el.children].find(row=>row.textContent===value);
          const preserved=!!now&&Math.abs(now.getBoundingClientRect().top-edge-offset)<3&&el.scrollTop<el.scrollHeight-el.clientHeight-40;
          el.scrollTop=el.scrollHeight;updateLog(shell,{...v,log:[...rows.slice(2),mk(40),mk(41)]});
          const followsTail=el.scrollHeight-el.clientHeight-el.scrollTop<=2;
          setAnchoredMarkup(el,'<p>one</p><p>two</p>');const first=el.firstElementChild;
          setAnchoredMarkup(el,'<p>one</p><p>two</p>');
          return {followsInitially,unchanged,preserved,followsTail,unchangedList:first===el.firstElementChild};
        }finally{el.remove()}
      })()`);
      ok(anchorChecks.followsInitially&&anchorChecks.followsTail,'new chat followers still track bottom');
      ok(anchorChecks.unchanged&&anchorChecks.unchangedList,'duplicate feeds do not replace existing elements');
      ok(anchorChecks.preserved,'reader retains visible chat row even when the log rolls over');
    }
    ok(page.errors.length===0,'archive has no JS errors');
  }finally{page.close();}
}

async function testLowTimeAcrossGames() {
  console.log('\n== Unified low-time game clocks ==');
  const suffix=Date.now().toString(36).slice(-4);
  const games=[
    ['gomoku',2,'[data-clock=move] .v',null],
    ['draw_guess',3,'#dg-timer-text','[data-start]'],
    ['tank',2,'#tk-timer','[data-tk-start]'],
    ['undercover',4,'#uc-timer-text','[data-uc-start]'],
    ['fighter',2,'#fg-clock','[data-fighter-start]'],
  ];
  for(const [kind,n,clock,start] of games){
    const pages=[];
    const host=await Page.open(APP);pages.push(host);
    try{
      await host.wait("!!document.querySelector('#name-input')",'timer lobby');
      await resetToGuest(host,'timer clean lobby');
      await setInput(host,'#name-input','Time'+kind.slice(0,2)+suffix);
      if(kind==='gomoku')await setSelect(host,'#home-move','15');
      await host.eval(`document.querySelector('[data-create="${kind}"]').click()`);
      const code=await host.wait("(()=>{const code=document.querySelector('#room-code')?.textContent;return /^[A-Z0-9]{6}$/.test(code||'')?code:''})()",'timer room');
      for(let i=1;i<n;i++){
        const guest=await Page.open(APP+'/r/'+code);pages.push(guest);
        await guest.wait("!!document.querySelector('#join-name')",'timer join');
        await setInput(guest,'#join-name','T'+kind.slice(0,2)+i+suffix);
        await guest.eval("document.querySelector('#join-go').click()");
        await host.wait(`document.querySelectorAll('#players .chip').length===${i+1}`,'timer seats');
      }
      await host.send('Page.bringToFront');
      if(start){
        await host.wait(`(()=>{const b=document.querySelector(${JSON.stringify(start)});return b&&!b.disabled})()`,'timer start');
        await host.eval(`document.querySelector(${JSON.stringify(start)}).click()`);
      }
      const readClock=()=>host.eval(`document.querySelector(${JSON.stringify(clock)})?.textContent||''`);
      await host.wait(`/^([0-9]+s|[0-9]+:[0-9]{2})$/.test(document.querySelector(${JSON.stringify(clock)})?.textContent||'')`,'clock displayed');
      // Preserve the authoritative server state. Advance only the browser's
      // display clock in this disposable test tab, rather than waiting 3 min.
      const value=await readClock();
      const seconds=value.includes(':')?value.split(':').map(Number).reduce((a,b)=>a*60+b,0):parseInt(value,10);
      if(seconds>10)await host.eval(`window.__clockNow=Date.now;Date.now=()=>window.__clockNow()+${Math.max(0,(seconds-9)*1000)}`);
      await host.wait(`document.querySelector(${JSON.stringify(clock)})?.classList.contains('countdown-pulse')`,kind+' urgent clock');
      ok(await host.eval(`(()=>{const el=document.querySelector(${JSON.stringify(clock)});return el.classList.contains('countdown-urgent')&&getComputedStyle(el).animationName==='countdown-heartbeat'})()`),kind+' red 10s scale pulse');
      if(kind==='gomoku'){
        await host.send('Emulation.setDeviceMetricsOverride',{width:390,height:800,deviceScaleFactor:1,mobile:true});
        if(process.env.UI_SCREENSHOT_DIR){
          const {writeFile}=await import('node:fs/promises');const {join}=await import('node:path');
          const {data}=await host.send('Page.captureScreenshot',{format:'png'});
          await writeFile(join(process.env.UI_SCREENSHOT_DIR,'countdown-mobile.png'),Buffer.from(data,'base64'));
        }
        await host.send('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:'reduce'}]});
        ok(await host.eval(`(()=>{const el=document.querySelector(${JSON.stringify(clock)});return el.classList.contains('countdown-urgent')&&getComputedStyle(el).animationName==='none'})()`),'reduced motion keeps red and removes pulse');
      }
      if(kind==='tank'){
        await host.eval("if(window.__clockNow)Date.now=window.__clockNow");
        await host.eval(`(()=>{
          const ctx=CanvasRenderingContext2D.prototype,orig=ctx.fillRect;
          window.__arenaDraws=0;
          ctx.fillRect=function(x,y,w,h){if(this.canvas.id==='tk-canvas'&&x===0&&y===0&&w===800&&h===600)window.__arenaDraws++;return orig.call(this,x,y,w,h)};
        })()`);
        await host.wait("window.__arenaDraws>2",'active arena draws');
        await host.eval("document.querySelector('#room-settings-btn').click()");
        const before=await host.eval("({draws:window.__arenaDraws,seq:Number(document.querySelector('#tk-wrap').dataset.seq||0)})");
        await sleep(450);
        const after=await host.eval("({draws:window.__arenaDraws,seq:Number(document.querySelector('#tk-wrap').dataset.seq||0)})");
        ok(after.draws-before.draws<=1&&after.seq>before.seq,'arena paint pauses in settings but server ticks continue');
        await host.eval("document.querySelector('#settings-done').click()");
        await host.wait(`window.__arenaDraws>${after.draws+2}`,'arena resumes drawing after modal close');
        ok(true,'active arena rendering resumes immediately');
      }
      ok(host.errors.length===0,kind+' clock page has no JS errors');
    }finally{
      for(const page of pages)page.close();
    }
  }
}

async function testDialogScrollPerf() {
  console.log('\n== Dialog scrolling / idle canvas ==');
  const page=await Page.open(APP);
  const baseline=process.env.SCROLL_BASELINE==='1';
  try {
    await page.wait("!!document.querySelector('#name-input')",'scroll lobby');
    await resetToGuest(page,'clean scroll lobby');
    await setInput(page,'#name-input','Scroll'+Date.now().toString(36).slice(-5));
    await page.eval("document.querySelector('[data-create=tank]').click()");
    await page.wait("!!document.querySelector('#tk-canvas') && !document.querySelector('#room-settings-btn').disabled",'tank waiting room');
    await page.send('Emulation.setDeviceMetricsOverride',{width:390,height:620,deviceScaleFactor:1,mobile:true});
    await page.eval("document.querySelector('#room-settings-btn').click()");
    await page.wait("document.querySelector('#room-settings').open",'settings opened');
    await page.eval(`(()=>{
      const ctx=CanvasRenderingContext2D.prototype,orig=ctx.fillRect;
      window.__idleCanvasDraws=0;
      ctx.fillRect=function(x,y,w,h){if(this.canvas.id==='tk-canvas'&&x===0&&y===0&&w===800&&h===600)window.__idleCanvasDraws++;return orig.call(this,x,y,w,h)};
    })()`);
    await page.send('Performance.enable');
    const before=await page.send('Performance.getMetrics');
    const bounds=await page.eval("(()=>{const el=document.querySelector('#room-settings .settings-body'),r=el.getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2,range:el.scrollHeight-el.clientHeight}})()");
    for(let i=0;i<9;i++){
      await page.send('Input.dispatchMouseEvent',{type:'mouseWheel',x:bounds.x,y:bounds.y,deltaX:0,deltaY:72});
      await sleep(110);
    }
    const after=await page.send('Performance.getMetrics');
    const measure=await page.eval("({draws:window.__idleCanvasDraws,scroll:document.querySelector('#room-settings .settings-body').scrollTop,blur:getComputedStyle(document.querySelector('#room-settings'),'::backdrop').backdropFilter})");
    const delta=name=>after.metrics.find(x=>x.name===name).value-before.metrics.find(x=>x.name===name).value;
    console.log('SETTINGS_METRICS '+JSON.stringify({...measure,range:bounds.range,layout:delta('LayoutCount'),script_ms:Math.round(delta('ScriptDuration')*1000)}));
    ok(bounds.range>0&&measure.scroll>0,'settings scroll through one native region');
    if(!baseline){
      ok(measure.blur==='none'&&measure.draws<=2,'no modal blur or repeated idle tank canvas draws while scrolling');
    }
    await page.eval("document.querySelector('#settings-done').click();document.querySelector('#leave-btn').click()");
    await page.wait("!!document.querySelector('#user-nick')",'return to profile');
    await page.eval("document.querySelector('#user-nick').click()");
    await page.wait("!!document.querySelector('#player-panel .profile-scroll') && !!document.querySelector('#profile-account-points')",'profile loaded');
    const profile=await page.eval("(()=>{const el=document.querySelector('.profile-scroll'),r=el.getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2,range:el.scrollHeight-el.clientHeight,blur:getComputedStyle(document.querySelector('#player-panel'),'::backdrop').backdropFilter}})()");
    for(let i=0;i<7;i++){
      await page.send('Input.dispatchMouseEvent',{type:'mouseWheel',x:profile.x,y:profile.y,deltaX:0,deltaY:80});
      await sleep(100);
    }
    const profileScroll=await page.eval("document.querySelector('.profile-scroll').scrollTop");
    console.log('PROFILE_METRICS '+JSON.stringify({...profile,scroll:profileScroll}));
    ok(profile.range>0&&profileScroll>0,'profile scroll through one native region');
    if(!baseline)ok(profile.blur==='none','profile uses static modal dimming');
    ok(page.errors.length===0,'scroll dialogs have no JavaScript errors');
  }finally{page.close();}
}

async function testTurnReminderUi() {
  console.log('\n== Table signal animation ==');
  const host=await Page.open(APP);
  let guest;
  const suffix=Date.now().toString(36).slice(-5);
  try{
    await host.wait("!!document.querySelector('#name-input')",'cue lobby');
    await resetToGuest(host,'clean cue lobby');
    await host.eval("localStorage.removeItem('party.turnReminder.v1')");
    await host.send('Page.reload');
    await host.wait("!!document.querySelector('#name-input')",'fresh cue preferences');
    await setInput(host,'#name-input','CueH'+suffix);
    await host.eval("document.querySelector('[data-create=gomoku]').click()");
    await host.wait("!!document.querySelector('#gm-canvas')",'cue room');
    const code=await host.eval(txt('#room-code'));
    guest=await Page.open(APP+'/r/'+code);
    await guest.wait("!!document.querySelector('#join-name')",'cue join');
    await setInput(guest,'#join-name','CueG'+suffix);
    await guest.eval("document.querySelector('#join-go').click()");
    await host.wait("document.querySelector('#turn-cue-label')?.textContent==='轮到你落子' && document.querySelector('#turn-cue').classList.contains('cue-pop')",'host turn animation');
    await guest.wait("document.querySelector('#turn-cue-label')?.textContent==='等对手落子'",'opponent waiting');
    ok(await host.eval("getComputedStyle(document.querySelector('#turn-cue')).animationName==='turn-cue-arrival' && !document.querySelector('#turn-cue').hidden"),'paper note arrival animation');
    await host.send('Page.bringToFront');
    await clickCell(host,7,7);
    await guest.wait("document.querySelector('#turn-cue-label')?.textContent==='轮到你落子'",'turn follows server snapshot');
    ok(await host.eval("document.querySelector('#turn-cue').dataset.attention==='waiting' && !document.querySelector('#turn-cue').classList.contains('cue-pop')"),'previous player returns to quiet cue');
    await host.send('Page.bringToFront');
    await guest.wait("document.hidden && document.title.includes('轮到你落子')",'background tab title indicates turn',5000);
    ok(true,'background title indicates own turn');
    await guest.send('Page.bringToFront');
    await guest.wait("!document.hidden && document.title==='联机小游戏厅'",'foreground title restored');
    ok(true,'foreground stops title pulse');
    await guest.send('Emulation.setDeviceMetricsOverride',{width:320,height:900,deviceScaleFactor:1,mobile:true});
    ok(await guest.eval("document.documentElement.scrollWidth<=document.documentElement.clientWidth+1 && document.querySelector('#turn-cue').getBoundingClientRect().right<=320"),'cue fits mobile 320px');
    if(process.env.UI_SCREENSHOT_DIR){
      const {writeFile}=await import('node:fs/promises');const {join}=await import('node:path');
      await guest.send('Page.bringToFront');
      const {data}=await guest.send('Page.captureScreenshot',{format:'png'});
      await writeFile(join(process.env.UI_SCREENSHOT_DIR,'turn-cue-mobile.png'),Buffer.from(data,'base64'));
    }
    await guest.send('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:'reduce'}]});
    ok(await guest.eval("getComputedStyle(document.querySelector('#turn-cue')).animationName==='none'"),'reduced motion disables animation');
    await guest.eval("document.querySelector('#room-settings-btn').click()");
    ok(await guest.eval("!document.querySelector('#reminder-visual').disabled && !document.querySelector('#reminder-sound').checked && !document.querySelector('#reminder-vibrate').checked"),'personal reminders editable by ordinary player, optional sound off');
    await guest.eval("document.querySelector('#reminder-visual').click();document.querySelector('#reminder-title').click()");
    ok(await guest.eval("document.querySelector('#turn-cue').hidden && JSON.parse(localStorage.getItem('party.turnReminder.v1')).visual===false && JSON.parse(localStorage.getItem('party.turnReminder.v1')).title===false"),'disable visual/title and persist preferences');
    await guest.eval("document.querySelector('#settings-done').click()");
    await guest.send('Page.reload');
    await guest.wait("document.querySelector('#gm-canvas') && document.querySelector('#turn-cue').hidden",'reconnect preserves disabled reminder');
    ok(await guest.eval("document.title==='联机小游戏厅'"),'title not stuck after reconnect with disabled preference');
    await guest.eval("document.querySelector('#room-settings-btn').click()");
    await guest.eval("document.querySelector('#reminder-visual').click();document.querySelector('#reminder-title').click();document.querySelector('#settings-done').click()");
    ok(await guest.eval("!document.querySelector('#turn-cue').hidden"),'reenable paper cue');
    await guest.eval("document.querySelector('#leave-btn').click()");
    await guest.wait("!!document.querySelector('#name-input') && !document.querySelector('#turn-cue')",'leaving clears cue');
    ok(host.errors.length===0&&guest.errors.length===0,'no reminder JS exceptions');
  }finally{host.close();guest?.close();}
}

async function testSeatCards() {
  console.log('\n== Tabletop seat cards ==');
  const host = await Page.open(APP);
  let guest;
  const suffix = Date.now().toString(36).slice(-5);
  try {
    await host.wait("!!document.querySelector('#name-input')", 'seat lobby');
    await resetToGuest(host, 'clean seat lobby');
    await setInput(host, '#name-input', 'SeatH'+suffix);
    await host.eval("document.querySelector('#home-wait-ready').checked = true; document.querySelector('[data-create=tank]').click()");
    await host.wait("!!document.querySelector('#players .seat-card.me.host-seat')", 'host seat');
    const code = await host.eval(txt('#room-code'));
    guest = await Page.open(APP + '/r/' + code);
    await guest.wait("!!document.querySelector('#join-name')", 'seat join');
    await setInput(guest, '#join-name', '长昵称玩家测试abcdefghi');
    await guest.eval("document.querySelector('#join-go').click()");
    await host.wait("document.querySelectorAll('#players .seat-card').length === 2 && document.querySelector('#room-player-count').textContent.includes('2/2')", 'two online seats');
    await guest.wait("!!document.querySelector('#players .seat-card.me:not(.host-seat)')", 'guest sees own seat');
    ok(await host.eval("document.querySelectorAll('#players .crown').length === 1 && !!document.querySelector('.seat-card.me .seat-self') && !!document.querySelector('.seat-card.me .crown svg') && document.querySelectorAll('#players .paper-avatar').length === 2 && document.querySelectorAll('#players .seat-score .pts').length === 2"), 'host, self, avatar and points are distinct');
    await guest.eval("document.querySelector('#ready-toggle').click()");
    await host.wait("!!document.querySelector('#players .seat-card:not(.me) .ready-tag.ready')", 'guest readiness sync');
    ok(await host.eval("document.querySelectorAll('#players .ready-tag.ready').length === 1"), 'ready state updates without duplicate badges');
    await guest.send('Emulation.setDeviceMetricsOverride',{width:320,height:900,deviceScaleFactor:1,mobile:true});
    ok(await guest.eval("document.documentElement.scrollWidth <= document.documentElement.clientWidth+1 && [...document.querySelectorAll('.seat-card')].every(c=>c.scrollWidth<=c.clientWidth+1)"), 'long nickname cards fit 320px');
    // Pure rendering checks for public game-state badges, including blind voting privacy.
    ok(await host.eval(`(async()=>{
      const {buildPlayersHtml}=await import('/js/room-views.js');
      const players=[{id:'a',name:'Alpha',points:10,online:true,ready:true,is_host:true},{id:'b',name:'Beta',points:20,online:true}];
      const render=(game_kind,game)=>{const el=document.createElement('div');el.innerHTML=buildPlayersHtml({players,you:'a',game_kind,game:{...game,kind:game_kind}});return [...el.querySelectorAll('.seat-card')].map(x=>x.textContent)};
      const g=render('gomoku',{phase:'playing',black:'a',white:'b',turn:2});
      const d=render('draw_guess',{phase:'drawing',drawer:'b',guessed:['a']});
      const u=render('undercover',{phase:'voting',participants:['a','b'],alive:['a','b'],blind_vote:true,votes:[{voter:'a'},{voter:'b'}]});
      return g[0].includes('黑棋')&&!g[0].includes('落子')&&g[1].includes('白棋 · 落子')&&d[0].includes('已猜中')&&d[1].includes('画画中')&&u[0].includes('已投')&&!u[1].includes('已投')&&!u[1].includes('未投');
    })()`), 'public turn, drawer and blind vote cards');
    ok(host.errors.length === 0 && guest.errors.length === 0, 'no seat UI JavaScript errors');
    if (process.env.UI_SCREENSHOT_DIR) {
      const {writeFile} = await import('node:fs/promises');
      const {join} = await import('node:path');
      await host.send('Page.bringToFront');
      const {data} = await host.send('Page.captureScreenshot', {format:'png'});
      await writeFile(join(process.env.UI_SCREENSHOT_DIR,'seat-desktop.png'), Buffer.from(data,'base64'));
    }
    guest.close(); guest=null;
    await host.wait("document.querySelector('#room-player-count').textContent.includes('1/2') && !!document.querySelector('#players .seat-card.off .ready-tag.offline')", 'offline seat retained');
    ok(await host.eval("document.querySelectorAll('#players .seat-card').length === 2 && !document.querySelector('#players .seat-card.off .ready-tag.ready')"), 'offline count and badge update');
  } finally { host.close(); guest?.close(); }
}

async function testPlayerReadyUi() {
  console.log('\n== Player readiness UI ==');
  const host = await Page.open(APP);
  let guest;
  try {
    await host.wait("!!document.querySelector('#home-wait-ready')", 'ready option exists');
    await resetToGuest(host, 'clean ready lobby');
    await setInput(host, '#name-input', 'ReadyHost');
    await host.eval("document.querySelector('#home-wait-ready').checked = true; document.querySelector('[data-create=tank]').click()");
    await host.wait("document.querySelector('#ready-toggle') && !document.querySelector('#ready-strip').hidden", 'ready panel visible');
    const code = await host.eval(txt('#room-code'));
    guest = await Page.open(APP + '/r/' + code);
    await guest.wait("!!document.querySelector('#join-name')", 'guest can join');
    await setInput(guest, '#join-name', 'ReadyGuest');
    await guest.eval("document.querySelector('#join-go').click()");
    await host.wait("document.querySelectorAll('.ready-tag.pending').length === 2", 'both seats unready');
    ok(await host.eval("document.querySelector('[data-tk-start]').disabled"), 'host start disabled until everyone ready');
    await host.eval("document.querySelector('#ready-toggle').click()");
    await guest.wait("document.querySelectorAll('.ready-tag.ready').length === 1", 'host ready synced');
    ok(await host.eval("document.querySelector('#ready-toggle').getAttribute('aria-pressed') === 'true'"), 'host ready button pressed');
    await guest.eval("document.querySelector('#ready-toggle').click()");
    await host.wait("document.querySelectorAll('.ready-tag.ready').length === 2 && !document.querySelector('[data-tk-start]').disabled", 'both ready start enabled');
    ok(true, 'ready enables start');
    await guest.eval("document.querySelector('#ready-toggle').click()");
    await host.wait("document.querySelectorAll('.ready-tag.pending').length === 1 && document.querySelector('[data-tk-start]').disabled", 'cancel ready disables start');
    ok(true, 'cancel ready syncs');
    await guest.send('Emulation.setDeviceMetricsOverride', {width:320,height:900,deviceScaleFactor:1,mobile:true});
    ok(await guest.eval("document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1 && !document.querySelector('#ready-strip').hidden"), 'ready controls fit 320px');
    ok(await guest.eval("document.querySelectorAll('#ready-roster .ready-mini').length === 2 && document.querySelectorAll('#ready-roster .ready-mini.done').length === 1 && getComputedStyle(document.querySelector('#ready-roster')).display !== 'none'"), 'mobile roster shows who is prepared without scrolling');
    if (process.env.UI_SCREENSHOT_DIR) {
      const {writeFile} = await import('node:fs/promises');
      const {join} = await import('node:path');
      await guest.send('Page.bringToFront');
      const {data} = await guest.send('Page.captureScreenshot', {format:'png'});
      await writeFile(join(process.env.UI_SCREENSHOT_DIR,'ready-mobile.png'), Buffer.from(data,'base64'));
    }
    await guest.eval("document.querySelector('#ready-toggle').click()");
    await host.wait("!document.querySelector('[data-tk-start]').disabled", 'ready restored');
    await host.eval("document.querySelector('[data-tk-start]').click()");
    await host.wait("document.querySelector('#ready-strip').hidden && document.querySelector('#tk-wrap').dataset.phase === 'playing'", 'playing hides readiness');
    ok(true, 'active match hides readiness');
    await guest.eval("document.querySelector('#leave-btn').click()");
    await host.wait("document.querySelector('#tk-wrap').dataset.phase === 'finished' && !document.querySelector('#ready-strip').hidden && document.querySelectorAll('.ready-tag.pending').length === 1", 'new round resets prep');
    ok(true, 'next round displays fresh unready state');
    ok(host.errors.length === 0 && guest.errors.length === 0, 'no readiness JS errors');
  } finally { host.close(); guest?.close(); }
}

async function testSwitchGameUi() {
  console.log('\n== Browser switch game ==');
  const host = await Page.open(APP);
  let guest;
  const suffix = Date.now().toString(36).slice(-5);
  try {
    await host.wait("!!document.querySelector('#name-input')", 'switch home');
    await resetToGuest(host, 'clean switch lobby');
    await setInput(host, '#name-input', 'SwitchH' + suffix);
    await host.eval("document.querySelector('[data-create=tank]').click()");
    await host.wait("document.querySelector('#switch-game-form') && !document.querySelector('#switch-game-form').hidden", 'host switch form');
    const code = await host.eval(txt('#room-code'));
    guest = await Page.open(APP + '/r/' + code);
    await guest.wait("!!document.querySelector('#join-name')", 'switch join');
    await setInput(guest, '#join-name', 'SwitchG' + suffix);
    await guest.eval("document.querySelector('#join-go').click()");
    await host.wait("document.querySelectorAll('#players .chip').length === 2", 'switch two players');
    await guest.wait("document.querySelector('#switch-game-form')?.hidden && !!document.querySelector('#tk-wrap')", 'guest cannot switch');
    ok(true, 'only host sees game selector');
    await setInput(host, '#chat-input', 'Same table');
    await host.eval("document.querySelector('#chat-form').requestSubmit()");
    await guest.wait("document.querySelector('#log').innerText.includes('Same table')", 'message received before switch');
    await host.eval("document.querySelector('#ready-toggle').click()");
    await host.wait("document.querySelectorAll('.ready-tag.ready').length === 1", 'ready before switching');
    await host.send('Emulation.setDeviceMetricsOverride', {width:320,height:900,deviceScaleFactor:1,mobile:true});
    await host.eval("document.querySelector('#room-settings-btn').click()");
    ok(await host.eval("document.querySelector('#room-settings').matches(':modal')"), 'switch opens native settings modal');
    ok(await host.eval("document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1 && document.querySelector('#switch-game-btn').getBoundingClientRect().right <= document.documentElement.clientWidth"), 'switch form fits at 320px');
    await setSelect(host, '#switch-game', 'draw_guess');
    await host.wait("!document.querySelector('#switch-game-btn').disabled", 'choose draw guess');
    if (process.env.UI_SWITCH_SCREENSHOT_DIR) {
      const {writeFile} = await import('node:fs/promises');
      const {join} = await import('node:path');
      let timeout;
      try {
        const {data} = await Promise.race([
          (async () => {
            await host.send('Page.bringToFront');
            return host.send('Page.captureScreenshot', {format:'png'});
          })(),
          new Promise((_, reject) => {timeout = setTimeout(() => reject(new Error('screenshot timeout')), 5000);}),
        ]);
        await writeFile(join(process.env.UI_SWITCH_SCREENSHOT_DIR, 'switch-mobile.png'), Buffer.from(data,'base64'));
      } catch (e) { console.warn('Optional switch screenshot skipped: ' + e.message); }
      finally {clearTimeout(timeout);}
    }
    await host.eval("document.querySelector('#switch-game-btn').click()");
    await host.wait("document.querySelector('.room').dataset.gameKind === 'draw_guess'", 'host switches game');
    await guest.wait("document.querySelector('.room').dataset.gameKind === 'draw_guess'", 'guest switches without leaving');
    ok(await guest.eval("location.pathname.endsWith('/" + code + "') && document.querySelectorAll('#players .chip').length === 2 && document.querySelector('#log').innerText.includes('Same table')"), 'same room path, roster, and log retained');
    ok(await host.eval("document.querySelectorAll('.ready-tag.ready').length === 0 && document.querySelector('#switch-game').value === ''"), 'ready and selection reset');
    await setSelect(host, '#switch-game', 'gomoku');
    await host.eval("document.querySelector('#switch-game-btn').click()");
    await host.wait("document.querySelector('#gm-canvas') && document.querySelector('[data-act=start]')", 'gomoku waits for explicit host start');
    await guest.wait("document.querySelector('#gm-canvas')", 'guest board switched');
    ok(await guest.eval("!document.querySelector('[data-act=start]') && document.querySelector('#switch-game-form').hidden"), 'guest cannot start or switch');
    await host.eval("document.querySelector('#settings-done').click()");
    await host.eval("document.querySelector('[data-act=start]').click()");
    await host.wait("document.querySelector('#switch-game-form').hidden && document.querySelector('.room').dataset.phase === 'playing'", 'active match hides switch form');
    ok(true, 'host start hides selector');
    await guest.eval("window.__beforeControllerReload = true");
    await guest.send('Page.reload');
    await guest.wait("window.__beforeControllerReload === undefined && document.querySelector('.room')?.dataset.phase === 'playing' && document.querySelectorAll('#players .chip').length === 2", 'reconnect to same game and seat');
    ok(await guest.eval("document.querySelector('#room-code').textContent === "+JSON.stringify(code)+" && document.querySelectorAll('#players .chip.me').length === 1"), 'reload restores previous room and own seat');
    ok(host.errors.length === 0 && guest.errors.length === 0, 'switching frontends has no JS errors');
  } finally { host.close(); guest?.close(); }
}

async function testRoomManagementUi() {
  console.log('\n== Browser room management / live lobby ==');
  const suffix = Date.now().toString(36).slice(-5);
  const host = await Page.open(APP);
  let guest, finder, locked, visitor;
  try {
    await host.wait("!!document.querySelector('#name-input')", 'manage home');
    await resetToGuest(host,'clean management lobby');
    await setInput(host,'#name-input','ManageH' + suffix);
    await host.eval("document.querySelector('[data-create=tank]').click()");
    await host.wait("document.querySelector('#manage-room') && !document.querySelector('#manage-room').hidden", 'management panel available');
    const code = await host.eval(txt('#room-code'));
    guest = await Page.open(APP + '/r/' + code);
    await guest.wait("!!document.querySelector('#join-name')",'manage guest join');
    await setInput(guest,'#join-name','ManageG' + suffix);
    await guest.eval("document.querySelector('#join-go').click()");
    await host.wait("document.querySelectorAll('#players .chip').length === 2",'both seats');
    await guest.wait("document.querySelector('#manage-room')?.hidden",'guest has no manager');
    ok(true,'only host sees management panel');
    ok(await host.eval("!document.querySelector('#room-settings').open && !document.querySelector('#stage select[id^=tk-]') && document.querySelector('#settings-grace').value === '60'"), 'settings closed by default; stage clear; grace defaults to 60');
    await host.eval("document.querySelector('#room-settings-btn').click()");
    await guest.eval("document.querySelector('#room-settings-btn').click()");
    ok(await guest.eval("document.querySelector('#room-settings').matches(':modal') && document.querySelector('#settings-grace').disabled && document.querySelector('#manage-ready-gate').disabled && !document.querySelector('#tk-mode')"), 'guest sees read-only settings');
    await guest.eval("document.querySelector('#settings-done').click()");
    await setSelect(host,'#settings-grace','90');
    await guest.wait("document.querySelector('#settings-grace').value === '90'",'grace setting synchronized');
    ok(await host.eval("document.querySelector('#settings-grace').value === '90' && document.querySelector('#settings-grace-hint').textContent.includes('90')"),'grace updates in settings');
    await host.eval("document.querySelector('#manage-ready-gate').click()");
    await host.wait("document.querySelector('#manage-ready-gate').checked && document.querySelector('#ready-hint').innerText.includes('全员') && document.querySelector('[data-tk-start]').disabled",'gate enforced');
    await guest.wait("document.querySelector('#ready-hint').innerText.includes('全员')",'gate change syncs');
    ok(true,'gate syncs and restricts start');
    await host.send('Emulation.setDeviceMetricsOverride',{width:320,height:900,deviceScaleFactor:1,mobile:true});
    ok(await host.eval("document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1 && document.querySelector('#room-settings').getBoundingClientRect().width <= 320 && document.querySelector('.settings-body').scrollWidth <= document.querySelector('.settings-body').clientWidth + 1 && document.querySelector('#manage-remove-btn').getBoundingClientRect().right <= document.documentElement.clientWidth"),'320px management layout fits');
    await host.eval("document.querySelector('#settings-done').click()");
    await host.wait("!document.querySelector('#room-settings').open && document.activeElement.id === 'room-settings-btn'",'close restores focus');
    ok(true,'close restores focus');
    await host.eval("document.querySelector('#room-settings-btn').click()");
    await host.send('Page.bringToFront');
    await host.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
    await host.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
    await host.wait("!document.querySelector('#room-settings').open",'Escape closes settings');
    await host.eval("document.querySelector('#room-settings-btn').click()");
    await host.eval("document.querySelector('#manage-transfer').selectedIndex = 1; document.querySelector('#manage-transfer').dispatchEvent(new Event('change',{bubbles:true})); document.querySelector('#manage-transfer-btn').click()");
    await host.wait("document.querySelector('#manage-room').hidden",'old owner panel hidden');
    await guest.wait("!document.querySelector('#manage-room').hidden",'new owner panel shows');
    ok(true,'room ownership controls transfer live');
    host.close();
    await guest.wait("document.querySelectorAll('.ready-tag.offline').length === 1",'old host offline');
    await guest.eval("document.querySelector('#room-settings-btn').click(); document.querySelector('#manage-remove').selectedIndex = 1; document.querySelector('#manage-remove').dispatchEvent(new Event('change',{bubbles:true})); document.querySelector('#manage-remove-btn').click()");
    await guest.wait("document.querySelectorAll('#players .chip').length === 1",'offline seat released');
    ok(true,'new owner releases offline seat');
    // Finder starts before a second room exists. With focus restored, lobby
    // discovers room changes automatically and preserves in-progress password.
    finder = await Page.open(APP);
    await finder.wait("!!document.querySelector('#room-filter')",'live room filter');
    await resetToGuest(finder,'clean finder lobby');
    await finder.wait("!!document.querySelector('.room-row[data-room=\\'" + code + "\\']')",'existing public tank listed');
    locked = await Page.open(APP);
    await locked.wait("!!document.querySelector('#name-input')",'locked lobby');
    await setInput(locked,'#name-input','ManageLock' + suffix);
    await setInput(locked,'#home-password','local-test-pass');
    await locked.eval("document.querySelector('[data-create=undercover]').click()");
    const lockCode = await locked.wait("(() => {const t=document.querySelector('#room-code')?.textContent;return /^[A-Z0-9]{6}$/.test(t||'')?t:''})()",'locked code');
    await finder.send('Page.bringToFront');
    await finder.wait("!!document.querySelector('.room-row[data-room=\\'" + lockCode + "\\']')",'auto discovers new locked room',12000);
    ok(true,'lobby discovers new rooms without refresh button');
    await setSelect(finder,'#room-filter','undercover');
    await finder.wait("document.querySelectorAll('.room-row').length > 0 && [...document.querySelectorAll('.room-row')].every(r => r.dataset.gameKind === 'undercover')",'filter to undercover');
    ok(true,'lobby game filter');
    const pwSel = '.room-row[data-room="' + lockCode + '"] [data-pw]';
    await setInput(finder,pwSel,'unfinished-pass');
    await finder.eval("document.querySelector(" + JSON.stringify(pwSel) + ").focus()");
    visitor = await Page.open(APP + '/r/' + lockCode);
    await visitor.wait("!!document.querySelector('#join-name')",'visitor join');
    await setInput(visitor,'#join-name','MVisitor' + suffix);
    await setInput(visitor,'#join-password','local-test-pass');
    await visitor.eval("document.querySelector('#join-go').click()");
    await locked.wait("document.querySelectorAll('#players .chip').length === 2",'locked roster changed');
    await finder.send('Page.bringToFront');
    await finder.wait("document.querySelector('.room-row[data-room=\\'" + lockCode + "\\'] .rr-meta')?.innerText.includes('2/8')",'lobby polls updated count',12000);
    ok(await finder.eval("document.querySelector(" + JSON.stringify(pwSel) + ").value === 'unfinished-pass' && document.activeElement === document.querySelector(" + JSON.stringify(pwSel) + ")"),'live update preserves password and focus');
    await setSelect(finder,'#room-filter','tank');
    await finder.wait("!!document.querySelector('.room-row[data-room=\\'" + code + "\\']') && [...document.querySelectorAll('.room-row')].every(r=>r.dataset.gameKind==='tank')",'filter to tank');
    await setInput(finder,'#name-input','MFinder' + suffix);
    await finder.eval("document.querySelector('#quick-join').click()");
    await finder.wait("document.querySelector('.room')?.dataset.gameKind === 'tank' && location.pathname.endsWith('/" + code + "')",'quick join honors game filter');
    ok(true,'quick join follows selected game');
    ok(guest.errors.length === 0 && finder.errors.length === 0 && locked.errors.length === 0,'management and live lobby JS error free');
  } finally { for (const p of [host,guest,finder,locked,visitor]) p?.close(); }
}

async function testAccountPinUi(){
  console.log('\n== Browser optional account PIN ==');
  const suffix=Date.now().toString(36).slice(-5), name='PinUI'+suffix;
  const owner=await Page.open(APP);
  let guest, recovery;
  try{
    await owner.wait("!!document.querySelector('#name-input')",'PIN lobby');
    await resetToGuest(owner,'PIN clean lobby');
    await setInput(owner,'#name-input',name);
    await owner.eval("document.querySelector('#account-login-btn').click()");
    await owner.wait("!!document.querySelector('#account-pin-btn')",'nickname login without room');
    ok(await owner.eval("document.querySelector('#account-pin-btn').textContent.includes('账号保护')"),'optional protection entry');
    await owner.eval("document.querySelector('#account-pin-btn').click()");
    await owner.wait("document.querySelector('#account-pin-dialog').matches(':modal')",'PIN settings modal');
    await owner.send('Emulation.setDeviceMetricsOverride',{width:320,height:900,deviceScaleFactor:1,mobile:true});
    ok(await owner.eval("document.querySelector('#account-pin-dialog').getBoundingClientRect().width<=320 && document.documentElement.scrollWidth<=document.documentElement.clientWidth+1"),'PIN mobile dialog fits 320px');
    if(process.env.UI_PIN_SCREENSHOT_DIR){
      const {writeFile}=await import('node:fs/promises');
      const {join}=await import('node:path');
      let timer;try{await owner.send('Page.bringToFront');const {data}=await Promise.race([owner.send('Page.captureScreenshot',{format:'png'}),new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('screenshot timeout')),5000)})]);await writeFile(join(process.env.UI_PIN_SCREENSHOT_DIR,'pin-mobile.png'),Buffer.from(data,'base64'));}catch(e){console.warn('PIN screenshot skipped: '+e.message)}finally{clearTimeout(timer)}
    }
    await setInput(owner,'#pin-new','48392175');await setInput(owner,'#pin-confirm','48392175');
    await owner.eval("document.querySelector('#pin-submit').click()");
    await owner.wait("!document.querySelector('#account-pin-dialog')&&document.querySelector('#account-pin-btn').textContent.includes('PIN 已保护')",'PIN enabled',20000);
    ok(await owner.eval("!JSON.stringify(localStorage).includes('48392175')&&!JSON.stringify(sessionStorage).includes('48392175')"),'PIN is not cached');
    guest=await Page.open(APP);await guest.wait("!!document.querySelector('#name-input')",'guest opens lobby');
    await resetToGuest(guest,'new device has no token');await setInput(guest,'#name-input',name);
    await guest.eval("document.querySelector('[data-create=gomoku]').click()");
    await guest.wait("!!document.querySelector('#pin-login')",'protected username prompts for PIN');
    ok(await guest.eval("!document.querySelector('#room-code')"),'no protected room before PIN');
    await setInput(guest,'#pin-login','48392176');await guest.eval("document.querySelector('#pin-submit').click()");
    await guest.wait("document.querySelector('#pin-error').textContent.includes('PIN 不正确')",'wrong PIN stays in modal',20000);
    await setInput(guest,'#pin-login','48392175');await guest.eval("document.querySelector('#pin-submit').click()");
    const room=await guest.wait("(()=>{const t=document.querySelector('#room-code')?.textContent;return /^[A-Z0-9]{6}$/.test(t||'')?t:''})()",'PIN continues original create action',20000);
    ok(await guest.eval("!document.querySelector('#account-pin-dialog') && !JSON.stringify(localStorage).includes('48392175')"),'successful login dismisses and does not persist PIN');
    recovery=await Page.open(APP+'/r/'+room);
    await recovery.wait("!!document.querySelector('#join-name')",'new link join');
    // Clear credentials in this new browser tab; the existing game connection remains active.
    await recovery.eval("localStorage.removeItem('party.user')");
    await recovery.send('Page.reload');
    await recovery.wait("!!document.querySelector('#join-name')&&document.querySelector('#user-bar').classList.contains('guest')",'invite without account token');
    await setInput(recovery,'#join-name',name);
    await recovery.eval("document.querySelector('#join-go').click()");
    await recovery.wait("!!document.querySelector('#pin-login')",'protected invite prompts PIN');
    await setInput(recovery,'#pin-login','48392175');await recovery.eval("document.querySelector('#pin-submit').click()");
    await recovery.wait("!!document.querySelector('#gm-canvas')&&!document.querySelector('#account-pin-dialog')",'PIN resumes protected seat',20000);
    ok(await recovery.eval("document.querySelectorAll('#players .chip').length===1"),'same account resumes one seat');
    ok(owner.errors.length===0&&guest.errors.length===0&&recovery.errors.length===0,'PIN flow has no JS errors');
  }finally{owner.close();guest?.close();recovery?.close();}
}

async function testFighterUi(){
  console.log('\n== Paper arena UI ==');
  const host=await Page.open(APP),pages=[host],suffix=Date.now().toString(36).slice(-5);
  try{
    await host.wait("!!document.querySelector('#name-input')",'fighter lobby');
    await resetToGuest(host,'fighter guest');
    await setInput(host,'#name-input','FightA'+suffix);
    await host.eval("document.querySelector('[data-create=fighter]').click()");
    const code=await host.wait("(()=>{const v=document.querySelector('#room-code')?.textContent;return /^[A-Z0-9]{6}$/.test(v||'')?v:''})()",'fighter room');
    await host.wait("!!document.querySelector('.fg-canvas')",'arena canvas');
    ok(await host.eval("document.querySelector('.room').dataset.gameKind==='fighter'"),'fighter card opens arena');
    await setSelect(host,'#fg-secs','60');
    for(let i=1;i<4;i++){
      const p=await Page.open(APP+'/r/'+code,i===1);pages.push(p);
      await p.wait("!!document.querySelector('#join-name')",'fighter join');
      await setInput(p,'#join-name','Fight'+i+suffix);
      await p.eval("document.querySelector('#join-go').click()");
      await host.wait(`document.querySelectorAll('#players .chip').length===${i+1}`,'fighter seats');
    }
    await host.send('Page.bringToFront');
    ok(await host.eval("document.querySelectorAll('.fg-choice').length===4"),'four distinct fighter roles');
    await host.eval("window.__fgChoice=document.querySelector('[data-style=bamboo]');__fgChoice.focus();__fgChoice.click()");
    await host.wait("document.querySelector('[data-style=bamboo]').getAttribute('aria-pressed')==='true'",'selected bamboo');
    ok(await host.eval("__fgChoice===document.querySelector('[data-style=bamboo]')&&document.activeElement===__fgChoice"),'selection preserves focused choice');
    if(process.env.UI_SCREENSHOT_DIR){
      const {writeFile}=await import('node:fs/promises'),{join}=await import('node:path');
      const {data}=await host.send('Page.captureScreenshot',{format:'png'});
      await writeFile(join(process.env.UI_SCREENSHOT_DIR,'fighter-selection.png'),Buffer.from(data,'base64'));
    }
    await host.send('Emulation.setDeviceMetricsOverride',{width:320,height:844,deviceScaleFactor:1,mobile:true});
    await sleep(120);
    ok(await host.eval("document.documentElement.scrollWidth<=document.documentElement.clientWidth+1"),'character selector fits 320px');
    await host.send('Emulation.setDeviceMetricsOverride',{width:1280,height:900,deviceScaleFactor:1,mobile:false});
    await pages[1].wait("document.querySelector('[data-style=bamboo]').textContent.includes('FightA')",'other player sees selection');
    ok(true,'selection synchronized across browser clients');
    await host.wait("!!document.querySelector('[data-fighter-start]:not(:disabled)')",'fighter start');
    await host.eval("document.querySelector('[data-fighter-start]').click()");
    await host.wait("Number(document.querySelector('.fg-wrap')?.dataset.seq)>3",'real time frames');
    ok(await host.eval("document.querySelectorAll('.fg-hud .fg-card').length===4 && !document.querySelector('.fg-controls button').disabled"),'4 fighters and active controls');
    ok(await host.eval("document.querySelector('.fg-select').hidden && document.querySelector('.fg-card.me .fg-kicker').textContent.includes('苍竹') && document.querySelector('[data-key=special]').textContent.includes('回旋震地')"),'selected role and special visible during play');
    ok(await host.eval("/^00:5[0-9]$|^01:00$/.test(document.querySelector('#fg-clock').textContent)"),'configured match clock');
    await host.eval("window.__fgSent=[];const old=WebSocket.prototype.send;WebSocket.prototype.send=function(x){try{const m=JSON.parse(x);if(m.type==='fighter_input')window.__fgSent.push(m.input)}catch{}return old.call(this,x)}");
    await host.eval("document.activeElement?.blur();window.dispatchEvent(new KeyboardEvent('keydown',{code:'KeyD',bubbles:true}));");
    await sleep(550);
    await host.eval("window.dispatchEvent(new KeyboardEvent('keyup',{code:'KeyD',bubbles:true}));");
    ok(await host.eval("__fgSent.some(x=>x.right)&&__fgSent.at(-1).right===false"),'keyboard input and release reach server');
    await host.eval("window.dispatchEvent(new KeyboardEvent('keydown',{code:'KeyJ',bubbles:true}));");
    await sleep(200);
    await host.eval("window.dispatchEvent(new KeyboardEvent('keyup',{code:'KeyJ',bubbles:true}));");
    ok(await host.eval("__fgSent.some(x=>x.punch)&&__fgSent.at(-1).punch===false"),'attack input and release');
    if(process.env.UI_SCREENSHOT_DIR){
      const {writeFile}=await import('node:fs/promises'),{join}=await import('node:path');
      const {data}=await host.send('Page.captureScreenshot',{format:'png'});
      await writeFile(join(process.env.UI_SCREENSHOT_DIR,'paper-arena.png'),Buffer.from(data,'base64'));
    }
    await host.send('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:1,mobile:true});
    await sleep(200);
    ok(await host.eval("document.documentElement.scrollWidth<=document.documentElement.clientWidth+1 && [...document.querySelectorAll('.fg-controls button')].filter(b=>!b.hidden).length===(document.querySelector('.fg-arena-status').hidden?7:9)"),'mobile no overflow and touch controls');
    await host.eval("document.querySelector('.fg-controls').scrollIntoView({block:'center'})");
    const positions=await host.eval("(()=>{const pos=(key,id)=>{const r=document.querySelector('[data-key='+key+']').getBoundingClientRect();return{x:r.left+r.width/2,y:r.top+r.height/2,id}};return{move:pos('right',1),attack:pos('kick',2)}})()");
    const observer=pages[1],first=observer.fighterFrames.at(-1)?.fighters[0];
    ok(!!first,'remote browser receives real authoritative fighter frames');
    await host.eval("window.__fgSent=[]");
    await host.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[positions.move]});
    await sleep(200);
    await host.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[positions.move,positions.attack]});
    await sleep(120);
    ok(await host.eval("__fgSent.some(x=>x.right&&x.kick)"),'two touches send movement and attack together');
    // CDP touchEnd identifies the finger being released; direction stays active.
    await host.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[positions.attack]});
    await sleep(700);
    ok(await host.eval("__fgSent.at(-1).right&&!__fgSent.at(-1).kick"),'releasing attack leaves movement held');
    await host.send('Input.dispatchTouchEvent',{type:'touchCancel',touchPoints:[]});
    await sleep(220);
    ok(await host.eval("Object.values(__fgSent.at(-1)).every(v=>v===false)"),'touch cancellation clears remaining input');
    const after=observer.fighterFrames.at(-1)?.fighters[0];
    const frames=observer.fighterFrames.filter(t=>t.fighters.some(f=>f.player===first.player&&f.pose==='kick'));
    ok(after.x>first.x+10&&frames.length>0,'remote client observes movement and attack');
    await sleep(240);
    const stopped=observer.fighterFrames.at(-1).fighters[0];
    ok(Math.abs(stopped.x-after.x)<2,'server observes no stuck movement after cancel');
    await host.eval("window.__fgNow=Date.now;Date.now=()=>window.__fgNow()+52000");
    await host.wait("document.querySelector('#fg-clock').classList.contains('countdown-pulse')",'last ten seconds warning');
    ok(await host.eval("document.querySelector('#fg-clock').classList.contains('countdown-urgent')"),'last ten seconds red pulse');
    await host.eval("Date.now=window.__fgNow");
    for(const p of pages.slice(1)){
      await p.eval("document.querySelector('#leave-btn')?.click()");
      await sleep(120);
    }
    await host.wait("document.querySelector('.fg-paper h2')?.textContent.includes('获胜')",'fighter result');
    ok(await host.eval("document.querySelector('.fg-paper')?.textContent.includes('至少 2 人')"),'settlement shows minimum-player requirement');
    const rematch=await Page.open(APP+'/r/'+code);pages.push(rematch);
    await rematch.wait("!!document.querySelector('#join-name')",'rematch guest join');
    await setInput(rematch,'#join-name','FightR'+suffix);
    await rematch.eval("document.querySelector('#join-go').click()");
    await host.wait("!!document.querySelector('[data-fighter-start]:not(:disabled)')",'rematch available');
    await host.eval("document.querySelector('[data-fighter-start]').click()");
    await host.wait("document.querySelector('.fg-overlay')?.hidden && document.querySelectorAll('.fg-hud .fg-card').length===2",'new round');
    ok(true,'rematch resets arena for new participants');
    ok(pages.every(p=>p.errors.length===0),'no JS errors across four clients');
  }finally{pages.forEach(p=>p.close());}
}

async function testPartyUi(){
  console.log('\n== Party route / station / scoreboard UI ==');
  const host=await Page.open(APP),pages=[host],suffix=Date.now().toString(36).slice(-5);
  try{
    await host.wait("!!document.querySelector('#name-input')",'party lobby');
    await resetToGuest(host,'party guest session');await setInput(host,'#name-input','TourA'+suffix);
    await host.eval("document.querySelector('[data-create=fighter]').click()");
    const code=await host.wait("(()=>{const v=document.querySelector('#room-code')?.textContent;return /^[A-Z0-9]{6}$/.test(v||'')?v:''})()",'party room');
    const guest=await Page.open(APP+'/r/'+code);pages.push(guest);
    await guest.wait("!!document.querySelector('#join-name')",'party join');
    await setInput(guest,'#join-name','TourB'+suffix);await guest.eval("document.querySelector('#join-go').click()");
    await host.wait("document.querySelectorAll('#players .chip').length===2",'two seats');
    await host.send('Page.bringToFront');
    await host.eval("document.querySelector('#room-settings-btn').click()");
    await host.wait("!document.querySelector('#party-start').disabled",'party setting');
    ok(await host.eval("[...document.querySelectorAll('[data-party-game]')].map(e=>e.dataset.partyGame).join(',')==='gomoku,tank,fighter'"),'party plan matches player count');
    await host.eval("document.querySelector('[data-party-game=tank]').click();document.querySelector('#party-start').click()");
    await host.wait("!document.querySelector('#party-panel').hidden && document.querySelector('.room').dataset.gameKind==='gomoku'&&!document.querySelector('#room-settings').open",'party begins without room change');
    ok(await host.eval("document.querySelectorAll('.party-stop').length===2 && document.querySelector('.party-stop.current').textContent.includes('五子棋') && !document.querySelector('#ready-strip').hidden"),'route current station and readiness displayed');
    await guest.wait("!!document.querySelector('#gm-canvas')&&!document.querySelector('#party-panel').hidden",'guest follows route');
    await host.eval("document.querySelector('#ready-toggle').click()");
    await guest.eval("document.querySelector('#ready-toggle').click()");
    await guest.wait("!!document.querySelector('[data-act=resign]')",'gomoku playing');
    await host.wait("document.querySelector('#party-scores').hidden&&!document.querySelector('#party-expand').hidden",'compact live score');
    await host.eval("document.querySelector('#party-expand').click()");
    ok(await host.eval("!document.querySelector('#party-scores').hidden"),'scoreboard is collapsible during active games');
    await guest.eval("window.confirm=()=>true;document.querySelector('[data-act=resign]').click()");
    await host.wait("document.querySelector('#party-panel').dataset.phase==='between'",'station result');
    ok(await host.eval("document.querySelector('.party-score.me strong').textContent.includes('3') && !document.querySelector('#party-countdown').hidden && getComputedStyle(document.querySelector('[data-act=rematch]')).display==='none'"),'real station score, countdown and duplicate rematch hidden');
    if(process.env.UI_SCREENSHOT_DIR){
      const {writeFile}=await import('node:fs/promises'),{join}=await import('node:path');
      const {data}=await host.send('Page.captureScreenshot',{format:'png'});await writeFile(join(process.env.UI_SCREENSHOT_DIR,'party-between.png'),Buffer.from(data,'base64'));
    }
    await host.send('Emulation.setDeviceMetricsOverride',{width:320,height:844,deviceScaleFactor:1,mobile:true});
    await sleep(100);
    ok(await host.eval("document.documentElement.scrollWidth<=document.documentElement.clientWidth+1"),'party score panel fits narrow mobile');
    await host.eval("document.querySelector('#party-next').click()");
    await host.wait("document.querySelector('.room').dataset.gameKind==='fighter'&&document.querySelector('.party-stop.current').textContent.includes('纸上擂台')",'next station');
    ok(await host.eval("location.pathname.endsWith('/"+code+"')&&document.querySelector('.party-score.me strong').textContent.includes('3')"),'station switch preserves route and score');
    await guest.wait("!!document.querySelector('.fg-canvas')",'guest follows next station');
    await host.eval("document.querySelector('#room-settings-btn').click()");
    await host.eval("window.confirm=()=>true;document.querySelector('#party-end').click()");
    await host.wait("document.querySelector('#party-panel').dataset.phase==='cancelled'",'cancel series');
    ok(await host.eval("document.querySelector('.party-score.me strong').textContent.includes('3')&&!document.querySelector('#party-start').disabled"),'completed station scores remain on cancel');
    ok(pages.every(p=>p.errors.length===0),'party pages no exceptions');
  }finally{pages.forEach(p=>p.close());}
}

async function testFighterArenasUi(){
  console.log('\n== Paper arena maps and mobility UI ==');
  const host=await Page.open(APP),pages=[host],suffix=Date.now().toString(36).slice(-5);
  try{
    await host.wait("!!document.querySelector('#name-input')",'arena lobby');
    await resetToGuest(host,'arena guest');await setInput(host,'#name-input','Move'+suffix);
    await host.eval("document.querySelector('[data-create=fighter]').click()");
    const code=await host.wait("(()=>{const v=document.querySelector('#room-code')?.textContent;return /^[A-Z0-9]{6}$/.test(v||'')?v:''})()",'arena room');
    await host.wait("!!document.querySelector('.fg-canvas')",'arena ready');
    const guest=await Page.open(APP+'/r/'+code,true);pages.push(guest);
    await guest.wait("!!document.querySelector('#join-name')",'join');
    await setInput(guest,'#join-name','Watch'+suffix);await guest.eval("document.querySelector('#join-go').click()");
    await host.wait("document.querySelectorAll('#players .chip').length===2",'two seats');
    await host.send('Page.bringToFront');
    const previews=[];
    for(const [id,title] of [['dojo','纸绘道场'],['rain','雨夜石桥'],['rooftop','风起屋顶'],['bamboo','竹林弹台']]){
      await setSelect(host,'#fg-arena',id);
      await host.wait(`document.querySelector('.fg-wrap').dataset.arena==='${id}' && document.querySelector('[data-arena-name]').textContent.includes('${title}')`,'selected '+id);
      await sleep(120);
      previews.push(await host.eval("document.querySelector('.fg-canvas').toDataURL()"));
      if(process.env.UI_SCREENSHOT_DIR){
        const {writeFile}=await import('node:fs/promises'),{join}=await import('node:path');
        const {data}=await host.send('Page.captureScreenshot',{format:'png'});
        await writeFile(join(process.env.UI_SCREENSHOT_DIR,'arena-'+id+'.png'),Buffer.from(data,'base64'));
      }
    }
    ok(new Set(previews).size===4,'four distinct canvas environments and rule labels');
    await guest.wait("document.querySelector('.fg-wrap')?.dataset.arena==='bamboo'",'remote map preview');
    ok(true,'map selection synchronizes to other client');
    await host.eval("document.querySelector('[data-fighter-start]').click()");
    await host.wait("Number(document.querySelector('.fg-wrap')?.dataset.seq)>3",'match frames');
    await host.wait("!document.querySelector('[data-key=dash]').hidden && !document.querySelector('[data-key=dodge]').hidden",'mobility buttons');
    ok(true,'new mobility buttons available');
    const until=async(fn,label,ms=4000)=>{const t=Date.now();while(Date.now()-t<ms){if(fn())return;await sleep(50);}throw Error('timeout '+label);};
    const mine=()=>guest.fighterFrames.at(-1)?.fighters[0];
    await until(()=>mine(),'first remote frame');
    const x0=mine().x;
    const tap=async code=>{await host.eval(`document.activeElement?.blur();window.dispatchEvent(new KeyboardEvent('keydown',{code:'${code}',bubbles:true}));window.dispatchEvent(new KeyboardEvent('keyup',{code:'${code}',bubbles:true}));`);};
    await tap('ShiftLeft');
    await until(()=>guest.fighterFrames.some(t=>t.fighters[0].pose==='dash'),'dash frame');
    await sleep(230);
    ok(mine().x>x0+65&&mine().dash_ready_at_ms>0,'authoritative burst movement and cooldown');
    ok(await host.eval("document.querySelector('[data-key=dash]').classList.contains('cooldown')"),'dash cooldown is visible');
    await tap('KeyW');
    await until(()=>mine().y>20,'jump on bamboo');
    await tap('KeyK');
    await until(()=>guest.fighterFrames.some(t=>t.fighters[0].pose==='air_kick'),'air kick frame');
    ok(true,'air kick is a distinct remote pose');
    await until(()=>mine().y===0&&mine().pose!=='air_kick','land',2500);
    await tap('KeyU');
    await until(()=>guest.fighterFrames.some(t=>t.fighters[0].pose==='dodge'&&t.fighters[0].evading),'dodge frame');
    ok(true,'dodge invulnerability is server-authoritative');
    await host.send('Emulation.setDeviceMetricsOverride',{width:320,height:844,deviceScaleFactor:1,mobile:true});
    await sleep(180);
    ok(await host.eval("document.documentElement.scrollWidth<=document.documentElement.clientWidth+1 && [...document.querySelectorAll('.fg-controls button')].filter(b=>!b.hidden).length===9"),'9 controls fit narrow mobile');
    await host.eval("document.querySelector('[data-key=dash]').scrollIntoView({block:'center'})");
    const pos=await host.eval("(()=>{const r=document.querySelector('[data-key=dash]').getBoundingClientRect();return{x:r.left+r.width/2,y:r.top+r.height/2}})()");
    await sleep(800);const before=mine().dash_ready_at_ms;
    await host.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[pos]});
    await sleep(80);await host.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
    await until(()=>mine().dash_ready_at_ms>before,'mobile dash');
    ok(true,'touch dash produces a new authoritative cooldown');
    ok(pages.every(p=>p.errors.length===0),'new map/mobility UI no errors');
  }finally{pages.forEach(p=>p.close());}
}

async function testFighterTeamsUi(){
  console.log('\n== Paper arena 2v2 browser ==');
  const host=await Page.open(APP),pages=[host],suffix=Date.now().toString(36).slice(-5);
  try{
    await host.wait("!!document.querySelector('#name-input')",'team lobby');
    await resetToGuest(host,'team guest');
    await setInput(host,'#name-input','RedA'+suffix);
    await host.eval("document.querySelector('[data-create=fighter]').click()");
    const code=await host.wait("(()=>{const v=document.querySelector('#room-code')?.textContent;return /^[A-Z0-9]{6}$/.test(v||'')?v:''})()",'team room');
    await host.wait("!!document.querySelector('.fg-canvas')",'arena');
    await setSelect(host,'#fg-mode','teams');
    await host.wait("!document.querySelector('.fg-team-preview').hidden",'team preview');
    ok(await host.eval("document.querySelector('.fg-paper').textContent.includes('4 名在线玩家')&&!document.querySelector('[data-fighter-start]')"),'2v2 waits for four players');
    for(let i=1;i<4;i++){
      const p=await Page.open(APP+'/r/'+code);pages.push(p);
      await p.wait("!!document.querySelector('#join-name')",'join team');
      await setInput(p,'#join-name','Team'+i+suffix);
      await p.eval("document.querySelector('#join-go').click()");
      await host.wait(`document.querySelectorAll('#players .chip').length===${i+1}`,'seats');
    }
    await host.send('Page.bringToFront');
    await setSelect(host,'#fg-team-pattern','1');
    await host.wait("document.querySelector('.fg-team-preview-side.crimson').textContent.includes('Team1')",'changed partner');
    await setSelect(host,'#fg-team-pattern','0');
    await host.wait("document.querySelector('.fg-team-preview-side.crimson').textContent.includes('Team2')",'original pairing');
    ok(await host.eval("document.querySelector('.fg-team-preview-side.indigo').textContent.includes('Team1')&&document.querySelectorAll('.fg-seat-team').length===4"),'actual teammates visible in room and preview');
    await pages[1].wait("document.querySelector('.fg-team-preview-side.crimson')?.textContent.includes('Team2')",'other client sees same teams');
    ok(true,'four clients share team allocation');
    await host.eval("document.querySelector('[data-fighter-start]').click()");
    await host.wait("Number(document.querySelector('.fg-wrap')?.dataset.seq)>2",'team combat frames');
    ok(await host.eval("!document.querySelector('.fg-teams').hidden&&document.querySelector('.fg-team.crimson [data-team-hp]').textContent==='200 / 200'&&document.querySelector('.fg-team.indigo [data-team-hp]').textContent==='200 / 200'"),'both team health bars initialized');
    ok(await host.eval("document.querySelector('.fg-card.me').classList.contains('crimson')&&document.querySelectorAll('.fg-team-card.indigo').length===2"),'team identity separate from fighter style');
    if(process.env.UI_SCREENSHOT_DIR){
      const {writeFile}=await import('node:fs/promises'),{join}=await import('node:path');
      const {data}=await host.send('Page.captureScreenshot',{format:'png'});
      await writeFile(join(process.env.UI_SCREENSHOT_DIR,'fighter-teams.png'),Buffer.from(data,'base64'));
    }
    await host.send('Emulation.setDeviceMetricsOverride',{width:320,height:844,deviceScaleFactor:1,mobile:true});
    await sleep(180);
    ok(await host.eval("document.documentElement.scrollWidth<=document.documentElement.clientWidth+1"),'2v2 HUD fits 320px');
    for(const p of [pages[1],pages[3]]){await p.eval("document.querySelector('#leave-btn').click()");await sleep(180);}
    await host.wait("document.querySelector('.fg-paper h2')?.textContent.includes('朱砂队 获胜')",'team result');
    ok(await host.eval("document.querySelector('.fg-team.indigo [data-team-hp]').textContent==='0 / 200'"),'team result keeps final remaining health');
    await setSelect(host,'#fg-mode','solo');
    await host.wait("!!document.querySelector('[data-fighter-start]:not(:disabled)')",'solo rematch');
    ok(await host.eval("document.querySelector('.fg-paper h2').textContent.includes('朱砂队 获胜')"),'previous result survives mode change');
    await host.eval("document.querySelector('[data-fighter-start]').click()");
    await host.wait("document.querySelector('.fg-overlay').hidden&&document.querySelector('.fg-teams').hidden&&document.querySelectorAll('.fg-hud .fg-card').length===2",'solo again');
    ok(true,'same room changes back to free-for-all');
    ok(pages.every(p=>p.errors.length===0),'2v2 UI has no exceptions');
  }finally{pages.forEach(p=>p.close());}
}

// A controlled localhost TCP relay delays the real WebSocket bytes of one
// browser only. Unlike a DevTools preset, RTT must confirm the added delay.
async function delayedTestRelay(){
  const net=await import('node:net'),target=new URL(APP);
  if(target.hostname!=='127.0.0.1'||target.protocol!=='http:'||target.port==='8080')throw Error('relay requires isolated localhost test server');
  let lag=0;const sockets=new Set();
  const server=net.createServer(client=>{
    const upstream=net.createConnection({host:'127.0.0.1',port:Number(target.port)});
    sockets.add(client);sockets.add(upstream);
    const bridge=(from,to)=>{
      let due=0;const timers=new Set();
      from.on('data',chunk=>{
        const now=performance.now();
        if(!lag&&!timers.size){to.write(chunk);return;}
        due=Math.max(now+lag,due+.1);
        const timer=setTimeout(()=>{timers.delete(timer);if(!to.destroyed)to.write(chunk);},Math.max(0,due-now));
        timers.add(timer);
      });
      from.on('end',()=>{setTimeout(()=>{if(!to.destroyed)to.end();},Math.max(0,due-performance.now()+1));});
      from.on('close',()=>{for(const timer of timers)clearTimeout(timer);sockets.delete(from);if(!to.destroyed)to.destroy();});
      from.on('error',()=>{if(!to.destroyed)to.destroy();});
    };
    bridge(client,upstream);bridge(upstream,client);
  });
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  return {url:'http://127.0.0.1:'+server.address().port,setDelay(ms){lag=ms;},close(){for(const s of sockets)s.destroy();server.close();}};
}

async function testPerformanceUi(){
  console.log('\n== Realtime diagnostics / latency / FPS ==');
  const relay=await delayedTestRelay(),pages=[],suffix=Date.now().toString(36).slice(-5);
  try{
    const host=await Page.open(relay.url);pages.push(host);
    await host.wait("!!document.querySelector('#name-input')",'performance lobby');
    await resetToGuest(host,'perf guest');
    await setInput(host,'#name-input','PerfH'+suffix);
    await host.eval("document.querySelector('[data-create=fighter]').click()");
    const code=await host.wait("(()=>{const v=document.querySelector('#room-code')?.textContent;return /^[A-Z0-9]{6}$/.test(v||'')?v:''})()",'perf room');
    for(let i=1;i<4;i++){
      const p=await Page.open(APP+'/r/'+code);pages.push(p);
      await p.wait("!!document.querySelector('#join-name')",'perf join');
      await setInput(p,'#join-name','Perf'+i+suffix);await p.eval("document.querySelector('#join-go').click()");
      await host.wait("document.querySelectorAll('#players .chip').length==="+(i+1),'perf seats');
    }
    const peer=pages[1];
    await host.send('Page.bringToFront');
    await host.wait("!!document.querySelector('[data-fighter-start]:not(:disabled)')",'perf start');
    await host.eval("document.querySelector('[data-fighter-start]').click()");
    await host.wait("Number(document.querySelector('.fg-wrap')?.dataset.seq)>5",'active realtime');
    ok(await host.eval("document.querySelector('#perf-panel').hidden&&!document.querySelector('#perf-toggle').checked"),'diagnostics off by default');
    const enable=async p=>{
      await p.send('Page.bringToFront');
      await p.eval("document.querySelector('#room-settings-btn').click();document.querySelector('#perf-toggle').click();document.querySelector('#settings-done').click()");
      await p.wait("!document.querySelector('#perf-panel').hidden&&document.querySelector('#perf-panel').dataset.rtt!==''",'latency metrics');
    };
    await enable(peer);
    await enable(host);
    await host.wait("Number(document.querySelector('#perf-panel').dataset.fps)>5 && Number(document.querySelector('#perf-panel').dataset.tick)>10 && Number(document.querySelector('#perf-panel').dataset.delay)>=45",'real sampled foreground FPS, server Tick and interpolation',10000);
    const metrics=p=>p.eval("(()=>{const d=document.querySelector('#perf-panel').dataset,val=k=>d[k]===''?null:Number(d[k]);return {rtt:val('rtt'),fps:val('fps'),tick:val('tick'),sync:val('sync'),delay:val('delay'),frame:document.querySelector('[data-perf=frames]').textContent}})()");
    const before=await metrics(host);
    ok(before.rtt>=0&&before.fps>5&&before.tick>48&&before.sync>=25&&before.sync<=35&&before.delay<=180,'60Hz simulation and 30Hz network metrics in real match');
    console.log('UNTHROTTLED '+JSON.stringify(before));
    relay.setDelay(90);
    await host.wait("Number(document.querySelector('#perf-panel').dataset.rtt)>"+(before.rtt+100),'real delayed websocket RTT',9000);
    const throttled=await metrics(host);
    await peer.wait("document.querySelector('#perf-panel').dataset.rtt!==''",'healthy peer sample');
    const healthy=await metrics(peer);
    console.log('THROTTLED '+JSON.stringify({host:throttled,peer:healthy}));
    ok(Number.isFinite(healthy.rtt)&&throttled.rtt>healthy.rtt+60&&throttled.tick>20,'one delayed WebSocket does not slow server tick or healthy peer');
    relay.setDelay(0);
    await peer.send('Page.bringToFront');
    await peer.wait("Number(document.querySelector('#perf-panel').dataset.fps)>5&&Number(document.querySelector('#perf-panel').dataset.delay)>=45&&Number(document.querySelector('#perf-panel').dataset.delay)<150",'fresh foreground timing after background pause',10000);
    ok(true,'background scheduler delay is not carried into visible interpolation');
    await host.send('Page.bringToFront');
    await host.send('Emulation.setDeviceMetricsOverride',{width:320,height:844,deviceScaleFactor:1,mobile:true});
    await sleep(100);
    ok(await host.eval("document.documentElement.scrollWidth<=document.documentElement.clientWidth+1"),'performance panel fits 320px');
    await host.eval("document.querySelector('#room-settings-btn').click()");
    await host.wait("document.querySelector('[data-perf=fps]').textContent==='暂停'",'modal pauses game rendering');
    ok(true,'FPS reports intentional rendering pause, not a performance problem');
    await host.eval("document.querySelector('#perf-toggle').click();document.querySelector('#settings-done').click()");
    ok(await host.eval("document.querySelector('#perf-panel').hidden&&localStorage.getItem('party.performance-panel')==='0'"),'performance panel can be disabled');
    ok(pages.every(p=>p.errors.length===0),'no JavaScript exceptions');
  }finally{for(const p of pages)p.close();relay.close();}
}

async function testGameConfigUi(){
  console.log('\n== Rust-generated game catalog and rules ==');
  const host=await Page.open(APP),suffix=Date.now().toString(36).slice(-5);let guest;
  try {
    await host.wait("!!document.querySelector('#name-input')",'catalog lobby');
    await resetToGuest(host,'catalog guest');
    const catalog=await host.eval(`(async()=>{
      const {GAME_CONFIG}=await import('/js/game-config.generated.js');
      const {validateWire}=await import('/js/wire-contract.js');
      const caps=await fetch('/api/capabilities').then(r=>r.json());
      return {
        cards:GAME_CONFIG.games.every(g=>{const b=document.querySelector('[data-create='+g.kind+']');return !!b&&b.querySelector('strong').textContent===g.title&&b.textContent.includes(g.description)}),
        filters:[...document.querySelector('#room-filter').options].slice(1).map(o=>o.value).join(',')===GAME_CONFIG.games.map(g=>g.kind).join(','),
        runtime:validateWire('ServerCapabilities',caps,{strict:true})===null&&caps.catalog_version===GAME_CONFIG.version&&GAME_CONFIG.games.every(g=>caps.game_versions.some(v=>v.game===g.kind&&v.rules_version===g.rules_version))
      };
    })()`);
    ok(catalog.cards,'all lobby cards render from generated metadata');
    ok(catalog.filters,'filter options match Rust game list');
    ok(catalog.runtime,'running backend capability versions match generated catalog');
    ok(await host.eval("document.querySelector('#home-total').value==='600'&&document.querySelector('#home-move').value==='30'"),'default create time from Rust');
    await setSelect(host,'#home-total','900');
    await setSelect(host,'#home-move','60');
    await setInput(host,'#name-input','CatalogH'+suffix);
    await host.eval("document.querySelector('#home-wait-ready').checked=true;document.querySelector('[data-create=gomoku]').click()");
    const code=await host.wait("(()=>{const t=document.querySelector('#room-code')?.textContent;return /^[A-Z0-9]{6}$/.test(t||'')?t:''})()",'catalog room');
    guest=await Page.open(APP+'/r/'+code);
    await guest.wait("!!document.querySelector('#join-name')",'catalog guest joins');
    await setInput(guest,'#join-name','CatalogG'+suffix);
    await guest.eval("document.querySelector('#join-go').click()");
    await host.wait("document.querySelectorAll('#players .chip').length===2",'two player seats');
    await host.send('Page.bringToFront');
    await host.eval("document.querySelector('#room-settings-btn').click()");
    await host.wait("document.querySelector('#room-settings').open&&document.querySelector('#gm-set-total')?.value==='900'&&document.querySelector('#gm-set-move')?.value==='60'",'create time applied');
    ok(true,'create time chosen with generated options reaches server');
    const field=async(id,value,label)=>{
      const selector='#'+id;
      await host.wait("!!document.querySelector("+JSON.stringify(selector)+")",'field '+id);
      await setSelect(host,selector,value);
      await host.wait("document.querySelector("+JSON.stringify(selector)+")?.value==="+JSON.stringify(value),'server echoed '+id);
      await guest.wait("document.querySelector('label[for="+id+"]')?.parentElement.querySelector('.setting-value')?.textContent==="+JSON.stringify(label),'guest sees read-only '+id);
      ok(true,id+' updates host and read-only guest');
    };
    const switchTo=async kind=>{
      await setSelect(host,'#switch-game',kind);
      await host.eval("document.querySelector('#switch-game-btn').click()");
      await host.wait("document.querySelector('.room').dataset.gameKind==="+JSON.stringify(kind),'switch '+kind);
      await guest.wait("document.querySelector('.room').dataset.gameKind==="+JSON.stringify(kind),'guest switch '+kind);
    };
    await field('gm-set-total','300','5 分钟');
    await field('gm-set-move','15','15 秒');
    ok(await host.eval("document.querySelector('#gm-set-total').value==='300'"),'grouped time action preserves other value');
    await switchTo('draw_guess');
    await field('dg-mode','loose','宽松（包含答案也算）');
    await field('dg-rounds','5','5 轮');
    await field('dg-level','hard','进阶（三字 / 四字）');
    await switchTo('tank');
    await field('tk-mode','kills','先到 N 杀（无限重生）');
    await field('tk-kills','10','先到 10 杀');
    await field('tk-map','2','地图 2');
    ok(await host.eval("document.querySelector('#tk-kills').value==='10'&&document.querySelector('#tk-mode').value==='kills'"),'tank grouped action preserves mode and target');
    await field('tk-mode','elimination','每人 3 条命淘汰');
    await host.wait("!document.querySelector('#tk-kills')",'hide kill target');
    ok(true,'conditional setting hides when mode changes');
    await switchTo('undercover');
    await field('uc-vote-mode','blind','盲投（全部投完再亮票）');
    await field('uc-runoff-mode','on','一次加赛（15 秒）');
    await switchTo('fighter');
    await field('fg-mode','teams','2v2 组队（4 人）');
    await field('fg-team-pattern','2','P1 + P4 对 P2 + P3');
    await field('fg-arena','rooftop','风起屋顶 · 空中受到横风影响，每 6 秒换向');
    await field('fg-secs','60','1 分钟');
    ok(await host.eval("document.querySelector('#fg-team-pattern').value==='2'&&document.querySelector('#fg-mode').value==='teams'"),'fighter grouped fields preserved');
    await field('fg-mode','solo','自由乱斗（2–4 人）');
    await host.wait("!document.querySelector('#fg-team-pattern')",'hide team pattern');
    ok(host.errors.length===0&&guest.errors.length===0,'configuration flow has no JS exceptions');
  } finally { host.close();guest?.close(); }
}

async function testLegacyFighterGuard(){
  console.log('\n== Legacy runtime / new frontend mismatch ==');
  const page=await Page.open(APP);
  try{
    await page.wait("!!document.querySelector('#name-input')",'legacy lobby');
    await resetToGuest(page,'legacy guest');
    await setInput(page,'#name-input','Legacy'+Date.now().toString(36).slice(-5));
    await page.eval("window.__createMsgs=[];const send=WebSocket.prototype.send;WebSocket.prototype.send=function(s){try{const m=JSON.parse(s);if(m.type==='create')__createMsgs.push(m.game)}catch{}return send.call(this,s)}");
    await page.eval("document.querySelector('[data-create=fighter]').click()");
    await page.wait("document.querySelector('#home-err').textContent.includes('服务端版本过旧')",'explicit legacy runtime warning');
    ok(await page.eval("!__createMsgs.includes('fighter') && !!document.querySelector('#name-input')"),'unsupported fighter never sent to old server');
    await page.eval("document.querySelector('[data-create=gomoku]').click()");
    await page.wait("!!document.querySelector('#gm-canvas')",'legacy Gomoku still usable');
    ok(true,'older supported game still opens');
  }finally{page.close();}
}

try {
  if(process.env.UI_PERFORMANCE_ONLY==='1'){await testPerformanceUi();console.log('Performance UI checks passed: '+passed);process.exit(0);}
  if(process.env.UI_GAME_CONFIG_ONLY==='1'){await testGameConfigUi();console.log('Game config UI checks passed: '+passed);process.exit(0);}
  if(process.env.UI_LEGACY_FIGHTER_ONLY==='1'){await testLegacyFighterGuard();console.log('Legacy runtime checks passed: '+passed);process.exit(0);}
  if(process.env.UI_RUNTIME_ONLY==='1'){
    await testTankUi();
    await testFighterUi();
    await testSwitchGameUi();
    await testDialogScrollPerf();
    await testPartyUi();
    console.log('Game runtime browser checks passed: '+passed);process.exit(0);
  }
  if(process.env.UI_PARTY_ONLY==='1'){await testPartyUi(); console.log('Party UI checks passed: '+passed);process.exit(0);}
  if(process.env.UI_FIGHTER_ARENA_ONLY==='1'){await testFighterArenasUi();console.log('Fighter arena UI checks passed: '+passed);process.exit(0);}
  if(process.env.UI_FIGHTER_TEAM_ONLY==='1'){await testFighterTeamsUi();console.log('Fighter teams UI checks passed: '+passed);process.exit(0);}
  if(process.env.UI_FIGHTER_ONLY==='1'){await testFighterUi();console.log('Fighter UI checks passed: '+passed);process.exit(0);}
  if(process.env.UI_ARCHIVE_AUDIT_ONLY==='1'){await testArchiveScrollAudit();console.log('Archive scroll checks passed: '+passed);process.exit(0);}
  if(process.env.UI_SCROLL_ONLY==='1'){await testDialogScrollPerf();console.log('Dialog scroll checks passed: '+passed);process.exit(0);}
  if(process.env.UI_LOW_TIME_ONLY==='1'){await testLowTimeAcrossGames();console.log('Low time UI checks passed: '+passed);process.exit(0);}
  if(process.env.UI_TURN_ONLY==='1'){await testTurnReminderUi();console.log('Turn reminder UI checks passed: '+passed);process.exit(0);}
  if(process.env.UI_TYPES_ONLY==='1'){
    await testRoomsUi();
    await testAccountPinUi();
    await testSwitchGameUi();
    await testSeatCards();
    await testTankRulesUi();
    await testUserPointsUi();
    console.log('Typed controller flow checks passed: '+passed);process.exit(0);
  }
  if(process.env.UI_CONTROLLERS_ONLY==='1'){
    await testRoomsUi();
    await testAccountPinUi();
    await testSwitchGameUi();
    await testUserPointsUi();
    console.log('Controller flow checks passed: '+passed);process.exit(0);
  }
  if(process.env.UI_SEATS_ONLY==='1'){await testSeatCards();console.log('Seat UI checks passed: '+passed);process.exit(0);}
  await testSeatCards();
  await testAccountPinUi();
  if(process.env.UI_PIN_ONLY==='1'){console.log('PIN UI checks passed: '+passed);process.exit(0);}
  await testRoomManagementUi();
  if (process.env.UI_MANAGEMENT_ONLY === '1') {
    console.log('Management UI checks passed: ' + passed);
    process.exit(0);
  }
  await testSwitchGameUi();
  if (process.env.UI_SWITCH_ONLY === '1') {
    console.log('Switch UI checks passed: ' + passed);
    process.exit(0);
  }
  await testPlayerReadyUi();
  if (process.env.UI_READY_ONLY === '1') {
    console.log(`\nPlayer ready UI checks passed: ${passed}`);
    process.exit(0);
  }
  await testLobbyResponsive();
  if (process.env.UI_ROOM_THEME_ONLY === '1') {
    await testTabletopRooms();
    console.log(`\nRoom theme checks passed: ${passed}`);
    process.exit(0);
  }
  if (process.env.UI_LOBBY_ONLY === '1') {
    console.log(`\nLobby checks passed: ${passed}`);
    process.exit(0);
  }
  await testDialogScrollPerf();
  await testLowTimeAcrossGames();
  await testTurnReminderUi();
  await testTabletopRooms();
  await testGomokuUi();
  await testDrawGuessUi();
  await testRoomsUi();
  await testTankUi();
  await testUserPointsUi();
  await testKickOtherTabUi();
  await testTankRulesUi();
  await testDrawGuessSaveUi();
  await testUndercoverUi();
  await testFighterUi();
  await testFighterTeamsUi();
  await testFighterArenasUi();
  await testPartyUi();
  console.log(`\n浏览器端到端全部通过（${passed} 项断言）`);
  process.exit(0);
} catch (e) {
  console.error('\nUI 测试失败:', e.message);
  process.exit(1);
}
