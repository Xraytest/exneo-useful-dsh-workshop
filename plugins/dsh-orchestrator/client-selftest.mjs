// dsh-orchestrator client.js 无头渲染自测：fake React hooks + fake fetch。
// 照 dsh-workbench 的 client-selftest 模式（settle/walk/findNodes/textOf），不依赖
// host：六条 HTTP 路由全部走本地 mock。扩展点：useEffect 依赖变化时先跑上一次
// cleanup（对齐 React 语义），用于验证 runs tab 的 5s 定时器在切走时被清理。
import { fileURLToPath } from 'node:url';

const CLIENT = new URL('./client.js', import.meta.url);
let captured = null;
globalThis.window = { __ModuleLoader__: { load: (def) => { captured = def; } } };
const listeners = { mousedown: [], keydown: [] };
globalThis.document = {
  head: { appendChild() {} },
  createElement: () => ({ set textContent(v) { this._t = v; } }),
  addEventListener(kind, fn) { (listeners[kind] ??= []).push(fn); },
  removeEventListener(kind, fn) { (listeners[kind] ??= []).filter((f) => f !== fn); },
  getElementById: () => null,
};

// ---- interval 间谍：验证 5s 定时器的创建与清理 ----
const realSetInterval = globalThis.setInterval.bind(globalThis);
const realClearInterval = globalThis.clearInterval.bind(globalThis);
const intervalSpy = { created: [], cleared: [] };
globalThis.setInterval = (fn, ms, ...rest) => {
  const id = realSetInterval(fn, ms, ...rest);
  intervalSpy.created.push({ id, ms });
  return id;
};
globalThis.clearInterval = (id, ...rest) => {
  intervalSpy.cleared.push(id);
  return realClearInterval(id, ...rest);
};

// ---- fake React（Fragment + hooks；useEffect 变依赖时先跑旧 cleanup）----
let hookState = []; let hookIndex = 0; let pendingEffects = []; let rerender = false;
const eq = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
const React = {
  Fragment: Symbol('react.fragment'),
  createElement: (type, props, ...children) => ({ type, props: { ...(props || {}), ...(children.length ? { children: children.length === 1 ? children[0] : children } : {}) } }),
  useState(init) {
    const i = hookIndex++;
    if (!(i in hookState)) hookState[i] = typeof init === 'function' ? init() : init;
    const set = (next) => { const v = typeof next === 'function' ? next(hookState[i]) : next; if (!Object.is(v, hookState[i])) { hookState[i] = v; rerender = true; } };
    return [hookState[i], set];
  },
  useMemo(fn, deps) {
    const i = hookIndex++;
    const prev = hookState[i];
    if (prev !== undefined && eq(prev.deps, deps)) return prev.value;
    const v = fn();
    hookState[i] = { deps, value: v };
    return v;
  },
  useEffect(fn, deps) {
    const i = hookIndex++;
    const prev = hookState[i];
    const changed = prev === undefined || !eq(prev.deps, deps);
    if (changed) pendingEffects.push({ index: i, fn });
    hookState[i] = { deps, cleanup: prev === undefined ? undefined : prev.cleanup };
  },
};
React.useCallback = (fn, deps) => React.useMemo(() => fn, deps);

// ---- mock 服务器状态（对齐 host 契约形状）----
const deepClone = (value) => JSON.parse(JSON.stringify(value));

let settingsStored = { defaults: { maxParallel: 4 } };
let settingsStoreError = '';
// 4c 注入的 provider/model 目录（host 侧 catalog 的 mock；null = llm 不可用 → 文本输入回退）
let settingsCatalog = null;
const effectiveSettings = () => ({
  provider: 'spawn', maxDepth: null, history: 20, dataDir: '/tmp/orch-runs',
  defaults: { timeoutMs: 600000, maxAttempts: 2, verify: true, maxParallel: 4, maxReplans: 2, maxPlanRepairs: 2, synthesize: true, dependencyContextChars: 4000 },
  limits: { maxWallMs: 3600000, maxActivations: 40, maxTasks: 24, maxOutputChars: 200000, maxTokens: 1000000 },
  routing: { roles: { coder: { provider: 'spawn', model: 'm1' } }, rules: [] },
});
const settingsGet = () => ({
  effective: effectiveSettings(), stored: deepClone(settingsStored), bundle: effectiveSettings(),
  backends: ['spawn', 'fork'], ...(settingsStoreError ? { storeError: settingsStoreError } : {}),
  ...(settingsCatalog ? { catalog: deepClone(settingsCatalog) } : {}),
});
const applySettingsPatch = (patch) => {
  // 顶层键 null=删除覆盖（照 host patch 语义）
  for (const key of ['provider', 'maxDepth', 'history']) {
    if (!(key in patch)) continue;
    if (patch[key] === null) delete settingsStored[key];
    else settingsStored[key] = patch[key];
  }
  for (const group of ['defaults', 'limits']) {
    if (!patch[group]) continue;
    settingsStored[group] = settingsStored[group] ?? {};
    for (const [leaf, value] of Object.entries(patch[group])) {
      if (value === null) delete settingsStored[group][leaf];
      else settingsStored[group][leaf] = value;
    }
    if (Object.keys(settingsStored[group]).length === 0) delete settingsStored[group];
  }
  if (patch.routing !== undefined) {
    if (patch.routing === null) delete settingsStored.routing;
    else settingsStored.routing = patch.routing;
  }
};

let sessionsServer = [
  { sessionId: 'sess-a', enabled: true, hasOverride: true, route: { provider: 'spawn', model: 'm-coder' }, reasoningEffort: 'high', maxParallel: 4, waitMode: 'await', nativeGuard: 'guard', fallbacks: [{ provider: 'fork', model: 'm2' }] },
  { sessionId: 'sess-b', enabled: false, hasOverride: false },
];
const sessionsGet = () => ({ sessions: deepClone(sessionsServer) });
const applySessionPost = (body) => {
  if (body.op === 'clear') {
    sessionsServer = sessionsServer.filter((entry) => entry.sessionId !== body.sessionId);
    return { ok: true, session: { sessionId: body.sessionId, enabled: false, hasOverride: false }, sessions: deepClone(sessionsServer) };
  }
  let entry = sessionsServer.find((row) => row.sessionId === body.sessionId);
  if (!entry) { entry = { sessionId: body.sessionId, enabled: false, hasOverride: false }; sessionsServer.push(entry); }
  if (body.enabled !== undefined) entry.enabled = body.enabled;
  for (const [key, value] of Object.entries({ route: 'route', reasoningEffort: 'effort', maxParallel: 'maxParallel', waitMode: 'waitMode', nativeGuard: 'nativeGuard', fallbacks: 'fallbacks' })) {
    if (body[key] === undefined) continue;
    if (body[key] === null) delete entry[key];
    else entry[key] = body[key];
  }
  entry.hasOverride = true;
  return { ok: true, session: deepClone(entry), sessions: deepClone(sessionsServer) };
};

let runsServer = {
  live: [{ id: 'run-live-1', goal: 'G'.repeat(80) + 'END', status: 'running', startedAt: 1700000000000, ageMs: 83000, tasksDone: 2, tasksTotal: 5, trigger: 'user', endedAt: 0 }],
  finished: [{ id: 'run-fin-1', goal: '写报告', status: 'completed', startedAt: 1700000000000, ageMs: 120000, tasksDone: 3, tasksTotal: 3, trigger: 'schedule', endedAt: 1700000120000 }],
  journal: [{ id: 'run-jr-1', status: 'completed', goal: '旧任务', endedAt: 1700000000000, bytes: 4096 }],
  dataDir: '/tmp/orch-runs', historyLimit: 20,
};
const runsGet = () => ({
  live: deepClone(runsServer.live), finished: deepClone(runsServer.finished), journal: deepClone(runsServer.journal),
  dataDir: runsServer.dataDir, historyLimit: runsServer.historyLimit,
});
const runDetail = (id) => ({
  runId: id, live: false, record: { id, status: 'completed', goal: '写报告', tasks: {} }, plan: { tasks: [] },
  report: `FINAL-REPORT-XYZ 运行 ${id} 的汇总报告。`,
});
const applyRunsPost = (body) => {
  let cancelled = [];
  if (body.runId === 'all') {
    cancelled = runsServer.live.map((entry) => entry.id);
    runsServer.live = [];
  } else {
    const hit = runsServer.live.find((entry) => entry.id === body.runId);
    if (hit) {
      runsServer.live = runsServer.live.filter((entry) => entry.id !== body.runId);
      hit.status = 'cancelled';
      runsServer.finished = [hit, ...runsServer.finished];
      cancelled = [hit.id];
    }
  }
  return { ok: true, cancelled, running: runsServer.live.length };
};

// ---- fetch 路由 ----
let fetchMode = 'ok'; // ok | failAll | failSettingsPost
let failError = 'xxx';
let fetchCalls = [];
globalThis.fetch = async (path, options) => {
  const p = String(path);
  fetchCalls.push({ path: p, options });
  if (fetchMode === 'failAll') return { ok: false, status: 400, statusText: 'Bad Request', json: async () => ({ error: failError }) };
  if (fetchMode === 'failSettingsPost' && p === '/dsh-orchestrator/settings' && options?.method === 'POST') {
    return { ok: false, status: 400, statusText: 'Bad Request', json: async () => ({ error: failError }) };
  }
  if (p === '/dsh-orchestrator/settings') {
    if (options?.method === 'POST') {
      const body = JSON.parse(options.body);
      if (body.op === 'clear') settingsStored = {};
      else if (body.op === 'patch') applySettingsPatch(body.patch ?? {});
      return { ok: true, json: async () => ({ ok: true, ...settingsGet() }) };
    }
    return { ok: true, json: async () => settingsGet() };
  }
  if (p === '/dsh-orchestrator/sessions') {
    if (options?.method === 'POST') return { ok: true, json: async () => applySessionPost(JSON.parse(options.body)) };
    return { ok: true, json: async () => sessionsGet() };
  }
  if (p.startsWith('/dsh-orchestrator/runs?runId=')) {
    const id = decodeURIComponent(p.slice('/dsh-orchestrator/runs?runId='.length));
    return { ok: true, json: async () => runDetail(id) };
  }
  if (p === '/dsh-orchestrator/runs' || p.startsWith('/dsh-orchestrator/runs?')) {
    if (options?.method === 'POST') return { ok: true, json: async () => applyRunsPost(JSON.parse(options.body)) };
    return { ok: true, json: async () => runsGet() };
  }
  throw new Error('unexpected ' + p);
};

await import(CLIENT.href);
const failures = [];
let checkCount = 0;
const check = (label, condition) => {
  checkCount += 1;
  console.log((condition ? 'ok   ' : 'FAIL ') + label);
  if (!condition) failures.push(label);
};

check('load captured, id dsh-orchestrator', captured !== null && captured.id === 'dsh-orchestrator');
const exports = captured.factory((name) => { if (name === 'react') return React; throw new Error('require ' + name); });
check('factory(react) runs', true);
check('exports.inject = [slots]', Array.isArray(exports.inject) && exports.inject.length === 1 && exports.inject[0] === 'slots');
check('exports.apply is function', typeof exports.apply === 'function');

let localeStub = undefined;
let registeredMeta = null;
let registeredComponent = null;
let injectedName = '';
const fakeCtx = {
  get: (name) => (name === 'locale' ? localeStub : undefined),
  slots: {
    inject(name, cb) { injectedName = name; cb(); },
    register(meta, comp) { registeredMeta = meta; registeredComponent = comp; return { ...meta, component: comp }; },
  },
};
exports.apply(fakeCtx);
check('injects settings.section', injectedName === 'settings.section');
check('meta.name settings.section', registeredMeta?.name === 'settings.section');
check('meta.id orchestrator', registeredMeta?.id === 'orchestrator');
check('meta.order 48', registeredMeta?.order === 48);
check('label is function', typeof registeredMeta?.label === 'function');
check('label ZH by default (no locale)', registeredMeta.label() === '编排器');
localeStub = { getLocale: () => ({ active: 'en' }) };
check('label EN with active en', registeredMeta.label() === 'Orchestrator');
localeStub = undefined;

// ---- 渲染循环 ----
var tree = null;
async function settle(max = 14) {
  for (let round = 0; round < max; round += 1) {
    rerender = false; hookIndex = 0; pendingEffects = [];
    const el = registeredComponent();
    tree = typeof el.type === 'function' ? el.type(el.props) : el;
    for (const job of pendingEffects) {
      const slot = hookState[job.index];
      if (slot && typeof slot.cleanup === 'function') { slot.cleanup(); slot.cleanup = undefined; }
      const cleanup = job.fn();
      if (typeof cleanup === 'function') slot.cleanup = cleanup;
    }
    await new Promise((r) => setTimeout(r, 1));
    if (!rerender) return;
  }
  throw new Error('render did not settle');
}
function walk(node, visit) {
  if (node === null || node === undefined || node === false || node === true) return;
  if (typeof node === 'string' || typeof node === 'number') { visit({ text: String(node) }); return; }
  if (Array.isArray(node)) { for (const child of node) walk(child, visit); return; }
  visit(node);
  if (node.props && node.props.children !== undefined) walk(node.props.children, visit);
}
const textOf = () => { const out = []; walk(tree, (n) => { if (n.text !== undefined) out.push(n.text); }); return out.join(' ').replace(/\s+/g, ' '); };
const findNodes = (pred) => { const out = []; walk(tree, (n) => { try { if (pred(n)) out.push(n); } catch { /* 文本节点 */ } }); return out; };
const findInput = (field) => findNodes((n) => n.type === 'input' && n.props['data-field'] === field)[0];
const findSelect = (field) => findNodes((n) => n.type === 'select' && n.props['data-field'] === field)[0];
const findArea = (field) => findNodes((n) => n.type === 'textarea' && n.props['data-field'] === field)[0];
const findTab = (name) => findNodes((n) => n.type === 'button' && n.props['data-tab'] === name)[0];
const findBtnText = (label) => findNodes((n) => n.type === 'button' && n.props.children === label)[0];
const countBadges = () => findNodes((n) => n.props?.className === 'orch-badge').length;
const setText = async (node, value) => { node.props.onChange({ target: { value } }); await settle(); };
const click = async (node, event) => { node.props.onClick(event ?? {}); await settle(); };

// ---- 1. 默认（locale 缺省）ZH 渲染 ----
await settle();
check('ZH tab labels 全局配置/会话覆盖/运行', textOf().includes('全局配置') && textOf().includes('会话覆盖') && textOf().includes('运行'));
check('default tab is global (保存修改 present)', !!findBtnText('保存修改'));
check('page title 编排器设置', textOf().includes('编排器设置'));
check('maxParallel initial value 4 (stored)', findInput('defaults.maxParallel')?.props.value === '4');
check('provider initial empty (no override)', findInput('provider')?.props.value === '');
check('provider placeholder = effective provider', String(findInput('provider')?.props.placeholder).includes('spawn'));
check('override badge only on maxParallel', countBadges() === 1 && textOf().includes('覆盖'));
check('routing prefilled from effective.routing', String(findArea('routingText')?.props.value).includes('coder'));
check('routing effective hint shown', textOf().includes('当前显示的是生效值'));
check('backends datalist rendered', findNodes((n) => n.type === 'datalist' && n.props.id === 'orch-backends').length === 1);
check('maxDepth select at inherit', findSelect('maxDepthMode')?.props.value === 'inherit');
check('verify tri-state at inherit', findSelect('defaults.verify')?.props.value === '');

// ---- 2. 全局配置保存 ----
await setText(findInput('provider'), 'xxx');
check('provider typed', findInput('provider').props.value === 'xxx');
const beforeSave = fetchCalls.length;
await click(findBtnText('保存修改'));
const saveCall = fetchCalls.slice(beforeSave).find((c) => c.path === '/dsh-orchestrator/settings' && c.options?.method === 'POST');
check('save posts to /settings', saveCall !== undefined);
const saveBody = saveCall ? JSON.parse(saveCall.options.body) : {};
check('op = patch', saveBody.op === 'patch');
check('patch.provider = xxx', saveBody.patch?.provider === 'xxx');
check('empty maxDepth → null', saveBody.patch?.maxDepth === null);
check('empty history → null', saveBody.patch?.history === null);
check('carried stored maxParallel = 4', saveBody.patch?.defaults?.maxParallel === 4);
check('empty number leaves → null', saveBody.patch?.defaults?.timeoutMs === null && saveBody.patch?.limits?.maxWallMs === null);
check('tri-state inherit keys omitted', !('verify' in (saveBody.patch?.defaults ?? {})) && !('synthesize' in (saveBody.patch?.defaults ?? {})));
check('saved notice 已保存', textOf().includes('已保存'));
check('re-GET after save', fetchCalls.slice(beforeSave).some((c) => c.path === '/dsh-orchestrator/settings' && !c.options?.method));
check('provider persisted with badge', findInput('provider')?.props.value === 'xxx' && countBadges() === 2);

// ---- 3. routing 保存 / 坏 JSON ----
settingsStoreError = 'store-readonly';
await setText(findArea('routingText'), '{"roles":{"coder":{"provider":"fork","model":"m9"}}}');
const beforeRouting = fetchCalls.length;
await click(findBtnText('保存 routing'));
const routingCall = fetchCalls.slice(beforeRouting).find((c) => c.path === '/dsh-orchestrator/settings' && c.options?.method === 'POST');
check('routing save posts patch', routingCall !== undefined);
const routingBody = routingCall ? JSON.parse(routingCall.options.body) : {};
check('patch.routing = parsed object', JSON.stringify(routingBody.patch?.routing) === JSON.stringify({ roles: { coder: { provider: 'fork', model: 'm9' } } }));
check('storeError warn line shown', textOf().includes('store-readonly') && findNodes((n) => n.props?.className === 'orch-warn').length >= 1);
check('routing hint gone after override', !textOf().includes('当前显示的是生效值'));
await setText(findArea('routingText'), '{"roles":');
const beforeBad = fetchCalls.length;
await click(findBtnText('保存 routing'));
check('bad JSON sends no request', fetchCalls.length === beforeBad);
check('bad JSON local error shown', textOf().includes('routing 不是合法 JSON'));

// ---- 4. 清除 routing ----
const beforeClearRouting = fetchCalls.length;
await click(findBtnText('清除 routing'));
const clearRoutingCall = fetchCalls.slice(beforeClearRouting).find((c) => c.path === '/dsh-orchestrator/settings' && c.options?.method === 'POST');
const clearRoutingBody = clearRoutingCall ? JSON.parse(clearRoutingCall.options.body) : {};
check('clear routing posts routing:null', clearRoutingCall !== undefined && clearRoutingBody.patch?.routing === null);
check('routing hint back after clear', textOf().includes('当前显示的是生效值'));

// ---- 4b. 默认子代理路由（routing.default 一等公民字段）----
const drProvider = findInput('defaultRouteProvider');
const drModel = findInput('defaultRouteModel');
const drEffort = findInput('defaultRouteEffort');
check('default route block renders', drProvider !== undefined && drModel !== undefined && drEffort !== undefined);
check('default route initial empty + inherit placeholder', drProvider?.props.value === '' && String(drProvider?.props.placeholder).includes('未设置'));
await setText(drProvider, 'zcode');
await setText(drModel, 'GLM-5.3');
await setText(drEffort, 'max');
const beforeDr = fetchCalls.length;
await click(findBtnText('保存默认路由'));
const drCall = fetchCalls.slice(beforeDr).find((c) => c.path === '/dsh-orchestrator/settings' && c.options?.method === 'POST');
check('save default route posts patch', drCall !== undefined);
const drBody = drCall ? JSON.parse(drCall.options.body) : {};
check('patch.routing carries effective base + default', JSON.stringify(drBody.patch?.routing) === JSON.stringify({
  roles: { coder: { provider: 'spawn', model: 'm1' } }, rules: [],
  default: { provider: 'zcode', model: 'GLM-5.3', reasoningEffort: 'max' },
}));
const drCard = findNodes((n) => n.props?.['data-block'] === 'defaultRoute')[0];
let drCardHasBadge = false;
if (drCard) walk(drCard, (n) => { if (n.props?.className === 'orch-badge') drCardHasBadge = true; });
check('default route badge after save', drCardHasBadge);
check('inputs re-read from stored after save', findInput('defaultRouteProvider')?.props.value === 'zcode' && findInput('defaultRouteModel')?.props.value === 'GLM-5.3');
// 清除：基底/ bundle 有 roles → 发不带 default 的掩码
const beforeDrClear = fetchCalls.length;
await click(findBtnText('清除默认路由'));
const drClearCall = fetchCalls.slice(beforeDrClear).find((c) => c.path === '/dsh-orchestrator/settings' && c.options?.method === 'POST');
const drClearBody = drClearCall ? JSON.parse(drClearCall.options.body) : {};
check('clear default posts mask without default', drClearCall !== undefined
  && JSON.stringify(drClearBody.patch?.routing) === JSON.stringify({ roles: { coder: { provider: 'spawn', model: 'm1' } }, rules: [] }));
check('default route inputs emptied after clear', findInput('defaultRouteProvider')?.props.value === '' && findInput('defaultRouteModel')?.props.value === '');
// 空输入保存 → 本地错误、不发请求
const beforeDrEmpty = fetchCalls.length;
await click(findBtnText('保存默认路由'));
check('empty default save sends nothing', fetchCalls.length === beforeDrEmpty);
check('empty default local error shown', textOf().includes('至少填 provider / model / reasoningEffort'));

// ---- 4c. 默认子代理路由下拉（catalog 可用 → REQ-073）----
settingsCatalog = { groups: [
  { id: 'zcode', name: 'ZCode', models: [{ id: 'GLM-5.3-Flash' }, { id: 'GLM-4.6', name: 'GLM 4.6' }] },
  { id: 'deepseek', name: 'DeepSeek', models: [{ id: 'deepseek-chat' }] },
] };
await click(findBtnText('清除默认路由')); // 幂等掩码重发 + 重拉（带回 catalog）
const drSelProvider = findSelect('defaultRouteProvider');
const drSelModel = findSelect('defaultRouteModel');
const drSelEffort = findSelect('defaultRouteEffort');
check('dropdowns replace text inputs when catalog present', drSelProvider !== undefined && drSelModel !== undefined && drSelEffort !== undefined
  && findInput('defaultRouteProvider') === undefined);
const providerOptionTexts = drSelProvider ? drSelProvider.props.children.map ? drSelProvider.props.children : drSelProvider.props.children : [];
let drProviderLabels = [];
if (drSelProvider) walk(drSelProvider, (n) => { if (n.props?.value !== undefined && typeof n.props.children === 'string') drProviderLabels.push(n.props.children); });
check('provider options from catalog', drProviderLabels.includes('ZCode（zcode）') && drProviderLabels.includes('DeepSeek（deepseek）'));
check('provider none option shows 未设置', drProviderLabels.some((label) => label.includes('未设置')));
check('provider select at unset', drSelProvider?.props.value === '');
check('model select empty before provider picked', drSelModel?.props.value === '' && (() => { let count = 0; walk(drSelModel, (n) => { if (n.type === 'option') count += 1; }); return count === 1; })());
await setText(drSelProvider, 'zcode');
check('provider picked zcode', findSelect('defaultRouteProvider')?.props.value === 'zcode');
check('model options follow provider group', (() => { const labels = []; walk(findSelect('defaultRouteModel'), (n) => { if (n.type === 'option' && typeof n.props.children === 'string') labels.push(n.props.children); }); return labels.some((label) => label.includes('GLM-5.3-Flash')) && labels.some((label) => label.includes('GLM-4.6')); })());
await setText(findSelect('defaultRouteModel'), 'GLM-4.6');
await setText(drSelEffort, 'max');
const beforeDrSel = fetchCalls.length;
await click(findBtnText('保存默认路由'));
const drSelCall = fetchCalls.slice(beforeDrSel).find((c) => c.path === '/dsh-orchestrator/settings' && c.options?.method === 'POST');
const drSelBody = drSelCall ? JSON.parse(drSelCall.options.body) : {};
check('dropdown save posts default with base', JSON.stringify(drSelBody.patch?.routing) === JSON.stringify({
  roles: { coder: { provider: 'spawn', model: 'm1' } }, rules: [],
  default: { provider: 'zcode', model: 'GLM-4.6', reasoningEffort: 'max' },
}));
check('selects re-read stored after save', findSelect('defaultRouteProvider')?.props.value === 'zcode' && findSelect('defaultRouteModel')?.props.value === 'GLM-4.6');
// 换 provider 时模型不匹配则清空
await setText(findSelect('defaultRouteProvider'), 'deepseek');
check('provider switch resets foreign model', findSelect('defaultRouteModel')?.props.value === '');
check('deepseek group models listed', (() => { const labels = []; walk(findSelect('defaultRouteModel'), (n) => { if (n.type === 'option' && typeof n.props.children === 'string') labels.push(n.props.children); }); return labels.some((label) => label.includes('deepseek-chat')); })());
// 已存值不在目录里 → 保留选项，不吞状态
settingsStored.routing = { roles: { coder: { provider: 'spawn', model: 'm1' } }, rules: [], default: { provider: 'weird-prov', model: 'weird-m' } };
await click(findBtnText('保存修改')); // 主表单保存幂等重发 + 重拉
check('kept provider option for off-catalog stored value', (() => {
  const sel = findSelect('defaultRouteProvider');
  if (!sel) return false;
  const kept = []; walk(sel, (n) => { if (n.type === 'option' && n.props.value === 'weird-prov') kept.push(n.props.children); });
  return sel.props.value === 'weird-prov' && kept.length === 1;
})());
check('kept model option for off-catalog stored value', (() => {
  const sel = findSelect('defaultRouteModel');
  if (!sel) return false;
  const kept = []; walk(sel, (n) => { if (n.type === 'option' && n.props.value === 'weird-m') kept.push(n.props.children); });
  return sel.props.value === 'weird-m' && kept.length === 1;
})());
// 清除后恢复目录默认态
await click(findBtnText('清除默认路由'));
check('clear restores unset selects', findSelect('defaultRouteProvider')?.props.value === '' && findSelect('defaultRouteModel')?.props.value === '');
settingsCatalog = null;
await click(findBtnText('保存修改')); // 重拉（catalog 移除 → 回到文本输入）
check('text inputs return when catalog gone', findInput('defaultRouteProvider') !== undefined && findSelect('defaultRouteProvider') === undefined);

// ---- 5. 恢复默认（两步确认）----
await click(findBtnText('恢复默认'));
check('reset armed shows confirm label', !!findBtnText('确认恢复默认？'));
const beforeReset = fetchCalls.length;
await click(findBtnText('确认恢复默认？'));
const resetCall = fetchCalls.slice(beforeReset).find((c) => c.path === '/dsh-orchestrator/settings' && c.options?.method === 'POST');
const resetBody = resetCall ? JSON.parse(resetCall.options.body) : {};
check('reset posts op:clear without patch', resetCall !== undefined && resetBody.op === 'clear' && resetBody.patch === undefined);
check('form emptied after reset', findInput('provider')?.props.value === '' && findInput('defaults.maxParallel')?.props.value === '');
check('badges all gone after reset', countBadges() === 0);
check('reset notice 已恢复默认', textOf().includes('已恢复默认'));

// ---- 6. EN locale ----
localeStub = { getLocale: () => ({ active: 'en' }) };
await settle();
check('EN tab labels', textOf().includes('Global config') && textOf().includes('Sessions') && textOf().includes('Runs'));
check('EN save button', !!findBtnText('Save changes'));
localeStub = undefined;
await settle();
check('back to ZH', !!findBtnText('保存修改'));

// ---- 7. 会话覆盖 ----
await click(findTab('sessions'));
check('sessions loaded (sess-a, sess-b)', textOf().includes('sess-a') && textOf().includes('sess-b'));
const swFor = (id) => findNodes((n) => n.type === 'button' && String(n.props.className ?? '').startsWith('orch-sw') && n.props['aria-label'] === id)[0];
check('sess-a switch on', swFor('sess-a')?.props['aria-checked'] === 'true');
check('sess-b switch off', swFor('sess-b')?.props['aria-checked'] === 'false');
const beforeToggle = fetchCalls.length;
await click(swFor('sess-b'));
const toggleCall = fetchCalls.slice(beforeToggle).find((c) => c.path === '/dsh-orchestrator/sessions' && c.options?.method === 'POST');
const toggleBody = toggleCall ? JSON.parse(toggleCall.options.body) : {};
check('toggle posts {sessionId, op:set, enabled:true}', toggleBody.sessionId === 'sess-b' && toggleBody.op === 'set' && toggleBody.enabled === true);
check('row flips to on from response', swFor('sess-b')?.props['aria-checked'] === 'true');

// 行内编辑器
await click(findBtnText('编辑'));
check('editor opens for sess-a', textOf().includes('正在编辑：sess-a'));
check('editor route prefilled', findInput('editRouteProvider')?.props.value === 'spawn' && findInput('editRouteModel')?.props.value === 'm-coder');
check('editor effort prefilled', findInput('editEffort')?.props.value === 'high');
check('editor maxParallel prefilled', findInput('editMaxParallel')?.props.value === '4');
check('editor waitMode prefilled await', findSelect('editWaitMode')?.props.value === 'await');
check('editor nativeGuard prefilled guard', findSelect('editNativeGuard')?.props.value === 'guard');
check('editor fallbacks prefilled', findArea('editFallbacks')?.props.value === 'fork::m2');
await setText(findSelect('editWaitMode'), 'background');
const beforeEditor = fetchCalls.length;
await click(findBtnText('保存'));
const editorCall = fetchCalls.slice(beforeEditor).find((c) => c.path === '/dsh-orchestrator/sessions' && c.options?.method === 'POST');
const editorBody = editorCall ? JSON.parse(editorCall.options.body) : {};
check('editor save route carried', editorBody.route?.provider === 'spawn' && editorBody.route?.model === 'm-coder');
check('editor save effort high', editorBody.effort === 'high');
check('editor save maxParallel 4', editorBody.maxParallel === 4);
check('editor save waitMode background', editorBody.waitMode === 'background');
check('editor save nativeGuard guard (preserved)', editorBody.nativeGuard === 'guard');
check('editor save fallbacks array', JSON.stringify(editorBody.fallbacks) === JSON.stringify([{ provider: 'fork', model: 'm2' }]));
check('editor closed after save', !textOf().includes('正在编辑'));
check('sessions saved notice', textOf().includes('已保存'));

// 按 sessionId 编辑 + 清除本会话
await setText(findInput('editByIdInput'), 'sess-b');
await click(findBtnText('打开编辑器'));
check('editor opens for sess-b', textOf().includes('正在编辑：sess-b'));
await click(findBtnText('清除本会话'));
check('clear armed confirm', !!findBtnText('确认清除？'));
const beforeClear = fetchCalls.length;
await click(findBtnText('确认清除？'));
const clearCall = fetchCalls.slice(beforeClear).find((c) => c.path === '/dsh-orchestrator/sessions' && c.options?.method === 'POST');
const clearBody = clearCall ? JSON.parse(clearCall.options.body) : {};
check('clear posts op:clear', clearBody.sessionId === 'sess-b' && clearBody.op === 'clear');
check('sess-b row gone', !textOf().includes('sess-b'));

// 未落盘会话直接设
await setText(findInput('editByIdInput'), 'sess-new');
await click(findBtnText('打开编辑器'));
check('fresh editor for sess-new', textOf().includes('正在编辑：sess-new'));
check('fresh editor all inherit', findInput('editRouteProvider')?.props.value === '' && findSelect('editWaitMode')?.props.value === '');
await setText(findInput('editEffort'), 'low');
const beforeNew = fetchCalls.length;
await click(findBtnText('保存'));
const newCall = fetchCalls.slice(beforeNew).find((c) => c.path === '/dsh-orchestrator/sessions' && c.options?.method === 'POST');
const newBody = newCall ? JSON.parse(newCall.options.body) : {};
check('new session posted set+effort', newBody.sessionId === 'sess-new' && newBody.op === 'set' && newBody.effort === 'low');
check('new session tri-states null', newBody.waitMode === null && newBody.nativeGuard === null && newBody.fallbacks === null);
check('new session route omitted', !('route' in newBody));

// 空列表态
sessionsServer = [];
await click(findBtnText('刷新'));
check('sessions empty state text', textOf().includes('暂无会话覆盖记录'));

// ---- 8. 运行 ----
await click(findTab('runs'));
check('runs fetched with ?limit=20', fetchCalls.some((c) => c.path === '/dsh-orchestrator/runs?limit=20'));
check('live row rendered', textOf().includes('run-live-1') && textOf().includes('running'));
check('goal truncated with ellipsis', textOf().includes('G'.repeat(59)) && !textOf().includes('END'));
check('finished row rendered', textOf().includes('run-fin-1') && textOf().includes('completed'));
check('journal bytes formatted 4.0 KB', textOf().includes('4.0 KB'));
check('5s interval created', intervalSpy.created.some((e) => e.ms === 5000));
check('interval not duplicated by rerenders', intervalSpy.created.length === 1);

const cancelBtn = findNodes((n) => n.type === 'button' && n.props.children === '取消')[0];
const beforeCancel = fetchCalls.length;
await click(cancelBtn, { stopPropagation() {} });
const cancelCall = fetchCalls.slice(beforeCancel).find((c) => c.path === '/dsh-orchestrator/runs' && c.options?.method === 'POST');
const cancelBody = cancelCall ? JSON.parse(cancelCall.options.body) : {};
check('cancel posts {runId}', cancelBody.runId === 'run-live-1');
check('live emptied after cancel', textOf().includes('暂无进行中的运行'));
check('cancel notice 已取消', textOf().includes('已取消'));

const firstTimer = intervalSpy.created[0].id;
await click(findTab('global'));
check('interval cleared on tab switch', intervalSpy.cleared.includes(firstTimer));

runsServer.live = [{ id: 'run-live-2', goal: '再来一个', status: 'running', startedAt: 1700000000000, ageMs: 5000, tasksDone: 0, tasksTotal: 2, trigger: 'schedule', endedAt: 0 }];
await click(findTab('runs'));
check('re-entry reloads the list', textOf().includes('run-live-2'));
check('interval re-created on re-entry', intervalSpy.created.length === 2 && intervalSpy.created[1].ms === 5000);
await click(findBtnText('取消全部'));
check('cancel-all armed confirm', !!findBtnText('确认取消全部？'));
const beforeAll = fetchCalls.length;
await click(findBtnText('确认取消全部？'));
const allCall = fetchCalls.slice(beforeAll).find((c) => c.path === '/dsh-orchestrator/runs' && c.options?.method === 'POST');
const allBody = allCall ? JSON.parse(allCall.options.body) : {};
check('cancel-all posts {runId:"all"}', allBody.runId === 'all');
check('live emptied after cancel-all', textOf().includes('暂无进行中的运行'));

// 详情：点击 id → GET runs?runId=x → <pre> 展示 record.status + report
const beforeDetail = fetchCalls.length;
const finBtn = findNodes((n) => n.type === 'button' && n.props.className === 'orch-linkbtn' && n.props.children === 'run-fin-1')[0];
await click(finBtn);
check('detail fetched by runId', fetchCalls.slice(beforeDetail).some((c) => c.path === '/dsh-orchestrator/runs?runId=run-fin-1'));
check('detail report visible', textOf().includes('FINAL-REPORT-XYZ'));
check('detail status line', textOf().includes('status: completed'));
const beforeRefresh = fetchCalls.length;
await click(findBtnText('刷新详情'));
check('detail refresh refetches', fetchCalls.slice(beforeRefresh).some((c) => c.path === '/dsh-orchestrator/runs?runId=run-fin-1'));
await click(findBtnText('关闭'));
check('detail closed', !textOf().includes('FINAL-REPORT-XYZ'));

// 离开 runs tab：第二个定时器也要被 cleanup（必须在重置 hook 状态前验证）
const secondTimer = intervalSpy.created[1].id;
await click(findTab('global'));
check('second interval cleared on switch away', intervalSpy.cleared.includes(secondTimer));

// ---- 9. 错误路径：全新状态 + 全请求失败 ----
hookState = []; hookIndex = 0; pendingEffects = [];
fetchMode = 'failAll';
await settle();
check('GET failure surfaces error text', textOf().includes('xxx'));
check('retry offered', !!findBtnText('重试'));

fetchMode = 'ok';
await click(findBtnText('重试'));
check('retry recovers the form', !!findInput('provider'));

fetchMode = 'failSettingsPost';
failError = 'save-nope';
const beforeFailSave = fetchCalls.length;
await click(findBtnText('保存修改'));
check('POST failure surfaces error text', textOf().includes('save-nope'));
check('form intact after failed save', !!findInput('provider') && findInput('provider').props.value !== undefined);

// ---- 收尾：兜底清掉一切可能残留的定时器 ----
for (const entry of intervalSpy.created) realClearInterval(entry.id);

console.log(`\n${checkCount} checks`);
console.log(failures.length === 0 ? 'SELFTEST PASS' : `SELFTEST FAIL (${failures.length})`);
process.exit(failures.length === 0 ? 0 : 1);
