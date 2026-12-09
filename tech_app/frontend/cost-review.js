/* 【CPQ 定制 · 本文件不来自 process_drawing，同步上游时保留】
 *
 * 4 成本测算 —— 报价人员的步骤。
 *
 * 分工：工艺经理在 2.1 图纸解析与 3 组装与整合出工艺、参数与用量，3 组装与整合的结束点「确认工艺并发送至报价人员做
 * 成本测算」把项目交过来；报价人员在这里逐个零件 + 整机算成本、汇总，然后选三个去向：
 * 写入数据库 / 回传销售经理继续报价 / 提交工艺经理确认。
 *
 * 两条要一直记着的口径：
 *   · **本步不联网**。只用企业成本库里已有的物料价、费率、系数，加模型的工程经验。
 *     库里没有的写进待确认让报价人员去询价 —— 一个"网上搜来的"单价，报价那头没法追溯。
 *   · **对外用整机成本，不是零件之和**。整机成本的材料项就是逐个零件引过来的，
 *     两者相加会把零件成本算两遍。界面上两个数都给，但送出去的只有整机那个。
 */
let crPid = TechProjectContext.bind().project;
// 统一工作台从待办点进来时 URL 上带着来源 task_id / tech_task：完成正式去向时原样带回，
// 由后端把原来那条已领取的报价人员待办关闭（cpq_wf.complete_claimed_task，幂等）。
const crTaskId = new URLSearchParams(location.search).get('task_id')
  || new URLSearchParams(location.search).get('tech_task') || '';
// 待办恢复通道要带当前账号令牌：/wf/task 按账号裁剪任务可见性，归属仍由服务端判定。
const crToken = () => localStorage.getItem('authToken') || localStorage.getItem('cad_engine_token') || '';
const CR_TABS = { parts: '零件成本', assembly: '组装成本', total: '汇总' };
const CR_COST_LABEL = { material: '材料', labor: '人工', overhead: '制造费用', machining: '加工费用' };

let crData = null;
let crTab = 'parts';
const crViewParam = new URLSearchParams(location.search).get('view');
const crRequestedView = ['parts', 'assembly', 'total'].includes(crViewParam) ? crViewParam : '';
let crBusy = false;
// deferred 长任务（runCostReview / costStep）自己的并发闸门：启动即回执，
// 后台链路没结束前不允许再排一条。
let crDeferredBusy = false;
/* 4 成本测算是报价人员的步骤。别人（工艺经理、销售）能打开这一页看数，但不能算、不能发。
   后端才是权威（main.py 的 COST_ROLES），这里只是提前说清楚 —— 否则要等点下去
   才收到 403，还容易被读成"系统坏了"。取不到身份时不拦：让后端去判。 */
let crUser = null;
/* 角色码有两套口径：CPQ 登录态（window.cpqAuth → /auth/me，见 cpq_auth.ROLES）给的是
   CPQ 口径 finance_mgr / process_mgr / sales_mgr；技术工艺内部则是 finance_manager /
   process_manager（cpq_sso.ROLE_MAP 映射过来）。只认其中一套就会出现「显示身份是
   报价人员、却被判成只读」——真报价人员点「回传销售经理继续报价」被前端挡下就是这个 bug。 */
const CR_COST_ROLES = ['finance_manager', 'finance_mgr', 'admin'];
const crRoleCode = () => String((crUser && (crUser.role_code || crUser.role)) || '');
/* 服务端按技术工艺角色算好的能力位（main.py 的 sso.can_cost）才是权威：
   登录态的原始角色码只是第二信源，两者不能互相否决。还没核对完（enabled/checked
   未就绪）时返回 null，交给下面的角色码白名单。 */
const crCostCapability = () => {
  const sso = window.CpqSso;
  if (!sso || typeof sso.state !== 'function') return null;
  const state = sso.state() || {};
  if (!state.enabled || !state.checked) return null;
  return Boolean(state.canCost);
};
const crReadOnly = () => {
  const capability = crCostCapability();
  if (capability !== null) return !capability;
  return Boolean(crRoleCode()) && !CR_COST_ROLES.includes(crRoleCode());
};
const crReadOnlyWhy = () =>
  `4 成本测算是报价人员的步骤；当前登录的是「${crUser && crUser.role_name || '其他角色'}」，`
  + '这一页只能查看。请用报价人员账号登录后测算。';

const $cr = id => document.getElementById(id);
const crUrl = (suffix = '') => `/api/projects/${encodeURIComponent(crPid)}/cost-review${suffix}`;
const crAttr = value => esc(value).replace(/"/g, '&quot;');
const crMoney = value => value == null ? '—'
  : Number(value).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const crSleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/* --------------------------------------------------------------- 对话区 */
/* 与 3 组装与整合同款：一次用户触发 = 一个 turn 容器（display:contents，视觉顺序不变），
   容器里先放用户气泡，紧随其后的执行卡 / 说明也落进来，成对顺序稳定。 */
let costTurn = null;
let crBridgeTurn = null;
let crBridgeSequence = 0;
function crEmbeddedChat() {
  return window.parent !== window && Boolean(window.TechBoardRuntime?.publish);
}
function crBridgeProgress(name, extra) {
  if (!crEmbeddedChat() || !crBridgeTurn) return;
  const detail = Object.assign({}, crBridgeTurn, extra || {});
  detail.taskId = crBridgeTurn.taskId;
  detail.prompt = crBridgeTurn.prompt;
  detail.log = Array.from(new Set([...(crBridgeTurn.log || []), ...(extra?.log || [])]));
  crBridgeTurn = detail;
  try {
    window.TechBoardRuntime.publish(name, detail.action || 'costStep', detail);
  } catch { /* 会话桥断开不能阻止成本业务请求，也不能把 busy 留在进行中。 */ }
}
function crAppend(html) {
  $cr('crEmpty')?.remove();
  const node = document.createElement('div');
  node.innerHTML = html;
  const element = node.firstElementChild;
  const host = (!crReplaying && costTurn) ? costTurn : $cr('crTinner');
  host.append(element);
  $cr('crThread').scrollTop = $cr('crThread').scrollHeight;
  return element;
}

function crSay(text) {
  if (crEmbeddedChat() && crBridgeTurn && !crReplaying) {
    crBridgeProgress('task-progress', { log: [String(text)] });
    return;
  }
  crAppend(`<div class="oc-amsg" data-agent-card="" data-status="completed">
    <div class="oc-abody" data-agent-role="body"><div class="oc-atxt">${esc(text)}</div></div></div>`);
  crPersistNote(text);
}

/* 用户气泡原语：本页所有「用户点按钮 → 会话区出卡」的入口都先经过它，返回可见气泡节点，
   后续生成的执行卡就长在同一个 turn 容器里。 */
function crUserSay(text) {
  if (crEmbeddedChat() && !crReplaying) {
    crBridgeTurn = { taskId: `cost-turn:${crPid}:${Date.now()}:${++crBridgeSequence}`,
      label: String(text || ''), status: 'running', log: [] };
    crBridgeTurn.prompt = String(text || '');
    crBridgeProgress('task-progress');
    return null;
  }
  $cr('crEmpty')?.remove();
  const turn = document.createElement('div');
  turn.className = 'oc-turn';
  turn.setAttribute('data-agent-card', '');
  turn.setAttribute('data-status', 'completed');
  const bubble = document.createElement('div');
  bubble.className = 'oc-ubub';
  bubble.textContent = String(text == null ? '' : text);
  turn.append(bubble);
  $cr('crTinner').append(turn);
  $cr('crThread').scrollTop = $cr('crThread').scrollHeight;
  costTurn = turn;
  crPersistNote(text);
  return bubble;
}

/* --------------------------------------------- 会话时间线（项目级，按顺序持久化）
   过程文字既写本地线程（可见效果不变），也以 session-note / source=board 落库；重进项目
   或重载 iframe 后用 GET /agent/events 取回本阶段那几条回放进 #crTinner。排序 / 去重
   复用父壳同一份 tech-session-timeline.js，两个出口不各写一套顺序规则。 */
let crReplaying = false;
function crPersistNote(text) {
  const value = String(text || '').trim();
  if (!value || crReplaying || !crPid || crEmbeddedChat()) return;
  Promise.resolve()
    .then(() => api(`/api/projects/${encodeURIComponent(crPid)}/agent/event`, {
      method: 'POST',
      body: JSON.stringify({ kind: 'session-note', source: 'board', stage: 'cost',
        text: value, key: `cost:${value}` }),
    }))
    .catch(() => { /* 落库失败不影响本地可见性 */ });
}
function crReplayTimeline() {
  if (!crPid) return Promise.resolve();
  return Promise.resolve()
    .then(() => api(`/api/projects/${encodeURIComponent(crPid)}/agent/events?stage=cost&source=board`))
    .then((payload) => {
      const rows = (window.TechSessionTimeline && window.TechSessionTimeline.forStage)
        ? window.TechSessionTimeline.forStage({ stage: 'cost', events: (payload && payload.events) || [] })
        : [];
      crReplaying = true;
      try { rows.forEach(row => { if (row && row.text) crSay(String(row.text)); }); }
      finally { crReplaying = false; }
    })
    .catch(() => { /* 时间线读不到不影响本轮渲染 */ });
}

function crCard(title) {
  // 与 2.1 的 Agent 回复是同一张卡、同一个状态 chip：不再有第二套过程卡样式。
  const card = crAppend(`<div class="oc-amsg" data-agent-card="" data-status="running">
    <div class="oc-abody" data-agent-role="body"><div class="oc-alabel" data-agent-role="header">`
      + `<span data-agent-role="identity">成本测算</span>`
      + `<span class="oc-alabel-sub" data-agent-role="title">${esc(title)}</span>`
      + `<span class="oc-alabel-state is-running" data-agent-role="status">◌ 运行中</span></div>
      <div class="oc-process-steps" data-agent-role="tools"></div></div></div>`);
  const steps = card.querySelector('.oc-process-steps');
  const ROLE_ITEM = 'tool-item';
  const ROLE_TITLE = 'tool-title';
  const ROLE_ICON = 'tool-state-icon';
  const ROLE_TOGGLE = 'tool-toggle';
  const ROLE_DETAIL = 'tool-detail';
  // 过程行：一条业务过程 = 一个 Tool Item（[data-agent-role="tool-item"]）；行首状态图标
  // + 原句标题，产品侧结果行折进它所属标题行的折叠区（默认收起，点标题行展开），
  // 不再与父项平级。命中 / 未命中 / 按新制的颜色落在结论行自己的文字上（父行只带标记）。
  const STEP_TONE = (text) => (/命中/.test(text) ? 'hit'
    : (/无同类件|按新制/.test(text) ? 'miss' : ''));
  // 折叠区只认自己这一层的直接子节点。
  const detailBoxOf = (row) => {
    const kids = (row && row.children) || [];
    for (let i = 0; i < kids.length; i += 1) {
      const kid = kids[i];
      if (kid.getAttribute && kid.getAttribute('data-agent-role') === ROLE_DETAIL) return kid;
    }
    return null;
  };
  const toggleDetail = (toggle, row) => {
    if (!toggle || !row) return false;
    const box = detailBoxOf(row);
    if (!box) return false;
    const next = toggle.getAttribute('aria-expanded') !== 'true';
    toggle.setAttribute('aria-expanded', next ? 'true' : 'false');
    box.hidden = !next;
    if (next) {
      if (box.removeAttribute) box.removeAttribute('hidden');
      box.setAttribute('aria-hidden', 'false');
    } else {
      box.setAttribute('hidden', '');
      box.setAttribute('aria-hidden', 'true');
    }
    return next;
  };
  // 标题行本身就是展开开关：原句搬进可点节点，aria 与键盘语义都挂在它身上。
  const wireToggle = (row) => {
    const title = row.querySelector(`[data-agent-role="${ROLE_TITLE}"]`);
    if (!title || title.__ocToggle) return null;
    const toggle = document.createElement('span');
    toggle.className = 'oc-process-toggle';
    toggle.setAttribute('data-agent-role', ROLE_TOGGLE);
    toggle.setAttribute('role', 'button');
    toggle.setAttribute('tabindex', '0');
    toggle.setAttribute('aria-expanded', 'false');
    toggle.textContent = String(title.textContent || '');
    toggle.addEventListener('click', () => toggleDetail(toggle, row));
    toggle.addEventListener('keydown', (event) => {
      const key = String((event && event.key) || '');
      if (key !== 'Enter' && key !== ' ' && key !== 'Spacebar') return;
      if (event && typeof event.preventDefault === 'function') event.preventDefault();
      toggleDetail(toggle, row);
    });
    title.textContent = '';
    title.append(toggle);
    title.__ocToggle = toggle;
    return toggle;
  };
  // 有内容可展开的行才有折叠区：折叠区与标题行开关成对出现，不造空折叠。
  const toolDetailBox = (row) => {
    let box = detailBoxOf(row);
    if (box) return box;
    wireToggle(row);
    box = document.createElement('div');
    box.className = 'oc-process-body';
    box.setAttribute('data-agent-role', ROLE_DETAIL);
    box.hidden = true;
    box.setAttribute('hidden', '');
    box.setAttribute('aria-hidden', 'true');
    row.append(box);
    return box;
  };
  const foldUnder = (parent, row, tone) => {
    toolDetailBox(parent).append(row);
    if (tone && parent.classList && parent.classList.add) parent.classList.add(`has-${tone}`);
  };
  // 状态展示行（统计 / 覆盖率 / 汇总陈述，## 142 §C）：只认这四类**封闭句式**，
  // 任务步骤行（检索工艺库 / 查询条件 / 命中 … / 正在调用模型…）一律不沾边。
  const INFO_SENTENCE = (value) => {
    const line = String(value == null ? '' : value).trim();
    if (!line) return false;
    if (/^共\s*\d+\s*(道|个|条|项|处|种)/.test(line)) return true;
    if (/^参数\s*\d+\s*条[、,，]\s*连接\s*\d+\s*处[、,，]\s*BOM\s*\d+\s*行/i.test(line)) return true;
    if (/已给出（必填\s*\d+\s*\/\s*\d+）/.test(line)) return true;
    if (/仍缺[:：]/.test(line)) return true;
    return false;
  };
  // 卡片是否已经收尾：只有收尾之后才把"没有显式状态"的行直接画成 ✓（## 142 §A）。
  let settled = false;
  const rowFor = (text, tone) => {
    // 行类型与终态（## 142 §A/§C）：状态展示行 · / info；卡片还在跑时其余行一律 ○，
    // 收尾之后才 ✓。以前这里把每一行硬编码成 completed + ✓，所以卡片还在跑就已经满屏 ✓，
    // done() 里的收尾翻转因此是死代码。
    const info = INFO_SENTENCE(text);
    const row = document.createElement('div');
    row.className = `oc-process-step${tone ? ` ${tone}` : ''}`;
    row.setAttribute('data-agent-role', ROLE_ITEM);
    row.setAttribute('data-state', info ? 'info' : settled ? 'completed' : 'running');
    const dot = document.createElement('span');
    dot.className = 'oc-process-dot';
    dot.setAttribute('data-agent-role', ROLE_ICON);
    dot.textContent = info ? '·' : settled ? '✓' : '○';
    const label = document.createElement('span');
    label.className = 'oc-process-text';
    label.setAttribute('data-agent-role', ROLE_TITLE);
    label.textContent = text;
    row.append(dot, label);
    return row;
  };
  const lastRow = () => (steps.children.length ? steps.children[steps.children.length - 1] : null);
  const seen = new Set();
  return {
    log(lines) {
      crBridgeProgress('task-progress', { label: title, log: lines.map(String) });
      for (const line of lines) {
        if (seen.has(line)) continue;
        seen.add(line);
        const raw = String(line);
        // 后端用前导 2+ 空格 / ↳ / · 表示「这条是上一条的结果或依据」：折进上一条的
        // 折叠区；已经开了折叠区的业务过程，后续普通行也继续归它，不另起顶层行。
        const sub = /^\s{2,}/.test(raw) || /^[\s]*[↳·]/.test(raw);
        const text = raw.replace(/^[\s]*[↳·]?\s*/, '').trim();
        const tone = STEP_TONE(text);
        const row = rowFor(text, tone);
        const parent = lastRow();
        if (sub && parent) { foldUnder(parent, row, tone); continue; }
        if (!sub && parent && detailBoxOf(parent)) { foldUnder(parent, row, tone); continue; }
        steps.append(row);
      }
      $cr('crThread').scrollTop = $cr('crThread').scrollHeight;
    },
    done(ok, message) {
      const bridgeStatus = ok === 'interrupted' ? 'interrupted'
        : ok === 'partial' ? 'partial' : ok ? 'succeeded' : 'failed';
      crBridgeProgress(bridgeStatus === 'failed' ? 'task-failed'
        : bridgeStatus === 'partial' ? 'task-partial'
        : bridgeStatus === 'succeeded' ? 'task-completed' : 'task-progress',
        { label: title, status: bridgeStatus, error: message || '' });
      const state = card.querySelector('.oc-alabel-state');
      // 中断沿用进行中的蓝色 chip：同一张卡、同一个 chip 就地翻转，不新增第二行。
      const interrupted = ok === 'interrupted';
      card.setAttribute('data-status', bridgeStatus === 'succeeded' ? 'completed' : bridgeStatus);
      state.className = `oc-alabel-state ${interrupted ? 'is-interrupted' : ok ? 'is-succeeded' : 'is-failed'}`;
      state.textContent = interrupted ? '⏸ 中断' : ok === 'partial' ? '部分完成' : ok ? '✓ 已完成' : '⚠ 失败';
      settled = true;
      // 卡片收尾：仍是「进行中」的过程行（含折叠区里的结果行）一次性收成完成 ✓，
      // 界面上不再留圆圈。
      if (!interrupted && ok) {
        steps.querySelectorAll('[data-agent-role="tool-item"][data-state="running"]').forEach((row) => {
          row.setAttribute('data-state', 'completed');
          const icon = row.querySelector('[data-agent-role="tool-state-icon"]');
          if (icon) icon.textContent = '✓';
        });
      }
      if (message) this.log([`  ${message}`]);
    },
  };
}

function crStatus(message, error = false) {
  const box = $cr('crStatus');
  box.textContent = message || '';
  box.classList.toggle('error', Boolean(error));
  // 与本地显示的同一段文字原样上报；独立打开（无运行时）时不通信。
  const runtime = window.TechBoardRuntime;
  if (runtime && typeof runtime.publishStatus === 'function') runtime.publishStatus(message || '', error ? 'error' : 'info');
}

function crToast(message, error = false) {
  const node = document.createElement('div');
  node.className = `ai-toast${error ? ' error' : ''}`;
  node.textContent = message;
  document.body.appendChild(node);
  setTimeout(() => node.remove(), error ? 4200 : 2400);
}

/* 关键失败必须留在页面上（批次 9 §7.5）：toast 只留给成功提示与安静失败。
   code 决定文案与影响（task-failed / interrupted / handoff_failed…），trace_id 是
   这次调用的错误追踪 ID，用户报障时与线上日志逐字对得上。 */
function crShowFailure(code, message, traceId) {
  if (window.TechFailure && typeof window.TechFailure.show === 'function') {
    window.TechFailure.show({ code: code, message: message, stage: '4 成本测算',
                              trace_id: traceId || '' });
    return true;
  }
  return false;
}

/* --------------------------------------------------------------- 任务轮询 */
/** 长任务进度经统一看板协议上报父壳：左侧进度卡按 taskId 去重、日志增量追加。 */
function crPublishTask(name, extra) {
  const runtime = window.TechBoardRuntime;
  if (!runtime || typeof runtime.publish !== 'function') return;
  try {
    const action=extra?.action || 'costStep';
    if (crEmbeddedChat() && crBridgeTurn) {
      const status = extra?.status || ({ 'task-completed': 'succeeded', 'task-failed': 'failed',
        'task-partial': 'partial' })[name] || crBridgeTurn.status;
      crBridgeProgress(name, Object.assign({ action, status }, extra || {}));
      crRememberSettle(name, action, extra);
      return;
    }
    runtime.publish(name, action, Object.assign({ action: action }, extra || {}));
    crRememberSettle(name, action, extra);
  } catch { /* 进度上报失败不影响业务本身 */ }
}

// 最近一次收尾事件：长任务包装器据此决定要不要补一条属于本动作名的 task-completed，
// 已经发过同样事件时不再重复，失败时把真实原因原样带过去。
let crLastSettle = null;
function crRememberSettle(name, subject, extra) {
  if (name !== 'task-completed' && name !== 'task-failed' && name !== 'task-partial') return;
  crLastSettle = { event: name, subject: subject,
                   message: (extra && (extra.error || extra.message)) || '' };
}

// 长任务（deferred）在后台真正结束时由本页自报收尾：主体必须是本动作名，
// 失败必须带真实错误文本（父壳拿来显示，不再只报「超时未响应」）。
function crSettleTask(event, action, extra) {
  try {
    crPublishTask(event, Object.assign({ action: action }, extra || {}));
  } catch (error) { /* 独立打开无运行时 */ }
  crRememberSettle(event, action, extra);
}

// 既有实现（crRunPart / crRunAssembly）已经就同一动作发过同一收尾事件时不再补发。
function crSettleIfNeeded(event, action, extra) {
  if (crLastSettle && crLastSettle.event === event && crLastSettle.subject === action) return;
  crSettleTask(event, action, extra);
}

// 后台链路放在注册表外：动作条目只启动它并秒级回执（deferred），逐件 + 整机
// 测算跑完后再由这里推 task-completed / task-failed。
async function crRunAllInBackground() {
  try {
    await crRunAll();
    if (crLastSettle && crLastSettle.event === 'task-failed') {
      crSettleTask('task-failed', 'runCostReview',
        { message: crLastSettle.message || '成本测算未完成，请查看右侧看板提示。' });
    } else if (crLastSettle && crLastSettle.event === 'task-partial') {
      // 部分完成不是失败：照实上报，父壳据此出「部分完成 + 仅重试失败项」的卡。
      crSettleTask('task-partial', 'runCostReview',
        { message: crLastSettle.message || '部分零件没算出成本，可点「仅重试失败项」。' });
    } else {
      crSettleIfNeeded('task-completed', 'runCostReview');
    }
  } catch (error) {
    crSettleTask('task-failed', 'runCostReview',
      { message: (error && error.message) || '成本测算失败，请查看右侧看板提示。' });
  } finally {
    crDeferredBusy = false;
    window.TechBoardRuntime.updateActionState('runCostReview', { busy: false });
  }
}

// 单个环节（零件 / 组装 / 全量）的后台链路，同上：只启动，跑完自报。
async function crCostStepInBackground(work) {
  try {
    const result = await work();
    const failed = (result && result.ok === false)
      || Boolean(crLastSettle && crLastSettle.event === 'task-failed');
    if (failed) {
      const message = (crLastSettle && crLastSettle.message)
        || (result && result.error && result.error.message)
        || '成本测算未完成，请查看右侧看板提示。';
      crSettleIfNeeded('task-failed', 'costStep', { message: message });
    } else if (crLastSettle && crLastSettle.event === 'task-partial') {
      // 部分完成是终态，不是"没说完整，补一条成功"：照实上报，父壳据此出
      // 「部分完成 + 仅重试失败项」的卡。
      crSettleIfNeeded('task-partial', 'costStep',
        { message: crLastSettle.message || '部分零件没算出成本，可点「仅重试失败项」。' });
    } else {
      crSettleIfNeeded('task-completed', 'costStep');
    }
  } catch (error) {
    crSettleIfNeeded('task-failed', 'costStep',
      { message: (error && error.message) || '成本测算失败，请查看右侧看板提示。' });
  } finally {
    crDeferredBusy = false;
    window.TechBoardRuntime.updateActionState('costStep', { busy: false });
  }
}

/* 轮询收口到 TechTaskWatch（批次 9 §7.4）：一次网络抖动只计数、不判失败；
   连续不可达降级成「连接不稳定，结果仍在处理中」并放慢间隔继续等；刷新后仍能按
   task_id 复原。状态词表与中文口径也由它一处给出。 */
async function crPollTask(taskId, card, label) {
  if (!window.TechTaskWatch || typeof window.TechTaskWatch.watch !== 'function') {
    throw new Error('缺少 tech-task-watch.js：无法跟踪长任务状态');
  }
  const handle = window.TechTaskWatch.watch({
    projectId: crPid,
    taskId: taskId,
    intervalMs: 1200,
    onProgress: task => {
      const record = task || {};
      const log = Array.isArray(record.progress_log) ? record.progress_log : [];
      card.log(log);
      // progress_log 只增量追加：同一 taskId 的进度卡不会被后来的快照覆盖掉中间步骤。
      crPublishTask('task-progress', { taskId: taskId, label: label || '成本测算',
                                       status: record.status === 'interrupted' ? 'interrupted' : 'running',
                                       log: log,
                                       process: Array.isArray(record.process_log) ? record.process_log : null });
    },
    onDegraded: () => {
      crStatus('连接不稳定，结果仍在处理中');
      crPublishTask('task-progress', { taskId: taskId, label: label || '成本测算',
                                       status: 'running',
                                       progress: '连接不稳定，结果仍在处理中' });
    },
  });
  try {
    const settled = await handle.promise;
    return settled.record && settled.record.result;
  } catch (failure) {
    const code = String((failure && failure.code) || '');
    // 服务重启把在途任务打断了：中断是终态，不能继续轮询下去。
    if (code === 'interrupted') {
      throw Object.assign(new Error((failure && failure.message) || '服务重启中断，成本测算已中止。'),
                          { code: 'interrupted', trace_id: (failure && failure.trace_id) || '' });
    }
    throw Object.assign(new Error((failure && failure.message) || '任务失败'),
                        { code: code || 'task-failed', trace_id: (failure && failure.trace_id) || '' });
  }
}

/** 中断与失败要分开：服务重启 / 桥超时把在途任务打断是「中断」（蓝色 chip），不是失败。 */
function crTaskInterrupted(error) {
  return String((error && error.code) || '') === 'interrupted';
}

/* --------------------------------------------------------------- 渲染 */
function crBreakdownRow(breakdown) {
  if (!breakdown || !Object.keys(breakdown).length) return '<span class="ai-blank">未测算</span>';
  if (crData?.packaging_cost) return crPackagingBreakdown(breakdown);
  return Object.keys(CR_COST_LABEL)
    .map(key => `<span class="cr-part"><i>${CR_COST_LABEL[key]}</i>${crMoney(breakdown[key])}</span>`)
    .join('');
}

function crPackagingBreakdown(breakdown) {
  const labels = {material:'材料', processing:'加工'};
  const historical = typeof crData !== 'undefined' && crData?.packaging_cost?.built
    && crData?.expense_policy !== 'material_processing_assembly_other_no_tooling_freight/2';
  const extras = {packaging:'包装费', other:'其它项目费用'};
  const main = Object.entries(labels).map(([key,label]) =>
    `<span class="cr-part"><i>${label}</i>${crMoney(breakdown[key])}</span>`).join('');
  return main + `<details class="inline-row" open><summary>其他费用 ${crMoney(breakdown.others)}</summary>`
    + Object.entries(extras).map(([key,label]) =>
      `<span class="cr-part"><i>${label}</i>${crMoney(breakdown[key])}</span>`).join('')
    + (historical && (Number(breakdown.tooling)||Number(breakdown.freight))
      ? `<span class="cr-part"><i>旧口径额外费用（待重算）</i>${crMoney((Number(breakdown.tooling)||0)+(Number(breakdown.freight)||0))}</span>` : '') + '</details>';
}

function crPackagingPartBreakdown(breakdown) {
  return [['material','材料'],['processing','实际加工费']].map(([key,label]) =>
    `<span class="cr-part"><i>${label}</i>${crMoney(breakdown?.[key])}</span>`).join('');
}

function crRenderParts() {
  const rows = crData?.parts || [];
  if (!rows.length) {
    return `<div class="inline-empty">还没有零件清单。4.1 零件成本按 2.1 已确认的零件逐件算，`
      + `请先让工艺经理完成图纸解析。</div>`;
  }
  const counts = crData.counts || {};
  let html = `<section class="inline-card"><div class="inline-card-title">零件成本（2.1 拆出来的每个零件）</div>`
    + `<div class="inline-hint">按企业成本库的物料价与费率算，<strong>不联网查行情</strong>；`
    + `库里没有的会写进待确认，请人工询价后在这里补。</div>`
    + `<div class="inline-totals"><span><strong>${counts.parts_costed || 0}</strong>/${counts.parts || 0} 已测算</span>`
    + `<span>零件成本合计 <strong>${crMoney((crData.parts_total || {}).total)}</strong> ${crData?.packaging_cost ? '元/套' : '元/台'}</span></div>`;
  if ((counts.missing || []).length) {
    html += `<div class="inline-warn">⚠ 还有 ${counts.missing.length} 个零件没有有效成本：`
      + `${esc(counts.missing.join('、'))}。整机成本以它们为底，缺一件整机就是偏的。</div>`;
  }
  if ((counts.zero || []).length) {
    html += `<div class="inline-warn">⚠ 这些行算出来是 0 元：${esc(counts.zero.join('、'))}。`
      + `${crData?.packaging_cost ? '请检查公式输入与库内价格；不能把缺失金额当作零元报价。' : '请重算或补材料明细。'}</div>`;
  }
  html += `<div class="inline-cost-table-wrap"><table class="inline-cost-table"><thead><tr>`
    + `<th>零件</th><th>${crData?.packaging_cost ? '每套用量' : '单台用量'}</th><th>${crData?.packaging_cost ? '成本明细' : '四项拆解'}</th><th>单件</th><th>小计</th><th>操作</th>`
    + `</tr></thead><tbody>`;
  rows.forEach(row => {
    const flag = !row.has_cost ? ' ai-missing' : row.unit_cost <= 0 ? ' ai-missing' : '';
    html += `<tr class="cr-cost-detail-row ${flag.trim()}" data-cr-cost-detail="${crAttr(row.id)}" tabindex="0" aria-label="查看 ${crAttr(row.name || row.id)} 成本计算详情"><td><code>${esc(row.id)}</code> ${esc(row.name)}`
      + (row.cost_scope === 'material_only' ? '<small class="ai-hint">仅材料开料费，非完整零件成本</small>' : '')
      + (row.open_questions ? `<small class="ai-hint">${row.open_questions} 项待确认</small>` : '')
      + `</td><td>×${row.quantity}</td>`
      + `<td class="cr-breakdown">${crData?.packaging_cost ? crPackagingPartBreakdown(row.breakdown) : crBreakdownRow(row.breakdown)}</td>`
      + `<td><span class="number">${row.has_cost ? crMoney(row.unit_cost) : (row.cost_stale ? '待重算' : '待测算')}</span></td>`
      + `<td><span class="number">${row.has_cost ? crMoney(row.subtotal) : '—'}</span></td>`
      + `<td><button type="button" class="inline-action" data-cr-part="${crAttr(row.id)}"`
      + ` data-cr-qty="${row.quantity}" ${crBusy ? 'disabled' : ''}>`
      + `${row.has_cost ? '重算' : '测算'}</button></td></tr>`;
  });
  return html + `</tbody></table></div></section>`;
}

function crCostDetailHtml(row) {
  const precise = value => value == null || !Number.isFinite(Number(value)) ? '未取得'
    : Number(value).toLocaleString('zh-CN', {maximumFractionDigits:6});
  const labels = {quote_quantity:'报价批量（只）',usage_qty:'每套用量',sheet_length_mm:'开料长（毫米）',sheet_width_mm:'开料宽（毫米）',
    part_length_mm:'零件长（毫米）',part_width_mm:'零件宽（毫米）',grammage_gsm:'克重（克/平方米）',ton_price:'吨价',
    tax_factor:'税率换算系数',imposition_count:'排版模数',proof_base:'校版损耗基数',proof_loss_sheets:'校版损耗张数',
    process_seconds:'加工秒数',labor_seconds:'工时秒数',rate_per_hour:'小时费率',unit_price:'单价',
    min_charge:'最低开机收费',minimum_charge:'最低收费',area_m2:'面积（平方米）',allocation_ratio:'面积分摊比例',
    cut_length:'开料长',cut_width:'开料宽',machine_length:'上机长',machine_width:'上机宽',gsm:'克重',
    front_colors:'正面色数',back_colors:'背面色数',setup_minutes:'换版时间（分钟）',capacity_per_hour:'每小时产能',
    equipment_rate:'设备费率',labor_rate:'人工费率',times:'加工次数',film_price:'覆膜材料单价',
    film_thickness_um:'膜厚（微米）',film_kg_price:'膜重价（元/千克）',hot_area_mm2:'烫金面积（平方毫米）',foil_price:'箔价',
    glue_unit_price:'胶水单价',length_mm:'包材长（毫米）',width_mm:'包材宽（毫米）',height_mm:'包材高（毫米）',
    auxiliary_fee:'覆膜固定辅助费（元/模）',stamping_auxiliary_fee:'烫金固定辅助费（元/模）',
    mounting_rate:'裱纸千平方英寸费率',die_cut_unit_fee:'啤切单模加工费（元）',
    groove_unit_fee:'V槽单次加工费（元）',glue_area_mm2:'实际涂胶面积（平方毫米）',
    formula_source_ref:'公式来源单元格',calculation_profile:'计算口径',die_cut_variant:'啤切费率变体',
    machine_size_source:'上机尺寸来源',order_quote_quantity:'订单报价数量（只）',
    route_standard_seconds:'原路线估算工时（秒）',assembly_estimate_budget_seconds:'整盒估算工时预算（秒）',
    assembly_estimated_step_count:'共享预算的组装工序数',assembly_time_policy:'组装工时分配规则',
    material_price:'材料单价',units_per_pack:'每包数量',bag_unit_price:'胶袋单价',loss_uplift:'损耗上浮系数',yield_divisor:'良率除数',
    ink_thickness_mm:'墨层厚度（微米）',ink_unit_price:'油墨单价',overhead_seconds:'制造费用工时（秒）',overhead_rate:'制造费用费率',
    tooling_cost:'工装成本',tooling_lifetime:'模具寿命',committed_volume:'项目承诺总量',amortized_quantity:'本单分摊量',
    refund_threshold:'返还门槛',min_freight:'最低运费',pallet_freight:'单托运费',units_per_pallet:'每托装数',loading_rate:'装载率',
    gsm_source:'克重来源',material_code:'物料编码',rate_code:'费率编号',source:'来源',source_ref:'来源依据',
    formula_code:'公式编号',formula_version:'公式版本',value:'取值',note:'说明',reason:'原因',quantity:'数量',unit:'单位',
    process_formula_candidate:'推荐公式编号',process_formula_source:'公式推荐来源',
    process_formula_reason:'公式推荐依据',process_formula_fallback_reason:'工时暂估原因',
    demo_formula_estimate:'工时暂估',
    amount:'金额',loss_rate:'损耗率',part_code:'零件编号',part_codes:'关联零件',scope:'费用范围',
    cut_size_source:'开料尺寸来源',cut_allowance_mm:'开料长/宽余量（毫米）',price_unit:'材料价格单位',price_unit_status:'价格单位依据',
    loss_rate_source:'损耗率来源',loss_material_part_codes:'损耗依据材料编号',
    material_resolution_source:'材料解析来源',original_material_text:'原始材料文字',material_text:'材料文字',
    mock:'模拟参考数据',standard_seconds:'标准工时（秒）',section_id:'组成编号',
    parameter_source:'工艺参数来源',standard_loss_rate:'标准损耗率',kb_cost_factor:'知识库成本系数',
    sheet_area:'纸张面积',rate:'费率',allocation:'费用分摊',part_area:'零件面积',total_area:'总展开面积'};
  const functions = {MIN:'取最小值',MAX:'MAX',IF:'条件选择',IFERROR:'异常回退',ROUND:'四舍五入'};
  const amountParameters=new Set(['ton_price','unit_price','min_charge','minimum_charge','rate_per_hour',
    'equipment_rate','labor_rate','film_price','film_kg_price','foil_price','glue_unit_price','auxiliary_fee',
    'stamping_auxiliary_fee','mounting_rate','die_cut_unit_fee','groove_unit_fee','material_price',
    'bag_unit_price','ink_unit_price','overhead_rate','tooling_cost','min_freight','pallet_freight','amount']);
  const monetaryValue=(key,value)=>amountParameters.has(key)&&value!==null&&value!==''&&Number.isFinite(Number(value));
  const words = {kb:'知识库',mock:'模拟参考',poc_mock:'模拟参考',POC:'原型验证',demo:'演示参考',
    global:'全局',project:'整件',part:'零件',material:'材料',processing:'实际加工',cad_dimension:'图纸标注',
    cad_geometry:'图纸几何',inferred:'推导',confirmed:'已确认',reviewed:'已审核',default:'默认',
    die_cutting:'模切',lamination:'覆膜',print:'印刷',print_uv:'紫外印刷',mounting:'裱纸',v_groove:'开槽',
    hot_stamp_flat:'平压烫金',hot_stamp_round:'圆压烫金',cold_stamp:'冷烫',glue:'胶水',labor:'人工',
    transfer_film:'覆转移膜',silk_screen:'丝印',varnish:'过光油',anti_scratch:'防刮花处理',
    pet_oil:'环保吸塑油',visidi_uv:'视高迪紫外处理',texture:'压纹',emboss_deboss:'击凹凸',
    folding:'折页装订',auto_mount:'机贴盒',double_tape:'双面胶',other:'其他',
    legacy_allowance_0_5mm:'旧版长余量0毫米、宽余量5毫米',demo_process_parameters:'模拟工序参数',part_route_parameters:'零件工艺参数',
    material_price:'材料单价',gsm_source:'克重来源',kg:'千克',mm:'毫米',CNY:'人民币',
    'detail_sheet/1':'成本测算明细口径','whole_box_estimate/1':'整盒共享估算工时',
    assembly_budget_estimate:'整盒工时预算分配',parent_material_consensus:'本零件材料损耗一致继承',
    material_loss_unresolved:'本零件材料损耗不一致或有缺失',material_link_missing:'未找到关联材料',
    invalid_process_factor:'工序专用损耗因子无效',inferred_from_part_name:'按零件名称推定',
    requirement:'需求单',operation_name:'工序名称匹配',reference_operation:'同一库内工序',
    ai_recommendation:'根据工艺建议匹配公式'};
  const knownText = (value, extra={}) => String(value ?? '').replace(/\b[A-Za-z_][A-Za-z0-9_]*\b/g,
    word => extra[word] || labels[word] || words[word] || word);
  const valueText = (value, dictionary=labels, unnamed=new Map()) => {
    const name = key => dictionary[key] || (unnamed.has(key) ? unnamed.get(key) : (unnamed.set(key,`未命名参数${unnamed.size+1}`),unnamed.get(key)));
    if (value === true) return '是';
    if (value === false) return '否';
    if (Array.isArray(value)) return value.map(v=>valueText(v,dictionary,unnamed)).join('；');
    if (value && typeof value === 'object') return Object.entries(value).map(([key,v])=>`${name(key)}：${monetaryValue(key,v)?crMoney(v):valueText(v,dictionary,unnamed)}`).join('；');
    return knownText(value ?? '未取得',dictionary);
  };
  const totalsAvailable = Boolean(row.has_cost || row.calculation_details?.some(item=>item.unit_amount!=null));
  let html = `<div class="inline-hint">按当前已保存公式账查看，打开详情不重算。批量 ${esc(crData?.packaging_cost?.quote_quantity ?? '未取得')} 只；每套用量 ${esc(row.quantity ?? '未取得')} 件。</div>`;
  if (!row.has_cost) html += `<div class="inline-warn">${row.cost_stale ? '当前为历史成本，依据已变化，需重算后使用。' : '当前成本尚未完整测算，以下仅展示已保存依据。'}</div>`;
  html += `<div class="inline-totals"><span>材料 ${crMoney(totalsAvailable ? row.breakdown?.material : null)}</span><span>实际加工费 ${crMoney(totalsAvailable ? row.breakdown?.processing : null)}</span><span>单件 ${crMoney(totalsAvailable ? row.unit_cost : null)}</span><span>每套小计 ${crMoney(totalsAvailable ? row.subtotal : null)} 元</span></div>`
    + '<div class="inline-hint">面板显示两位小数；单件合计使用未舍入金额相加后再舍入，不能用已显示的两项两位小数反推合计。制造人工计入对应零件加工；出货包材及其他项目费用归整单其他费用，不重复计费。</div>';
  const details = row.calculation_details || [];
  if (!details.length) return html + '<div class="inline-empty">没有已保存的逐项计算依据；请完成测算后查看，系统不会编造公式。</div>';
  for (const category of ['material','processing']) {
    const items = details.filter(item=>item.category === category);
    if (!items.length) continue;
    html += `<section class="inline-card"><div class="inline-card-title">${category==='material'?'材料费':'实际加工费'} · ${items.length} 条明细</div>`;
    items.forEach((item,index) => {
      const dictionary = {...item.display_labels,...labels};
      const unnamed = new Map();
      const name = key => dictionary[key] || (unnamed.has(key) ? unnamed.get(key) : (unnamed.set(key,`未命名参数${unnamed.size+1}`),unnamed.get(key)));
      const formula = String(item.expression || '历史明细未保存公式表达式')
        .replace(/\*/g,' × ').replace(/\//g,' ÷ ')
        .replace(/\b[A-Za-z_][A-Za-z0-9_]*\b/g,word=>functions[word.toUpperCase()] || name(word));
      html += `<details class="cr-calculation-item" open><summary>${index+1}. ${esc(knownText(item.category_label || item.cost_category || (category==='material'?'材料':'实际加工')))} · ${esc(item.part_name || '明细')} · ${crMoney(item.unit_amount)} 元/件</summary>`
        + `<div class="inline-row"><b>公式</b><code>${esc(formula)}</code></div>`
        + `<div class="inline-hint">公式编号：${esc(item.formula_code || '未保存')} · 版本：${esc(item.formula_version || '未保存')}</div>`;
      const inputs = Object.entries(item.inputs || {});
      if (inputs.length) html += '<table class="inline-cost-table"><thead><tr><th>参数</th><th>取值</th></tr></thead><tbody>'
        + inputs.map(([key,value])=>`<tr><td>${esc(name(key))}</td><td>${esc(monetaryValue(key,value)?crMoney(value):valueText(value,dictionary,unnamed))}</td></tr>`).join('')+'</tbody></table>';
      else html += `<div class="inline-hint">${esc(item.inputs_error || '历史明细未保存输入参数')}</div>`;
      if (item.inputs?.allocation_rule === 'shared_sheet_process_area/1') html +=
        `<div class="inline-hint">共版加工只计一次：整张加工费 × 用纸张数 ÷ 订单数量 × 本件分摊比例，再按每套用量换算单件；不重复收整张最低收费。</div>`;
      html += `<div class="inline-row">原公式金额 ${crMoney(item.amount)} 元 → 按账内损耗口径 ${crMoney(item.amount_with_loss)} 元 ÷ 每套用量 ${precise(item.quantity_divisor ?? row.quantity)} = ${crMoney(item.unit_amount)} 元/件。</div>`
        + `<div class="inline-hint">损耗率：${precise(item.loss_rate)}；只有原账规则适用的类别计损耗。${item.min_charge_applied?'最低收费已应用，批量摊销参数见上表。':''}</div>`
        + `<div class="inline-hint">费率编号：${esc(item.rate_code || '未保存')} · 来源：${esc(knownText(item.source_ref || item.source || '未保存',dictionary))} ${esc(knownText(item.note || '',dictionary))}</div>`;
      if (item.assumptions?.length) html += `<div class="inline-hint">假设/推荐依据：${esc(valueText(item.assumptions,dictionary,unnamed))}</div>`;
      if (unnamed.size) html += '<div class="inline-hint">部分扩展参数尚未登记中文名称，已按同一编号标识；业务含义待补，不影响原公式与金额。</div>';
      html += '</details>';
    });
    html += '</section>';
  }
  return html;
}

async function crOpenCostDetail(id, origin) {
  const row = (crData?.parts || []).find(item=>String(item.id) === String(id));
  if (!row) return;
  document.querySelector('.cr-cost-details')?.close();
  const dialog = document.createElement('dialog');
  const detailController = new AbortController();
  dialog.className = 'cr-cost-details';
  dialog.setAttribute('aria-label', `${row.id} ${row.name} 成本计算详情`);
  const lazy = Boolean(crData?.packaging_cost && !row.calculation_details);
  const estimateId = crData?.estimate_id;
  const displayVersion = crData?.display_version;
  dialog.innerHTML = `<div class="cr-cost-details-head"><strong>${esc(row.id)} · ${esc(row.name)} · 计算详情</strong><button class="inline-action" type="button" data-cr-detail-close aria-label="关闭成本详情">关闭</button></div><div class="cr-cost-details-body">${lazy ? '正在读取计算详情…' : crCostDetailHtml(row)}</div>`;
  dialog.querySelector('[data-cr-detail-close]').onclick = ()=>dialog.close();
  dialog.addEventListener('click',event=>{if(event.target===dialog)dialog.close();});
  dialog.addEventListener('close',()=>{detailController.abort();dialog.remove();if(origin?.isConnected)origin.focus();},{once:true});
  document.body.appendChild(dialog);
  dialog.showModal();
  if (lazy) {
    const read = async () => {
      const body = dialog.querySelector('.cr-cost-details-body');
      body.textContent = '正在读取计算详情…';
      try {
        const detail = await crReadCostData(20000, `/details/${encodeURIComponent(id)}?estimate_id=${encodeURIComponent(estimateId || '')}&display_version=${encodeURIComponent(displayVersion || '')}`, detailController.signal);
        if (!dialog.isConnected || !dialog.open) return;
        if(crData?.estimate_id !== estimateId || crData?.display_version !== displayVersion)throw Error('成本版本已变化，请关闭详情并重新打开');
        body.innerHTML = crCostDetailHtml(detail);
      } catch (error) {
        if (!dialog.isConnected || !dialog.open) return;
        body.textContent = `详情读取失败：${error.message}。`;
        const retry = document.createElement('button');retry.className = 'inline-action';
        retry.textContent = '重试';retry.onclick = read;body.appendChild(retry);
      }
    };
    void read();
  }
}

function crBindCostDetails() {
  document.querySelectorAll('[data-cr-cost-detail]').forEach(row=>{
    row.onclick = event=>{
      if (event.target.closest('button,a,input,summary,details')) return;
      crOpenCostDetail(row.dataset.crCostDetail,row);
    };
    row.onkeydown = event=>{
      if (event.target!==row || !['Enter',' '].includes(event.key)) return;
      event.preventDefault();crOpenCostDetail(row.dataset.crCostDetail,row);
    };
  });
}

function crRenderAssembly() {
  const row = crData?.assembly;
  if (!row) return `<div class="inline-empty">还没有整机方案。</div>`;
  let html = `<section class="inline-card"><div class="inline-card-title">${crData?.packaging_cost ? '整单成本' : '组装成本'} · ${esc(row.name)}</div>`
    + `<div class="inline-hint">${crData?.packaging_cost
      ? '材料与工艺加工费单列；其他项目费用统一归入其他费用，不重复计费。'
      : '整机成本已包含零件成本，再加组装人工与费用，不与零件合计重复相加。'}</div>`;
  if (!row.has_cost) {
    html += `<div class="inline-warn">⚠ ${crData?.packaging_cost ? '整单成本待测算或已过期，请刷新同一份公式成本账。' : '还没算过整机成本，请先算零件再算整机。'}</div>`;
  } else if (row.unit_cost <= 0) {
    html += `<div class="inline-warn">⚠ 整机成本算出来是 0 元，多半是模型没给出材料明细，请重算。</div>`;
  }
  html += `<div class="inline-totals">${crBreakdownRow(row.breakdown)}`
    + `<span class="total">合计 <strong>${crMoney(row.unit_cost)}</strong> ${crData?.packaging_cost ? '元/只' : '元/台'}</span></div>`;
  if (crData?.packaging_cost) html += `<div class="inline-totals"><span>报价批量 ${esc(crData.quote_quantity ?? crData.packaging_cost.quote_quantity ?? '—')} 只</span><span>订单成本合计 <strong>${crMoney(crData.order_total_cost)}</strong> 元</span></div>`;
  if (row.summary) html += `<div class="inline-row"><b>成本构成</b>${esc(row.summary)}</div>`;
  if (row.open_questions) {
    html += `<div class="inline-row"><b>待确认</b>${row.open_questions} 项（库内缺价，需询价）</div>`;
  }
  return html + `</section>`;
}

function crRenderTotal() {
  const final = crData?.final || {};
  const partsTotal = crData?.parts_total || {};
  const counts = crData?.counts || {};
  const packaging = crData?.packaging_cost;
  const scopeText = packaging ? '单件与整单来自同一份公式成本明细：零件归集 + 项目级费用 = 整单成本，整单不再叠加零件合计。'
    : '零件合计是“料工费加起来多少”；整机成本已含零件成本，是对外的口径。';
  const finalLabel = packaging ? (packaging.has_gaps || packaging.stale || !packaging.built
    ? '包装整单部分成本（内部草稿）' : '包装整单成本') : '整机成本（对外口径）';
  let html = `<section class="inline-card"><div class="inline-card-title">汇总</div>`
    + `<div class="inline-hint">`
    + `${esc(scopeText)}</div>`
    + `<div class="inline-cost-table-wrap"><table class="inline-cost-table"><thead><tr>`
    + (packaging ? `<th>口径</th><th>材料</th><th>加工</th><th>其他费用</th><th>合计</th>`
      : `<th>口径</th><th>材料</th><th>人工</th><th>制造费用</th><th>加工费用</th><th>合计</th>`)
    + `</tr></thead><tbody>`
    + `<tr><td>零件成本合计（${counts.parts_costed || 0}/${counts.parts || 0} 件）</td>`
    + (packaging ? ['material', 'processing', 'others', 'total'] : ['material', 'labor', 'overhead', 'machining', 'total'])
        .map(key => `<td><span class="number">${crMoney(partsTotal[key])}</span></td>`).join('')
    + `</tr><tr class="cr-final"><td><b>${esc(finalLabel)}</b></td>`
    + (packaging ? ['material', 'processing', 'others', 'total'] : ['material', 'labor', 'overhead', 'machining', 'total'])
        .map(key => `<td><span class="number">${crMoney(final[key])}</span></td>`).join('')
    + `</tr></tbody></table></div>`;
  if (packaging) {
    html += `<div class="inline-hint">成本版本：${esc(crData.estimate_id || '未测算')} · 报价批量 ${esc(packaging.quote_quantity || '—')} · 计算口径：${packaging.cost_profile==='detail_sheet/1'?'成本测算明细（材料与加工）；印刷及包材保留原规则':'历史规则（重算后采用成本测算明细）'}</div>`
      + `<div class="inline-totals"><span>整件单只成本 <strong>${crMoney(crData.unit_cost)}</strong> 元/只</span><span>订单成本合计 <strong>${crMoney(crData.order_total_cost)}</strong> 元</span></div>`
      + `<div class="inline-row"><b>项目级费用（未归集至零件）</b>${crPackagingBreakdown(crData.project_expenses || {})}</div>`
      + `<div class="inline-row"><b>整单费用分类</b>${crPackagingBreakdown(final)}</div>`;
    if (crData.quantity_mismatch) html += `<div class="inline-warn">成本按 ${esc(crData.cost_quote_quantity)} 只测算，当前需求为 ${esc(crData.quote_quantity)} 只；请按需求批量重算，不能把每盒用量当成订单数量。</div>`;
    const audit=crData.cost_audit;
    const auditLabels={quote_quantity:'批量(只)',usage_qty:'每盒用量',cut_length:'开料长(mm)',cut_width:'开料宽(mm)',
      machine_length:'上机长(mm)',machine_width:'上机宽(mm)',imposition_count:'排版模数',price_unit:'价格单位',
      gsm:'克重(g/㎡)',ton_price:'吨价(元/吨)',labor_seconds:'工时(秒)',labor_rate:'费率(元/小时)'};
    if (audit) html += `<details class="inline-row"><summary>金额核对 · 最低收费 ${esc(audit.minimum_charge_rows)} 行</summary><div class="inline-hint">${esc(audit.quantity_basis)}</div>`+
      (audit.largest_items||[]).map(item=>`<div class="inline-row"><b>${esc(item.part_code||'整件')} · ${esc(item.name||item.formula_code||'费用')}</b> ${crMoney(item.amount)} 元/只${item.min_charge_applied?' · 最低收费已分摊':''}<div class="inline-hint">${esc(Object.entries(item.inputs||{}).map(([key,value])=>(auditLabels[key]||key)+'：'+value).join('；'))}</div></div>`).join('')+'</details>';
    if (crData.reconciled === false) html += `<div class="inline-warn">成本明细与总额未对齐，暂不能确认：${esc((crData.reconciliation_errors || []).join('、'))}</div>`;
  }
  const coefficients = packaging ? {} : final.coefficients || {};
  if (coefficients.labor) {
    html += `<div class="inline-hint">口径：材料逐项累加；人工/制费/加工由材料成本按固定系数推导`
      + `（材料 ÷ 1.13 ÷ 0.791 × ((1-0.791) × 0.3556 / 0.1778 / 0.0944)`
      + ` = 材料 × ${coefficients.labor} / ${coefficients.overhead} / ${coefficients.machining}）。`
      + `零件与整机同一套口径。</div>`;
  }
  html += `</section>`;

  const review = crData?.review || {};
  html += `<section class="inline-card"><div class="inline-card-title">本步状态</div>`;
  if (review.received_from) {
    html += `<div class="inline-row"><b>来自</b>${esc(review.received_from)}`
      + ` · ${esc(review.received_at || '')}</div>`;
  }
  html += `<div class="inline-row"><b>确认</b>`
    + (review.confirmed ? `已确认 · ${esc(review.confirmed_by || '')} · ${esc(review.confirmed_at || '')}`
                        : '未确认')
    + `</div>`;
  (review.actions || []).forEach(action => {
    html += `<div class="inline-row"><b>${esc(action.label)}</b>${esc(action.detail)}`
      + ` · ${esc(action.by || '')} · ${esc(action.at || '')}</div>`;
  });
  return html + `</section>`;
}

/* 软闸门：成本还有没算完的项时不再硬阻断 —— 先把「还差什么」摆出来，人点
   「仍要继续」就带着缺口确认，点「取消」才停手。权限不在这里：只读身份由
   crReadOnly() 硬挡，那是「不该由他做」，不是「还没做完」。 */
function crAskProceed(why, options = {}) {
  const text = String(why || '').trim();
  if (!text) return Promise.resolve(true);
  const mask = document.createElement('div');
  mask.className = 'ai-confirm-mask';
  mask.innerHTML =
    `<div class="ai-confirm-box" role="dialog" aria-modal="true" aria-label="确认继续">
      <div class="ai-confirm-head">${esc(options.title || '成本还有没算完的地方')}</div>
      <div class="ai-confirm-body">${esc(text)}</div>
      <div class="ai-confirm-foot">
        <button type="button" class="cancel" data-ai-confirm-cancel>取消</button>
        <button type="button" class="go" data-ai-confirm-go>仍要继续</button>
      </div></div>`;
  document.body.append(mask);
  return new Promise(resolve => {
    const finish = value => {
      document.removeEventListener('keydown', onKey);
      mask.remove();
      resolve(value);
    };
    const onKey = event => { if (event.key === 'Escape') finish(false); };
    mask.querySelector('[data-ai-confirm-go]').onclick = () => finish(true);
    mask.querySelector('[data-ai-confirm-cancel]').onclick = () => finish(false);
    mask.addEventListener('mousedown', event => { if (event.target === mask) finish(false); });
    document.addEventListener('keydown', onKey);
    const go = mask.querySelector('[data-ai-confirm-go]');
    if (go) go.focus();
  });
}

/* 「确认成本」的前置条件唯一判定：只读身份 / 缺零件 / 缺件数 / 整机未算 / 0 元行。
   只判前置条件，不含 busy；页内提示与左侧动作快照的 run() 共用这一份，两处不漂移。 */
function crConfirmBlocker() {
  if (crData?.verification_pending) return '已显示保存的成本，正在核验有效性；核验完成后才能操作';
  if (crReadOnly()) return crReadOnlyWhy();
  if (crData?.packaging_cost && crData.reconciled === false) return '成本明细与总额未对齐，请重新测算并核对';
  if (crData?.packaging_cost?.stale) return '整单公式成本已过期，请重算';
  const counts = crData?.counts || {};
  if (!counts.parts) return '还没有零件可以确认，请先完成成本测算';
  if ((counts.missing || []).length) return `还有 ${counts.missing.length} 个零件没算成本`;
  if (!counts.assembly_costed) return '整机（组装）成本还没算';
  if ((counts.zero || []).length) return `这些行是 0 元：${counts.zero.join('、')}`;
  const gaps=crData?.review?.gaps;
  if ((gaps?.codes||[]).length) return gaps.text || (gaps.fields||[]).join('；') || '成本仍有缺口，可签字作为内部暂估确认';
  return '';
}

/* 「成本是否算全」的唯一判定：直接复用 crConfirmBlocker()（本页唯一前置判定），
   不新增第二份 counts / ready 判断。只读身份在这里按「未算全」处理 —— 它只决定
   谁是主按钮，不决定能不能点：点了照旧由后端 403 与看板提示给出真实原因。 */
function crCostsComplete() {
  return !crConfirmBlocker();
}

/* 「这批缺口是不是已经被同一份签字放行过」——与后端 cost_review.waiver_covers() 逐条
   对应：签字的缺口编码集合要盖住当前这批（need ⊆ have），空集合视为已覆盖；
   签字之后新冒出来的 0 元行 / 新没算的零件会让集合变大，覆盖不成立、必须重新签。
   纯函数：不引用页面上的任何东西，单测可以直接求值。 */
function crWaiverCoversGaps(waiver, codes) {
  if (!waiver || typeof waiver !== 'object') return false;
  const signed = new Set((waiver.missing_codes || []).map(String));
  return (codes || []).every(code => signed.has(String(code)));
}

/* 4 成本测算「确认成本」的缺口闸门：缺口清单以后端算出的那份为准（crData.review.gaps），
   签字看后端落库的 review.cost_waiver —— 前端不另算一份缺口，也不拿本地状态猜。 */
function crConfirmGaps() {
  const why = crConfirmBlocker();
  const review = crData?.review || {};
  const gaps = review.gaps || {};
  const codes = (gaps.codes || []).map(String);
  const waiver = review.cost_waiver || null;
  return {
    why: why,
    text: gaps.text || why,
    codes: codes,
    fields: gaps.fields || [],
    waiver: waiver,
    covered: crWaiverCoversGaps(waiver, codes),
  };
}

/* 「确认成本」的闸门实现只有一份，在下面的动作块里（registerActions 的 confirmCostReview）。
   右看板那颗按钮与左侧操作栏是同一步的两颗按钮，所以注册时把那段实现挂到这个指针上 ——
   两处各写一遍的话，缺口判定迟早会漂移。 */
let crConfirmGate = null;

function crRenderActions() {
  const host = $cr('crActions');
  if (crData?.verification_pending) {
    host.innerHTML = '<span class="ai-hint">已显示保存的成本；正在后台核验工艺、用量与规则版本。</span><button type="button" class="inline-action" id="crRetryVerification">重新核验</button>';
    $cr('crRetryVerification').onclick = () => crStart();
    return;
  }
  // 工艺经理侧：零件 / 整机页签里都不再摆「测算未完成的 N 个零件」这类他点不动的按钮，
  // 只说清楚成本归报价人员、入口是左栏同一颗「发送给报价人员」。
  if (crReadOnly()) {
    host.innerHTML = `<span class="ai-hint">成本由报价人员测算；你可以点「发送给报价人员」把`
      + `工艺、整机参数与用量交给他。</span>`;
    return;
  }
  // 确认按钮的悬浮原因与左侧动作快照共用同一份判定（crConfirmBlocker）。
  const confirmBtn = $cr('crConfirm');
  if (confirmBtn) confirmBtn.title = crConfirmBlocker() || '确认成本后，三个去向都以确认过的数为准';
  if (crData?.packaging_cost && ['parts','assembly'].includes(crTab)) {
    host.innerHTML = `<button type="button" class="inline-action primary start-parse-btn" id="crRunLedger" ${crBusy ? 'disabled' : ''}>`
      + (crBusy ? `<span class="parse-spinner" aria-hidden="true"></span><span>测算中…</span>` : '刷新公式成本账')
      + `</button><span class="ai-hint">一次公式测算同时更新单件与整单；按库内价格与费率，不调用模型计算金额。</span>`;
    $cr('crRunLedger').onclick = () => crRunPackagingLedger();
    return;
  }
  if (crTab === 'parts') {
    const missing = (crData?.counts?.missing || []).length;
    host.innerHTML =
      `<button type="button" class="inline-action primary start-parse-btn" id="crRunParts" ${crBusy ? 'disabled' : ''}>`
      + (crBusy ? `<span class="parse-spinner" aria-hidden="true"></span><span>测算中…</span>`
                : (missing ? `测算未完成的 ${missing} 个零件` : '重算全部零件'))
      + `</button><span class="ai-hint">逐件调用模型，按库内价格与费率算；不联网。</span>`;
    $cr('crRunParts').onclick = () => crRunParts(true);
    return;
  }
  if (crTab === 'assembly') {
    host.innerHTML =
      `<button type="button" class="inline-action primary start-parse-btn" id="crRunAssembly" ${crBusy ? 'disabled' : ''}>`
      + (crBusy ? `<span class="parse-spinner" aria-hidden="true"></span><span>测算中…</span>`
                : (crData?.assembly?.has_cost ? '重算组装成本' : '测算组装成本'))
      + `</button><span class="ai-hint">以各零件已测算的单件成本为底，叠加组装工序工时与整机费率。</span>`;
    $cr('crRunAssembly').onclick = () => crRunAssembly();
    return;
  }
  host.innerHTML = `<span class="ai-hint">核对无误后，到左边点「确认成本」，再选择去向。</span>`;
}

/** 只读身份：把这一栏里的按钮全部灰掉。渲染完再统一处理，省得每个分支都写一遍。 */
function crDisableActions() {
  if (!crReadOnly()) return;
  (document.querySelectorAll('#crActions button') || []).forEach(btn => {
    btn.disabled = true;
    btn.title = crReadOnlyWhy();
  });
}

function crPackagingCostNotice(data) {
  const cost=data?.packaging_cost || {};
  if (cost.stale) return '包装成本依据已变化，需要重新测算；当前金额不能作为正式报价。';
  if ((data?.ready || data?.estimate_ready) && data?.reconciled && !data?.quantity_mismatch) {
    const estimate = data.process_formula_estimate;
    const detail = estimate?.rows > 0
      ? `其中 ${estimate.rows} 道工序按工时暂估，${crMoney(estimate.unit_amount)} 元/只，占整单成本 ${(Number(estimate.cost_share) * 100).toFixed(1)}%。`
      : '';
    return `全部零件与整单已完成估算测算；保留 ${(cost.gaps || []).length} 项来源/估算提示，不能作为正式报价。` + detail;
  }
  return `包装成本有 ${(cost.gaps || []).length} 项缺口，当前仅为部分成本草稿，不能作为正式报价。`;
}

function crRender() {
  const renderers = { parts: crRenderParts, assembly: crRenderAssembly,
                      total: crRenderTotal };
  document.querySelectorAll('#crTabs [data-cr-tab]').forEach(button => {
    button.classList.toggle('active', button.dataset.crTab === crTab);
    if (crData?.packaging_cost) {
      button.textContent=({parts:'3.1 零件成本',assembly:'3.2 整单成本',total:'3.3 汇总'})[button.dataset.crTab]||button.textContent;
    } else if (button.dataset.crTab === 'assembly') button.textContent='4.2 组装成本';
  });
  $cr('crBody').innerHTML = renderers[crTab]();
  const packagingCost = crData?.packaging_cost;
  if (packagingCost) {
    const scope = document.createElement('div');
    scope.className = 'inline-hint';
    scope.textContent = `报价批量：${crData.quote_quantity ?? '待填写'} 只；单盒用量另按零件行核对，不是报价批量。`
      + (crData.quantity_mismatch ? `当前成本按 ${crData.cost_quote_quantity} 只测算，与需求不一致，请重新测算。` : '');
    $cr('crBody').prepend(scope);
  }
  if (packagingCost && (packagingCost.has_gaps || packagingCost.stale)) {
    const notice = document.createElement('div');
    notice.className = 'inline-warn';
    notice.textContent = packagingCost.stale
      ? '包装成本依据已变化，需要重新测算；当前金额不能作为正式报价。'
      : crPackagingCostNotice(crData);
    $cr('crBody').prepend(notice);
  }
  crRenderActions();
  crDisableActions();
  crRenderOps();
  if (crData?.verification_pending) {
    ['crRunAll','crConfirm','crWriteDb','crToQuote','crReturn','crSendToFinance','crRetryFailed','crNote','crQuantity'].forEach(id=>{
      const node=$cr(id);if(node)node.disabled=true;
    });
    document.querySelectorAll('[data-cr-part]').forEach(button=>{button.disabled=true;});
  } else {
    ['crNote','crQuantity'].forEach(id=>{const node=$cr(id);if(node)node.disabled=crReadOnly();});
  }
  document.querySelectorAll('[data-cr-part]').forEach(button => {
    button.onclick = () => crRunPart(button.dataset.crPart, Number(button.dataset.crQty) || 1);
  });
  crBindCostDetails();
  const counts = crData?.counts || {};
  $cr('crState').textContent = `零件 ${counts.parts_costed || 0}/${counts.parts || 0}`
    + ` · 整机 ${counts.assembly_costed ? '✓' : '—'}`
    + ` · ${crData?.review?.confirmed ? '已确认' : '未确认'}`;
  const name = crData?.assembly?.name;
  $cr('crTitle').textContent = name ? `4 成本测算 · ${name}` : '4 成本测算';
  crPublishState();
}

/* 每次渲染收尾重新发布一次动作快照：父壳「写入数据库 / 回传销售经理继续报价 /
   提交工艺经理确认」的可用性不会停在上一帧（确认成本与测算收尾都会走到这里）。
   同一帧内合并成一次；独立打开阶段页（没有 TechBoardRuntime）时无副作用。 */
let crPublishTimer = null;
function crPublishState() {
  const runtime = window.TechBoardRuntime;
  if (!runtime || typeof runtime.refreshState !== 'function') return;
  if (crPublishTimer) return;
  crPublishTimer = setTimeout(() => {
    crPublishTimer = null;
    try { runtime.refreshState(); } catch (error) { /* 快照刷新失败不影响页内渲染 */ }
  }, 0);
}

/* --------------------------------------------------------------- 三个去向 */
function crRenderOps() {
  const review = crData?.review || {};
  const final = crData?.final || {};
  const box = $cr('crOpCost');
  const nameInput = $cr('crProductName');
  if (nameInput && !nameInput.value && crData?.assembly?.name) {
    nameInput.value = crData.assembly.name;
  }
  if (final.total) {
    box.innerHTML = (crData?.packaging_cost ? crPackagingBreakdown(final) : Object.keys(CR_COST_LABEL)
      .map(key => `<span><i>${CR_COST_LABEL[key]}</i>${crMoney(final[key])}</span>`).join('')
      ) + `<span class="total"><i>合计</i>${crMoney(final.total)} ${crData?.packaging_cost?'元/只':'元/台'}</span>`;
  } else {
    box.textContent = '完成测算后显示成品成本';
  }
  const readOnly = crReadOnly();
  // 工艺经理侧：这一页不摆他点不动的报价人员按钮，只留同一颗「发送给报价人员」主按钮；
  // 报价人员侧相反。左栏聊天卡里的「一键测算全部成本」同理。
  const sendBtn = $cr('crSendToFinance');
  if (sendBtn) {
    sendBtn.hidden = !readOnly;
    sendBtn.disabled = crBusy;
    sendBtn.title = readOnly ? '把整机参数、工艺路线与用量交给报价人员做成本测算' : '';
  }
  [$cr('crConfirm'), $cr('crWriteDb'), $cr('crToQuote'), $cr('crReturn')]
    .forEach(btn => { if (btn) btn.hidden = readOnly; });
  const runAllBtn = $cr('crRunAll');
  if (runAllBtn) { runAllBtn.hidden = readOnly;runAllBtn.disabled = crBusy; }
  // 「仅重试失败项」只在上一轮真留下失败清单时出现（没失败就没有可重试的东西）。
  const retryBtn = $cr('crRetryFailed');
  if (retryBtn) {
    const pending = (globalThis.__techCostFailures || []).length;
    retryBtn.hidden = readOnly || !pending;
    retryBtn.disabled = Boolean(crBusy);
  }
  const confirmed = Boolean(review.confirmed) && !crBusy && !readOnly;
  // 「确认成本」不再按 ready 置灰：还有零件没算 / 整机没算 / 算出来是 0 元都属于
  // 可以签字放行的 L2 缺口，点了照旧由「确认成本」的闸门弹一次「仍要继续」。
  // 只有「一个零件都没有」（L1，没有可确认的对象）与忙闲、只读身份才禁用。
  $cr('crConfirm').disabled = !(Boolean((crData?.counts || {}).parts) && !crBusy && !readOnly);
  $cr('crConfirm').textContent = review.confirmed ? '✓ 重新确认成本' : '✓ 确认成本';
  $cr('crWriteDb').disabled = !confirmed;
  $cr('crToQuote').disabled = !confirmed;
  $cr('crReturn').disabled = crBusy || readOnly;

  // 去向提示：前置条件来自 crConfirmBlocker()（唯一判定），确认之后才是三个去向。
  const why = crBusy ? '正在处理…'
    : readOnly ? '成本由报价人员测算；你可以点「发送给报价人员」把工艺与参数交给他'
    : crConfirmBlocker()
    || (!review.confirmed ? '先点「确认成本」，写库与发报价都以确认过的数为准' : '');
  const badge = $cr('crWhy');
  badge.textContent = why;
  badge.hidden = !why;

  const done = (review.actions || []).map(action =>
    `<div class="ai-op-done">✓ ${esc(action.label)}：${esc(action.detail)}</div>`).join('');
  $cr('crHint').innerHTML = done
    || '确认成本：三个去向都以确认过的数为准。<br/>'
       + '提交工艺经理确认：把已确认的成本交给工艺经理，进第 5 阶段做最终工艺确认与报告；'
       + '确实要返工，由第 5 阶段明确退回第 3 阶段。<br/>'
       + '回传销售经理继续报价：优先回到原报价会话，从第 3 步「定价-利润加成」继续。';
}

/* 来源待办的四种出口都要说清楚（回传销售 / 提交复核共用）：
   已关闭 / 本来就已完成 / 本次没有要关的 / 关不掉的原因。这段话同时随动作留痕落库
   （后端 _record_action 里带上交接编号），所以刷新页面后仍能在「已执行」区看到。 */
function crSourceLine(source, taskId) {
  const row = source || {};
  if (row.closed) return `  来源待办 ${row.task_id || taskId || ''} 已关闭`;
  if (row.already) return `  来源待办 ${row.task_id || taskId || ''} 在此之前已完成，无需重复关闭`;
  if (row.skipped) return `  本次没有需要关闭的来源待办（${row.skipped}）`;
  return `  来源待办未能关闭：${row.error || '未知原因'}`;
}

async function crRunOp(kind) {
  if (!crData || crData.verification_pending) { crStatus(crConfirmBlocker(), true);return false; }
  if (crBusy) return false;
  const labels = { 'material-write': '写入数据库', 'send-to-quote': '回传销售经理继续报价',
                   'return-to-process': '提交工艺经理确认' };
  crBusy = true;
  crRender();
  // 用户点按钮触发：先出用户气泡，再出执行卡（唯一 turn helper，隔离执行时安全跳过）。
  if (typeof crUserSay === "function") crUserSay(`${labels[kind]}。`);
  const card = crCard(labels[kind]);
  crStatus(`${labels[kind]}中…`);
  const opTask = `cost-op-${kind}`;
  const opAction={'material-write':'writeCostReviewMaterial','send-to-quote':'sendCostReviewToQuote',
    'return-to-process':'returnCostReviewToProcess'}[kind];
  crPublishTask('task-progress', { action:opAction, taskId: opTask, label: labels[kind],
                                   progress: `${labels[kind]}中…` });
  try {
    const body = {
      product_name: $cr('crProductName')?.value.trim() || '',
      note: $cr('crNote')?.value.trim() || '',
      // 来源待办：完成后后端据此关闭已领取的 tech_cost 任务，不让旧待办继续挂着。
      source_task_id: crTaskId,
    };
    crData = await api(crUrl(`/${kind}`), { method: 'POST', body: JSON.stringify(body) });
    if (kind === 'material-write') {
      const written = crData.written || {};
      // 幂等命中（同一份成本重复点 / 超时重试 / 刷新后再点）沿用原成品编码：
      // 不说清楚是「沿用」，用户会以为又新建了一个成品。
      const reused = Boolean(written.already_written);
      card.log([`成品编码 ${written.number}`, `  产品名称 ${written.name}`,
        `  材料单价（四项合计）${written.material_unit_price} 元`,
        `  已写入 ${(written.tables || []).join('、')}`,
        ...(reused ? ['  沿用已有成品编码（本次没有新建）'] : [])]);
      crSay(reused
        ? `沿用已有成品编码 ${written.number}「${written.name}」，本次没有新建`
          + `（单价 ${written.material_unit_price} 元）。`
        : `已写入数据库：成品编码 ${written.number}「${written.name}」，`
          + `单价 ${written.material_unit_price} 元。`);
    } else if (kind === 'send-to-quote') {
      const handoff = crData.handoff || {};
      const fallback = crData.code_fallback;
      const source = crData.source_task || {};
      // 落到**哪张**报价卡片，比"发出去了"更要紧：新建卡片时销售那边打不开会话历史
      // （报价助手按会话号取历史，技术项目号在那边不存在），客户也只剩技术侧填过的。
      const linked = { task: '回到了原来那张报价卡片（按「新增工艺」任务认回）',
                       session: '回到了原来那张报价卡片（按需求单里记的报价会话号认回）' }[crData.linked_by];
      card.log([`报价卡片进入第 ${handoff.next_step_no || 3} 步「${handoff.next_step_name || '定价-利润加成'}」`,
        `  ${handoff.returned_to_sender ? '已退回给' + (handoff.target_name || '发起人')
                                        : '已通知' + (handoff.target_role_name || '销售经理')}`,
        ...(linked ? [`  ${linked}`] : []),
        ...(crData.new_card ? ['  未认回原报价卡片，已新建一张'] : []),
        crSourceLine(source, crTaskId),
        ...(crData.handoff_id ? [`  交接编号 ${crData.handoff_id}`] : []),
        ...(fallback ? [`  主数据未写入（${fallback.reason}），改用临时编码 ${fallback.number}`] : [])]);
      crSay(`成本已确认并回传销售经理继续报价：卡片进入「${handoff.next_step_name || '定价-利润加成'}」。`
        + (crData.handoff_id ? `\n交接编号 ${crData.handoff_id}。` : '')
        + (crData.already_sent ? '\n（这一版已经回传过，沿用已有交接，没有重复建任务。）' : '')
        + (crData.new_card
            ? `\n⚠ 这单没能认回原来那张报价卡片（需求单里既没有来源任务号、也没有报价会话号），`
              + `系统新建了一张。销售在报价里打不开这张卡片的对话历史，客户信息也只有技术侧填过的部分`
              + ` —— 请让销售从他自己那张报价单继续，或补上需求单里的报价来源。`
            : '')
        + (fallback ? `\n⚠ 主数据暂时写不进去，本次用了临时成品编码 ${fallback.number}。` : ''));
    } else {
      const returned = crData.returned || {};
      const source = crData.source_task || {};
      card.log([`任务 ${returned.task_no || ''} 已发给${returned.target_role_name || '工艺经理'}`,
        `  落点：第 5 阶段「工艺评估报告」（stage=summary）`,
        `  随包带上参数、工艺路线、零件成本、组装成本与确认信息`,
        crSourceLine(source, crTaskId),
        ...(crData.handoff_id ? [`  交接编号 ${crData.handoff_id}`] : [])]);
      crSay(`已提交给${returned.target_role_name || '工艺经理'}确认`
        + `（任务 ${returned.task_no || ''}）。他会进入第 5 阶段做最终工艺确认、汇总、审核与发布。`
        + (crData.handoff_id ? `\n交接编号 ${crData.handoff_id}。` : '')
        + (crData.already_sent ? '\n（同一版已经交过，沿用上一次交接，没有重复建任务。）' : ''));
    }
    card.done(true);
    crStatus(`${labels[kind]}完成`);
    crPublishTask('task-completed', { action:opAction, taskId: opTask, label: labels[kind],
                                      status: 'succeeded' });
    return true;
  } catch (error) {
    card.done(false, error.message || '失败');
    crStatus(`${labels[kind]}失败：${error.message}`, true);
    crToast(error.message || `${labels[kind]}失败`, true);
    // 回传/交接失败是报价侧收不到的那一类：必须常驻 + 带追踪 ID。
    crShowFailure('handoff_failed', error.message || `${labels[kind]}失败`, error.trace_id);
    crPublishTask('task-failed', { action:opAction, taskId: opTask, label: labels[kind],
                                   status: 'failed', error: error.message || '失败' });
    return false;
  } finally {
    crBusy = false;
    crRender();
  }
}

/* 4 成本测算对工艺经理的唯一出口：把工艺与整机参数交给报价人员做成本测算。
   复用 3 组装与整合的既有出口 POST /integration/send-to-finance（同一 service、同一闸门、
   同一对外调用）；收件人留空由报价侧落到默认角色（成本测算＝报价人员），所以这里
   不需要重写 3 组装与整合的派发弹窗，也不新建第二套发送实现。 */
async function crSendToFinance() {
  if (!crData || crData.verification_pending) { crStatus(crConfirmBlocker(), true);return false; }
  if (crBusy) return { ok: false, error: { code: 'busy', message: '正在处理，请稍候。' } };
  crBusy = true;
  crRender();
  crStatus('发送给报价人员中…');
  // 用户点按钮触发：先出用户气泡，再出执行卡。
  if (typeof crUserSay === "function") crUserSay('确认工艺后发送给报价人员做成本测算。');
  const taskKey = 'cost-send-to-finance';
  const card = crCard('发送给报价人员');
  crPublishTask('task-progress', { taskId: taskKey, label: '发送给报价人员',
                                   progress: '发送给报价人员中…' });
  try {
    const body = {
      product_name: $cr('crProductName')?.value.trim() || '',
      note: $cr('crNote')?.value.trim() || '',
    };
    crData = await api(
      `/api/projects/${encodeURIComponent(crPid)}/integration/send-to-finance`,
      { method: 'POST', body: JSON.stringify(body) });
    const finance = crData.finance || {};
    card.log([`任务 ${finance.task_no || ''} 已发给${finance.target_role_name || '报价人员'}`,
      '  随包带上整机参数、工艺路线与用量',
      '  落点：本步（4 成本测算）']);
    crSay(`已发送给${finance.target_role_name || '报价人员'}做成本测算`
      + `（任务 ${finance.task_no || ''}）。`);
    card.done(true);
    crStatus('已发送给报价人员');
    crPublishTask('task-completed', { taskId: taskKey, label: '发送给报价人员',
                                      status: 'succeeded' });
    return { ok: true };
  } catch (error) {
    const message = (error && error.message) || '发送给报价人员失败';
    card.done(false, message);
    crStatus(`发送给报价人员失败：${message}`, true);
    crToast(message, true);
    crPublishTask('task-failed', { taskId: taskKey, label: '发送给报价人员',
                                   status: 'failed', error: message });
    return { ok: false, error: { code: 'send-to-finance-failed', message: message } };
  } finally {
    crBusy = false;
    crRender();
  }
}

/* --------------------------------------------------------------- 测算 */
async function crRunPart(partId, quantity) {
  if (!crData || crData.verification_pending) { crStatus(crConfirmBlocker(), true);return false; }
  if (crData?.packaging_cost) {
    return crRunPackagingLedger();
  }
  if (crBusy) return false;
  crBusy = true;
  crRender();
  const label = `零件成本 ${partId}`;
  // 用户点按钮触发：先出用户气泡，再出执行卡。
  if (typeof crUserSay === "function") crUserSay(`测算零件 ${partId} 的成本。`);
  const card = crCard(`零件成本 · ${partId}`);
  crStatus(`${partId} 测算中…`);
  let taskKey = `cost-part-${partId}`;
  try {
    const submitted = await api(
      crUrl(`/parts/${encodeURIComponent(partId)}?quantity=${quantity || 1}`),
      { method: 'POST' });
    taskKey = String(submitted.task_id || taskKey);
    crPublishTask('task-progress', { taskId: taskKey, label: label, status: 'running',
                                     progress: `${partId} 已提交，正在测算…` });
    const result = await crPollTask(taskKey, card, label);
    // Business-part jobs return a single conclusion, not the whole review payload.
    // Re-read the version-checked aggregate rather than replacing the board with it.
    crData = Array.isArray(result?.parts) ? result : await api(crUrl());
    card.done(true);
    crStatus(`${partId} 已测算`);
    crPublishTask('task-completed', { taskId: taskKey, label: label, status: 'succeeded' });
    return true;
  } catch (error) {
    const interrupted = crTaskInterrupted(error);
    const message = error.message || '失败';
    card.done(interrupted ? 'interrupted' : false, message);
    crStatus(interrupted ? `${partId} 测算已中断：${message}` : `${partId} 测算失败：${message}`, !interrupted);
    crToast(message, true);
    // 中断也是关键失败：常驻块要出来（toast 会消失，用户回头看不到原因）。
    crShowFailure(interrupted ? 'interrupted' : 'task-failed', message, error.trace_id);
    crPublishTask('task-failed', { taskId: taskKey, label: label,
                                   status: interrupted ? 'interrupted' : 'failed',
                                   code: interrupted ? 'interrupted' : 'task-failed',
                                   error: message });
    return false;
  } finally {
    crBusy = false;
    crRender();
  }
}

/** 逐件跑。串行是有意的：并行会把一次要花钱的调用变成 N 次同时打出去。
 *
 *  一件失败**不再提前停**：后面的零件照样一次跑完，最后交一份结构化结果
 *  （谁来决定要不要继续跑整机成本、要不要给「仅重试失败项」）。一票否决会让用户
 *  遇到「P-002 失败 → P-003~P-005 连试都不试，只能一个个点」。
 *  `onlyIds` 给定时只跑这些零件（「仅重试失败项」复用同一份逻辑，不重算已成功件）。 */
async function crRunParts(onlyMissing = false, onlyIds = null) {
  if (!crData || crData.verification_pending) { crStatus(crConfirmBlocker(), true);return false; }
  if (crData?.packaging_cost) return crRunPackagingLedger();
  const wanted = (Array.isArray(onlyIds) && onlyIds.length)
    ? new Set(onlyIds.map(id => String(id))) : null;
  const rows = (crData?.parts || []).filter(row =>
    (!wanted || wanted.has(String(row.id))) && (!onlyMissing || !row.has_cost));
  // 兜底：页签里一个零件都不缺时按钮写的是「重算全部零件」，onlyMissing 不能把整批
  // 变成空跑；只有显式给了 onlyIds 时，筛空就是真的没得跑。
  const targets = (rows.length || wanted) ? rows : (crData?.parts || []);
  const summary = { attempted: 0, succeeded: 0, failed: 0, skipped: 0, failures: [] };
  for (const row of targets) {
    summary.attempted += 1;
    await crRunPart(row.id, row.quantity);
    if (crData?.parts?.find(item => item.id === row.id)?.has_cost) {
      summary.succeeded += 1;
      continue;
    }
    summary.failed += 1;
    summary.failures.push({ id: row.id, part_id: row.id,
                            name: row.name || row.id,
                            message: '没算出结果，需补参数或明细' });
    crSay(`${row.id} 没算出结果，先记下来 —— 其余零件继续跑，最后可以只重试失败项。`);
  }
  // 失败清单留给「仅重试失败项」：只重跑这些零件，已成功的不再花第二次钱。
  globalThis.__techCostFailures = summary.failures.map(item => Object.assign({}, item));
  return summary;
}

async function crRunAssembly() {
  if (!crData || crData.verification_pending) { crStatus(crConfirmBlocker(), true);return false; }
  if (crBusy) return false;
  crBusy = true;
  crRender();
  const label = crData?.packaging_cost ? '包装公式整单成本' : '组装成本';
  // 用户点按钮触发：先出用户气泡，再出执行卡。
  if (typeof crUserSay === "function") crUserSay(crData?.packaging_cost ? '刷新同一份包装公式成本账，更新单件与整单成本。' : '测算整机组装成本。');
  const card = crCard(label);
  crStatus(`${label}测算中…`);
  let taskKey = 'cost-assembly';
  try {
    const submitted = await api(crUrl('/assembly'), { method: 'POST' });
    taskKey = String(submitted.task_id || taskKey);
    crPublishTask('task-progress', { taskId: taskKey, label: label, status: 'running',
                                     progress: '整机成本已提交，正在测算…' });
    crData = await crPollTask(taskKey, card, label);
    const partial = Boolean(crData?.packaging_cost && !(crData.ready || crData.estimate_ready));
    card.done(partial ? 'partial' : true);
    const message = partial ? '公式成本已生成，但存在过期、缺失或对账问题，请查看明细。'
      : crData?.estimate_ready ? '包装成本估算已完成，可以确认内部成本。' : `${label}已测算`;
    crStatus(message);
    crPublishTask(partial ? 'task-partial' : 'task-completed', { taskId: taskKey, label: label, status: partial ? 'partial' : 'succeeded', message });
    return true;
  } catch (error) {
    const interrupted = crTaskInterrupted(error);
    const message = error.message || '失败';
    card.done(interrupted ? 'interrupted' : false, message);
    crStatus(interrupted ? `组装成本测算已中断：${message}` : `组装成本测算失败：${message}`, !interrupted);
    crToast(message, true);
    crPublishTask('task-failed', { taskId: taskKey, label: label,
                                   status: interrupted ? 'interrupted' : 'failed',
                                   code: interrupted ? 'interrupted' : 'task-failed',
                                   error: message });
    return false;
  } finally {
    crBusy = false;
    crRender();
  }
}

async function crRunPackagingLedger() {
  if (!crData || crData.verification_pending) { crStatus(crConfirmBlocker(), true);return false; }
  if (crBusy) return false;
  if (await crSaveNote() === false) {
    const message = '无法保存核算输入，未提交成本测算';
    crPublishTask('task-failed', {message, status:'failed', error:message});
    return {attempted:0, succeeded:0, failed:1, failures:[{message}], skipped:0};
  }
  const done = await crRunAssembly();
  const failures = (crData?.counts?.missing || []).map(id => ({id, part_id:id, message:'当前成本账没有有效明细'}));
  globalThis.__techCostFailures = failures;
  // 不切换用户当前页签；同一账重算一次，当前明细刷新即可。
  crRender();
  return {attempted:crData?.counts?.parts || 0, succeeded:done ? crData?.counts?.parts_costed || 0 : 0,
    failed:failures.length || (done ? 0 : 1), failures, skipped:0};
}

async function crRunAll() {
  if (!crData || crData.verification_pending) { crStatus(crConfirmBlocker(), true);return false; }
  if (crData?.packaging_cost) return crRunPackagingLedger();
  await crSaveNote();
  crSay('一键测算全部成本：先把每个零件算出来，再算整机（它要引用零件的单件成本）。本步不联网。');
  const summary = await crRunParts(false);
  const failed = Number(summary?.failed) || 0;
  if (failed > 0) {
    // 整机成本依赖全部零件的单件成本：有缺口就**不跑**，也不假装算完 ——
    // 但已经算出来的零件成果照常保留，用户点「仅重试失败项」只补缺的那几个。
    const ids = (summary.failures || []).map(item => item.id || item.part_id).join('、');
    const message = `还有 ${failed} 个零件没算出成本（${ids}）：整机成本先不跑，`
      + '补齐参数或明细后点「仅重试失败项」重算这几个零件。';
    crSay(message);
    crStatus(`成本测算部分完成：成功 ${summary.succeeded}、失败 ${failed}`, true);
    crPublishTask(summary.succeeded > 0 ? 'task-partial' : 'task-failed',
      { total: summary.attempted, succeeded: summary.succeeded, failed: failed,
        skipped: summary.skipped, failures: summary.failures, message: message });
    return summary;
  }
  crTab = 'assembly';
  await crRunAssembly();
  crTab = 'total';
  crRender();
  const counts = crData?.counts || {};
  crSay((counts.zero || []).length
    ? `测算完成，但这些行是 0 元：${counts.zero.join('、')}，请重算或人工补明细后再确认。`
    : `测算完成。整机成本 ${crMoney((crData?.final || {}).total)} 元/台，`
      + `核对无误后点「确认成本」，再选择去向。`);
  return summary;
}

/** 仅重试失败项：只把上一轮失败的零件交给同一份逐件链路，已成功件不重跑（不重复计费）。 */
async function crRetryFailed() {
  if (crData?.packaging_cost) return crRunPackagingLedger();
  const remembered = globalThis.__techCostFailures || [];
  const ids = remembered.map(item => String(item.id || item.part_id || '')).filter(Boolean);
  if (!ids.length) {
    crSay('没有需要重试的零件。');
    return { attempted: 0, succeeded: 0, failed: 0, skipped: 0, failures: [] };
  }
  crSay(`仅重试失败项：${ids.join('、')}（已算出成本的零件不重跑，不再重复计费）。`);
  const summary = await crRunParts(false, ids);
  const failed = Number(summary?.failed) || 0;
  if (failed > 0) {
    const message = `重试后仍有 ${failed} 个零件没算出成本，整机成本继续不跑。`;
    crSay(message);
    crStatus(`重试后仍有失败：成功 ${summary.succeeded}、失败 ${failed}`, true);
    crPublishTask(summary.succeeded > 0 ? 'task-partial' : 'task-failed',
      { total: summary.attempted, succeeded: summary.succeeded, failed: failed,
        skipped: summary.skipped, failures: summary.failures, message: message });
    return summary;
  }
  crTab = 'assembly';
  await crRunAssembly();
  crTab = 'total';
  crRender();
  const total = (crData?.final || {}).total;
  const totalText = total == null ? '—' : String(total);
  crSay(`失败项已补算完成（成功 ${summary.succeeded} 个），整机成本 ${totalText} 元/台，`
    + '核对无误后点「确认成本」。');
  crPublishTask('task-completed', { total: summary.attempted, succeeded: summary.succeeded,
                                    failed: 0, skipped: summary.skipped, failures: [] });
  return summary;
}

async function crConfirmCost(waiver = null) {
  if (!crData || crData.verification_pending) { crStatus(crConfirmBlocker(), true);return false; }
  if (crBusy) return false;
  crBusy = true;
  crRender();
  crUserSay('确认当前成本。');
  crPublishTask('task-progress', { taskId: 'cost-confirm', label: '确认成本',
                                   progress: '正在确认成本…' });
  try {
    // 带着缺口确认时把签字交给后端：它按服务端算出的缺口落库，
    // 同一批缺口下次不再拦人。没有缺口时原样提交空请求体。
    crData = await api(crUrl('/confirm'), {
      method: 'POST',
      body: JSON.stringify(waiver ? { waiver } : {}),
    });
    const signed=crData.review?.confirmation_mode==='internal_estimate';
    crStatus(signed?'成本已签字确认（内部暂估）':'成本已确认');
    crToast(signed?'成本已签字确认（内部暂估）':'成本已确认');
    crSay(signed?'成本已签字放行，缺口与估算依据仍保留，可继续内部流程；正式写库或对外发布仍需核对成本。'
      :'成本已确认。现在可以写入数据库、回传销售经理继续报价，或提交工艺经理确认（第 5 阶段）。');
    crPublishTask('task-completed', { taskId: 'cost-confirm', label: '确认成本',
                                      status: 'succeeded' });
    return true;
  } catch (error) {
    crStatus(`确认失败：${error.message}`, true);
    crToast(error.message || '确认失败', true);
    crPublishTask('task-failed', { taskId: 'cost-confirm', label: '确认成本',
                                   status: 'failed', error: error.message || '确认失败' });
    return false;
  } finally {
    crBusy = false;
    crRender();
  }
}

async function crSaveNote() {
  if (!crData || crData.verification_pending) { crStatus(crConfirmBlocker(), true);return false; }
  if (crData?.packaging_cost) {
    const quantity = Number($cr('crQuantity').value);
    if (!Number.isInteger(quantity) || quantity <= 0) {
      crToast('请填写真实的正整数报价数量，不能把缺失批量默认成1。', true);
      return false;
    }
  }
  try {
    crData = await api(crUrl(''), {
      method: 'PUT',
      body: JSON.stringify({
        note: $cr('crNote').value.trim(),
        quantity: Math.max(1, parseInt($cr('crQuantity').value, 10) || 1),
      }),
    });
    crStatus('说明已保存');
    return true;
  } catch (error) { crToast(error.message || '保存失败', true); return false; }
}

/* --------------------------------------------------------------- 模型设置 */
let crPop = null;
function crClosePop() {
  if (!crPop) return;
  crPop.remove();
  crPop = null;
  document.removeEventListener('click', crClosePop);
}
function crOpenSettings(anchor) {
  crClosePop();
  const pop = document.createElement('div');
  pop.className = 'oc-pop oc-settings';
  pop.addEventListener('click', event => event.stopPropagation());
  const host = document.createElement('div');
  host.className = 'llm-set-host';
  pop.append(host);
  document.body.append(pop);
  const rect = anchor.getBoundingClientRect();
  pop.style.top = `${Math.max(8, Math.min(rect.bottom + 6, window.innerHeight - pop.offsetHeight - 12))}px`;
  pop.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - pop.offsetWidth - 12))}px`;
  crPop = pop;
  setTimeout(() => document.addEventListener('click', crClosePop), 0);
  if (!window.LlmSettingsPanel) {
    host.innerHTML = '<div class="llm-set-status err">模型设置面板未加载</div>';
    return;
  }
  window.LlmSettingsPanel.mount(host, {
    onSaved: settings => { crSetModelLabel(settings); crToast('模型设置已保存，全局生效。'); },
  });
}
function crSetModelLabel(settings) {
  const pill = $cr('crModelPill');
  if (!pill) return;
  // 唯一模型口径：与 assembly-integration.js / agent-chat.js 一致，只读报价
  // /api/settings 的单一 model + options。
  const options = settings?.options || [];
  const modelId = String(settings?.model || '').trim();
  const option = options.find(item => item && item.id === modelId);
  pill.querySelector('[data-model-name]').textContent =
    (option && option.label) || modelId || '未配置模型';
  pill.title = `当前模型：${(option && option.label) || modelId || '未配置模型'}`;
}
async function crLoadModelLabel() {
  if (!window.LlmSettingsPanel) { crSetModelLabel(null); return; }
  try { crSetModelLabel(await window.LlmSettingsPanel.load()); }
  catch { $cr('crModelPill')?.querySelector('[data-model-name]').replaceChildren('未连接'); }
}

/* --------------------------------------------------------------- 启动 */
function crBind() {
  document.querySelectorAll('[data-cr-tab]').forEach(button => {
    button.onclick = () => { crTab = button.dataset.crTab; crRender(); };
  });
  $cr('crGoParts').onclick = () => { crTab = 'parts'; crRender(); };
  $cr('crGoAssembly').onclick = () => { crTab = 'assembly'; crRender(); };
  $cr('crGoTotal').onclick = () => { crTab = 'total'; crRender(); };
  $cr('crModelPill').onclick = event => { event.stopPropagation(); crOpenSettings(event.currentTarget); };
  $cr('crRunAll').onclick = () => crRunAll();
  if ($cr('crRetryFailed')) $cr('crRetryFailed').onclick = () => crRetryFailed();
  if ($cr('crSendToFinance')) $cr('crSendToFinance').onclick = () => crSendToFinance();
  // 右看板这颗与左侧操作栏是同一步的两颗按钮：闸门只有一份，这里只是取出来调用。
  $cr('crConfirm').onclick = () => (crConfirmGate ? crConfirmGate() : crConfirmCost());
  $cr('crWriteDb').onclick = () => crRunOp('material-write');
  $cr('crToQuote').onclick = () => crRunOp('send-to-quote');
  $cr('crReturn').onclick = () => crRunOp('return-to-process');
  $cr('crNote').onchange = () => crSaveNote();
  $cr('crQuantity').onchange = () => crSaveNote();
  $cr('crPrev').onclick = () => window.CadWorkflowNavigation?.navigate(crData?.packaging_cost?'2.1':'3.1');
  $cr('crNext').onclick = () => window.CadWorkflowNavigation?.navigate('5.1');
}

async function crReadCostData(timeoutMs = 20000, suffix = '?view=summary', parentSignal = null) {
  const controller=new AbortController();
  const abort = () => controller.abort();
  if(parentSignal?.aborted)controller.abort();
  parentSignal?.addEventListener('abort',abort,{once:true});
  const timer=setTimeout(()=>controller.abort(),timeoutMs);
  try { return await api(crUrl(suffix),{signal:controller.signal}); }
  catch(error) {
    if (error.name==='AbortError') {
      throw Object.assign(new Error('成本读取超时，请重试；不代表未测算或清单为空。'),{code:'cost-read-timeout'});
    }
    throw error;
  } finally { clearTimeout(timer);parentSignal?.removeEventListener('abort',abort); }
}

const crLoadCoordinator = CPQCostReviewLoader.create({
  readSaved: signal => crReadCostData(20000, '?view=saved', signal),
  readVerified: signal => crReadCostData(20000, '?view=summary', signal),
  render: data => {
    const first = !crData;
    crData = data;
    if(first){
      $cr('crNote').value = crData.review?.note || '';
      $cr('crQuantity').value = crData.packaging_cost ? (crData.quote_quantity ?? '') : crData.quantity || 1;
      crTab = crRequestedView || (crData.ready || crData.estimate_ready ? 'total' : (crData.counts?.missing || []).length ? 'parts' : 'assembly');
    }
    crRender();
    crStatus(crData.verification_pending ? '已显示保存的成本，正在核验…'
      : crReadOnly() ? '只读：本步归报价人员' : crData.review?.confirmed ? '成本已确认' : '就绪');
  },
  failed: error => {
    if(!crData)$cr('crBody').innerHTML = `<div class="inline-empty error">成本读取失败：${esc(error.message)}</div>`;
    crStatus(`成本读取或核验失败：${error.message}；请重新核验，已显示的历史金额仍保留。`,true);
    if(!crData){
      const retry=document.createElement('button');retry.className='inline-action';retry.textContent='重试读取';
      retry.onclick=()=>crStart();$cr('crBody').appendChild(retry);
    } else {
      document.getElementById('crVerificationRetry')?.remove();
      const warning=document.createElement('div');warning.id='crVerificationRetry';warning.className='inline-card';
      const text=document.createElement('div');text.className='inline-hint';
      text.textContent='当前展示已保存的成本，核验尚未完成；确认与回传暂不可用。';
      const retry=document.createElement('button');retry.className='inline-action';retry.textContent='重试核验';
      retry.onclick=()=>crStart();warning.append(text,retry);$cr('crBody').prepend(warning);
    }
  }
});

async function crStart() {
  if(crBusy || crDeferredBusy)return;
  if(crData){crData.verification_pending=true;crRender();}
  if (!crPid && crTaskId) {
    // URL 没带 project（报价人员从待办直接进入）：用 task_id 走共享模块唯一恢复项目身份。
    // 关联 0 个 / 多个不同项目、接口读不到 —— 都停下来提示，不加载任何项目数据，
    // 也绝不退回上一次打开的项目。
    try {
      const recovered = await TechProjectContext.fromTask(crTaskId, { token: crToken() });
      crPid = recovered.project;
    } catch (error) {
      const message = (error && error.message) || '任务信息读取失败，无法确定所属项目。';
      crToast(message, true);
      crStatus(message, true);
      $cr('crBody').innerHTML = `<div class="inline-empty error">${esc(message)}</div>`;
      return;
    }
  }
  if (!crPid) { if(window.TechEmbed&&window.TechEmbed.embedded){window.TechEmbed.exitToTechHome();return;} location.href = 'home.html'; return; }
  crBind();
  if(!crData){
    ['crRunAll','crConfirm','crWriteDb','crToQuote','crReturn','crSendToFinance','crRetryFailed','crNote','crQuantity'].forEach(id=>{
      const node=$cr(id);if(node)node.disabled=true;
    });
  }
  crUser = (window.cpqAuth && window.cpqAuth.user && window.cpqAuth.user()) || null;
  if (!crUser && window.cpqAuth && window.cpqAuth.refresh) {
    // 首屏可能还没拉到登录态：等它一次，别把有权限的人误判成只读。
    void Promise.resolve().then(()=>window.cpqAuth.refresh()).then(()=>{
      crUser = (window.cpqAuth.user && window.cpqAuth.user()) || null;
      if(crData)crRender();
    }).catch(()=>{});
  }
  if (!crUser) {
    // 独立打开（只有技术工艺登录态）时补一个第二来源：身份名要能出现在只读原因里。
    const ssoState = (window.CpqSso && typeof window.CpqSso.state === 'function'
      && window.CpqSso.state()) || {};
    crUser = ssoState.user || null;
  }
  $cr('crProject').textContent = `项目 ${crPid}`;
  crLoadModelLabel();
  if(!crStart.replayed){crStart.replayed=true;void crReplayTimeline();}
  return await crLoadCoordinator.load();
}

crStart();

/* 身份核对完（CpqSso 拿到 can_cost）后翻一次：主按钮在「发送给报价人员」与报价人员动作之间切换，
   页内的报价人员按钮组同步显隐 —— 不能等用户再点一次才变。 */
document.addEventListener('cpq-sso-ready', () => {
  if (crData) crRender();
  crPublishState();
});

/* 统一看板协议：4 成本测算的测算与确认成本注册成语义化动作，内部页签注册成语义化视图。 */
(function crRegisterTechBoardActions() {
  if (!window.TechBoardRuntime || typeof window.TechBoardRuntime.registerActions !== 'function') return;
  const crSetTab = (name) => { crTab = name; crRender(); };
  // 重新拉取并渲染（复用既有读取路径），供 Agent 改完说明 / 确认 / 去向之后刷新看板。
  const crRefresh = async () => {
    if(crBusy || crDeferredBusy)return {ok:false,error:{code:'busy',message:'正在处理，请稍候'}};
    return await crStart();
  };
  // 三个去向动作共用：各自复用既有 crRunOp(kind)（material-write / send-to-quote /
  // return-to-process），不复制任何对外调用。
  const crOpAction = (kind, label, role, order) => ({
    label: label,
    role: role || 'aux',
    order: order == null ? null : order,
    deferred: true,
    run: () => {
      if (crBusy || crDeferredBusy) return {ok:false,error:{code:'busy',message:'正在处理，请稍候。'}};
      const action={ 'material-write':'writeCostReviewMaterial', 'send-to-quote':'sendCostReviewToQuote',
        'return-to-process':'returnCostReviewToProcess' }[kind];
      crLastSettle=null;
      crRunOp(kind).then(ok => {
        crSettleIfNeeded(ok ? 'task-completed' : 'task-failed',action,
          ok ? {status:'succeeded'} : {status:'failed',error:crLastSettle?.message || `${label}失败，请查看看板提示。`});
      }).catch(error => crSettleIfNeeded('task-failed',action,{status:'failed',error:error.message || `${label}失败`}));
      return {ok:true};
    },
    // 非报价人员身份（工艺经理）不占操作栏：这一页他只有「发送给报价人员」一个出口。
    getState: () => ({ visible: !crReadOnly(), enabled: true, busy: Boolean(crBusy || crData?.verification_pending) }),
  });
  window.TechBoardRuntime.registerActions({
    // 4 成本测算是报价人员的步骤：工艺经理打开这一页时五颗报价人员动作一个也点不动（crReadOnly 全挡），
    // 他真正该做的只有一件 —— 把工艺与整机参数交给报价人员。所以非报价人员身份下唯一可见的主按钮
    // 是它；报价人员动作注册与 run 都保留（Agent / 看板仍可调用），只是不占用户操作栏。
    sendCostReviewToFinance: {
      label: '发送给报价人员',
      order: 5,
      deferred: true,
      run: () => crSendToFinance(),
      // role 只由 getState() 决定（条目上的静态 role 是运行时读不到的死元数据，
      // 4 成本测算一律不写）；enabled 只表达「这一步有这个动作」，忙闲交给 busy。
      getState: () => ({ visible: crReadOnly(), enabled: true, busy: Boolean(crBusy || crData?.verification_pending),
                         role: 'primary' }),
    },
    runCostReview: {
      label: '一键测算全部成本',
      role: 'aux',
      order: 10,
      deferred: true,
      run: () => {
        if (crData?.verification_pending) return {ok:false,error:{code:'verification-pending',message:crConfirmBlocker()}};
        if (crBusy) return { ok: false, error: { code: 'busy', message: '正在测算，请稍候。' } };
        if (crDeferredBusy) return { ok: false, error: { code: 'busy', message: '正在测算，请稍候。' } };
        // 逐件测算 + 整机汇总要跑很多轮模型调用：只启动，秒级回执。
        crDeferredBusy = true;
        crLastSettle = null;
        window.TechBoardRuntime.updateActionState('runCostReview', { busy: true });
        crRunAllInBackground();
        return { ok: true };
      },
      // 没算全时它就是 4 成本测算的主按钮；算全之后让位给「确认成本」。
      getState: () => ({ visible: !crReadOnly(), enabled: true, busy: Boolean(crBusy || crData?.verification_pending),
                         role: !crCostsComplete() ? 'primary' : 'aux' }),
    },
    confirmCostReview: {
      label: '确认成本',
      role: 'aux',
      order: 20,
      // 缺项时要弹确认框等人点「仍要继续」—— 这段等待不能算进桥的 20s 超时，
      // 所以 run 只启动后台链路并立即回执；成败由链路自己播报（本页状态位 + 普通会话输出）。
      deferred: true,
      /* 「确认成本」的闸门实现 —— 全页唯一一份。右看板那颗「确认成本」与左侧操作栏是同一步
         的两颗按钮，所以注册时把这一段交给 crConfirmGate 指针，两处共用、不各写一遍。
         缺口分两级：只读身份 crReadOnlyWhy() 与「一个零件都没有」是硬拦，不给「仍要继续」
         的选项；其余缺口（未算零件 / 整机未算 / 算出来是 0 元）先由 crConfirmBlocker()
         取文案、crAskProceed() 弹一次「仍要继续」，点了才带着签字走 crConfirmCost(waiver)；
         已经签过字的同一批缺口不再问第二遍（crConfirmGaps().covered）。 */
      gate: (() => {
        const gate = async () => {
          if (crData?.verification_pending) return {ok:false,error:{code:'verification-pending',message:crConfirmBlocker()}};
          if (crReadOnly()) {
            const why = crReadOnlyWhy();
            crStatus(why, true);
            return { ok: false, error: { code: 'forbidden', message: why } };
          }
          if (!((crData?.counts || {}).parts)) {
            const why = '还没有零件可以确认，请先完成成本测算';
            crStatus(why, true);
            return { ok: false, error: { code: 'not-ready', message: why } };
          }
          const why = crConfirmBlocker();
          const gaps = crConfirmGaps();
          let waiver = null;
          if (why && gaps.covered) {
            // 这批缺口上一环节已经签过字（后端落库的那份）：不再弹第二次，只把风险说清楚。
            const signed = gaps.waiver || {};
            crSay(`这批缺口已经签过字，不再重复询问：${gaps.text}`
              + `签字：${signed.waived_by || '本人'}`
              + `${signed.waived_at ? `（${signed.waived_at}）` : ''}`
              + `${signed.reason ? `，事由：${signed.reason}` : ''}。`);
          } else if (why) {
            const go = await crAskProceed(
              `${why}。\n\n成本没算齐就确认，汇总里会带着这几处缺口。确定要继续吗？`);
            if (!go) {
              crStatus(`已取消：${why}`, true);
              return { ok: false, error: { code: 'not-ready', message: why } };
            }
            // 点「仍要继续」= 人的签字：缺口以后端算出的为准，原因留空由服务端补默认原因。
            waiver = {};
          }
          // 没有缺口（或已被签字覆盖）时就是既有那条路径：不带签字直接确认。
          const done = waiver ? await crConfirmCost(waiver) : await crConfirmCost();
          return done ? { ok: true }
            : { ok: false, error: { code: 'confirm-failed', message: '确认成本失败，请查看右侧看板提示。' } };
        };
        crConfirmGate = gate;
        return gate;
      })(),
      run: () => {
        Promise.resolve(crConfirmGate()).then((result) => {
          if (result && result.ok === true) return;
          const message = (result && result.error && result.error.message)
            || '确认成本失败，请查看右侧看板提示。';
          crStatus(message, true);
          crSay(`⚠ ${message}`);
        }).catch((error) => {
          const message = (error && error.message) || '确认成本失败，请稍后重试。';
          crStatus(message, true);
          crSay(`⚠ ${message}`);
        });
        return { ok: true };
      },
      // 算全之后它就是 4 成本测算的主按钮；没算全也一直可见可点，点了由闸门给真实原因。
      getState: () => ({ visible: !crReadOnly(), enabled: true, busy: Boolean(crBusy || crData?.verification_pending),
                         role: crCostsComplete() ? 'primary' : 'aux' }),
    },
    // Agent 改完说明 / 确认 / 去向之后让看板重新拉取并渲染。
    refreshCostReview: {
      label: '刷新成本看板',
      role: 'aux',
      order: 60,
      silent: true,
      run: async () => crRefresh(),
      // 只退出左侧栏：刷新仍由 refresh-data 命令与 Agent 工具走 executeAction 触发。
      getState: () => ({ visible: false, enabled: true, busy: Boolean(crBusy) }),
    },
    // 左侧 Agent 请求跑某一环节：复用既有 crRunPart / crRunAssembly / crRunAll。
    costStep: {
      label: '运行成本测算',
      role: 'aux',
      order: 70,
      deferred: true,
      // 会真的跑起来：按这一次的 step / 零件号给左侧一条用户口吻的回声。
      prompt:(payload) => {
        const step = String((payload && payload.step) || '').toLowerCase();
        const partId = String((payload && payload.part_id) || '').trim();
        if (step === 'part') return partId ? `跑一下 ${partId} 的单件成本测算。` : '跑一下单件成本测算。';
        if (step === 'assembly') return '跑一下组装成本测算。';
        if (step === 'all') return '把所有零件的成本都算一遍。';
        if (step === 'retry') return '把上一轮没算成功的零件重新算一遍。';
        return '';
      },
      run: (payload) => {
        const step = String((payload && payload.step) || '').toLowerCase();
        const partId = String((payload && payload.part_id) || '').trim();
        if (step === 'part') {
          if (!partId) {
            return { ok: false, error: { code: 'missing-part',
                                         message: '缺少 part_id：请指定要测算的零件。' } };
          }
        } else if (step !== 'assembly' && step !== 'all' && step !== 'retry') {
          return { ok: false, error: { code: 'bad-step', message: 'step 只能是 part / assembly / all / retry' } };
        }
        if (crBusy || crDeferredBusy) {
          return { ok: false, error: { code: 'busy', message: '正在测算，请稍候。' } };
        }
        // 单件 / 整机 / 全量都是长任务：只启动后台链路，完成或失败由它自己上报。
        const quantity = Number((payload && payload.quantity) || 1);
        // retry 只重跑上一轮失败的零件（已成功件不重算、不重复计费），与「仅重试失败项」
        // 同一份实现 —— 左侧会话卡与页内按钮不各写一套。
        const work = step === 'all'
          ? () => crRunAll()
          : (step === 'retry'
            ? () => crRetryFailed()
            : (step === 'assembly'
              ? () => crRunAssembly().then((done) => (done ? { ok: true }
                  : { ok: false, error: { code: 'step-failed', message: '组装成本测算失败，请查看右侧看板提示。' } }))
              : () => crRunPart(partId, quantity).then((done) => (done ? { ok: true }
                  : { ok: false, error: { code: 'step-failed', message: `${partId} 测算失败，请查看右侧看板提示。` } }))));
        crDeferredBusy = true;
        crLastSettle = null;
        window.TechBoardRuntime.updateActionState('costStep', { busy: true });
        crCostStepInBackground(work);
        return { ok: true };
      },
      // 它是 Agent（RunCostReviewPart / Assembly / All）与内部链路的入口，仍然注册可执行；
      // 只是不再占用户左侧操作栏一颗按钮 —— 「一键测算全部成本」才是用户入口。
      getState: () => ({ visible: false, enabled: true, busy: Boolean(crBusy) }),
    },
    // 三个去向：复用既有 crRunOp，不新增对外调用。
    writeCostReviewMaterial: crOpAction('material-write', '写入数据库', 'aux', 30),
    sendCostReviewToQuote: crOpAction('send-to-quote', '回传销售经理继续报价', 'aux', 40),
    returnCostReviewToProcess: crOpAction('return-to-process', '提交工艺经理确认', 'aux', 50),
  });
  /* P4（Spec 批次 4 §2.6）：成本版本 / 是否暂估 / 缺口分类的**唯一来源**是后端
     `cost_display` 投影（packaging_observability.cost_display）；前端只展示，不另算分类。 */
  function crCostDisplayNote(costDisplay) {
    if (!costDisplay) return "";
    var gaps = costDisplay.gaps || {};
    var detail = Object.keys(gaps).map(function (name) { return name + " " + gaps[name]; });
    return "成本版本 v" + costDisplay.version
      + (costDisplay.is_estimate ? "（暂估）" : "")
      + "；缺口 " + (costDisplay.gap_total || 0) + " 项"
      + (detail.length ? "（" + detail.join("、") + "）" : "");
  }
  window.CPQ_COST_DISPLAY_NOTE = crCostDisplayNote;

  window.TechBoardRuntime.registerViews({
    parts: { run: () => crSetTab('parts'), getState: () => ({ active: crTab === 'parts' ? 'parts' : null }) },
    assembly: { run: () => crSetTab('assembly'), getState: () => ({ active: crTab === 'assembly' ? 'assembly' : null }) },
    total: { run: () => crSetTab('total'), getState: () => ({ active: crTab === 'total' ? 'total' : null }) },
    // 「整合参数」已归位第 3 阶段「组装与整合 · 3.2 参数推荐」，本步不再有对应看板。
    // 这里只留一个显式拒绝的兼容别名：旧调用会拿到可识别的失败，而不是静默什么都不做，
    // 也不会打开一个已经不存在的页签。
    params: {
      run: () => ({ ok: false, error: { code: 'moved-to-integration',
        message: '「整合参数」在第 3 阶段「组装与整合 · 3.2 参数推荐」，本步只保留成本页签。' } }),
      getState: () => ({ visible: false, active: null }),
    },
  });
})();
