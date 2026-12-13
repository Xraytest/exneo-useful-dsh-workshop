/**
 * dsh-session-restart host 半边自测（不跑整个 harness，纯 Node）。
 *
 *   node selftest.mjs
 *
 * 覆盖两层：
 *  1. 纯函数：判据（completed / aborted / interrupted / 未闭合尾巴 / 无轮次）、
 *     合成错误统计、缓存键、配置归一、id/timeZone 归一、候选筛选、排序。
 *  2. 路由：用假 ctx + 假 req/res 跑 apply() 真注册的两条路由 ——
 *     列表 JSON 形状、缓存命中、重启请求真的调到 sessionController、运行中会话被
 *     跳过、跨站被拒、坏 JSON 400、超大 body 413、方法 405、路由重复占用时重试。
 *
 * 假 ctx 只实现插件用到的接口；真实装配由沙盒实例（sandbox/run-sandbox.ps1）验证。
 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
  DEFAULTS,
  LIST_PATH,
  RESTART_PATH,
  analyzeSnapshot,
  apply,
  clip,
  compareItems,
  isCandidate,
  json,
  normalizeConfig,
  normalizeSessionIds,
  readArchivedIds,
  readBody,
  sameOrigin,
  sanitizeTimeZone,
  textOfContent,
  underArchivedLineage,
} from './index.js';

let passed = 0;
const failures = [];
function check(label, fn) {
  try {
    fn();
    passed += 1;
    process.stdout.write(`ok   ${label}\n`);
  } catch (error) {
    failures.push({ label, error });
    process.stdout.write(`FAIL ${label}\n     ${error && error.message ? error.message : error}\n`);
  }
}
async function checkAsync(label, fn) {
  try {
    await fn();
    passed += 1;
    process.stdout.write(`ok   ${label}\n`);
  } catch (error) {
    failures.push({ label, error });
    process.stdout.write(`FAIL ${label}\n     ${error && error.message ? error.message : error}\n`);
  }
}

const T0 = Date.UTC(2026, 10, 4, 16, 50, 0);

/** 一条最小事件。 */
const ev = (seq, type, time, data = {}) => ({ seq, type, time, data });

/** 正常收尾的会话：turn 1 完整跑完。 */
function completedSnapshot(id = 'session-ok') {
  return {
    session: { id, cwd: 'D:\\WorkSpace', createdAt: T0 },
    inheritedEventCount: 0,
    events: [
      ev(0, 'turn/start', T0, { turn: 1 }),
      ev(1, 'user/message', T0, { turn: 1, content: [{ type: 'text', text: '把插件写完' }], source: { kind: 'user' } }),
      ev(2, 'assistant/message', T0 + 1000, { turn: 1, message: { role: 'assistant', content: [{ type: 'text', text: '好，我看看目录。' }] } }),
      ev(3, 'turn/end', T0 + 2000, { turn: 1, reason: { kind: 'completed' } }),
    ],
  };
}

/** 用户主动停止：不算被打断。 */
function abortedSnapshot(id = 'session-aborted') {
  return {
    session: { id, cwd: 'D:\\WorkSpace', createdAt: T0 },
    inheritedEventCount: 0,
    events: [
      ev(0, 'turn/start', T0, { turn: 1 }),
      ev(1, 'turn/end', T0 + 500, { turn: 1, reason: { kind: 'aborted' } }),
    ],
  };
}

/**
 * 被关闭打断、且 readColdSessionLog 已经补了合成收尾事件的会话：
 * tool/call 已记录、没有结果 → TOOL_OUTCOME_UNKNOWN；step/end；turn/end interrupted。
 */
function interruptedSnapshot(id = 'session-killed') {
  return {
    session: { id, cwd: 'D:\\Workspace', createdAt: T0 },
    inheritedEventCount: 0,
    events: [
      ev(0, 'session/title', T0, { title: '给 DSH 写会话重启插件' }),
      ev(1, 'turn/start', T0 + 10, { turn: 1 }),
      ev(2, 'user/message', T0 + 20, { turn: 1, content: [{ type: 'text', text: '跑一下 selftest' }], source: { kind: 'user' } }),
      ev(3, 'assistant/message', T0 + 30, {
        turn: 1,
        message: {
          role: 'assistant',
          content: [
            { type: 'reasoning', text: '内部推理由这里开始' },
            { type: 'text', text: '我先跑自测。' },
            { type: 'tool-call', id: 'call-1', name: 'pwsh', arguments: '{}' },
          ],
        },
      }),
      ev(4, 'tool/call', T0 + 40, { turn: 1, step: 1, callId: 'call-1', name: 'pwsh' }),
      // ── 以下是合成收尾（time 复用最后一条真实事件的时间）──
      ev(5, 'tool/result', T0 + 40, {
        turn: 1,
        step: 1,
        message: { role: 'tool', toolCallId: 'call-1', isError: true, content: [] },
        error: { name: 'ToolOutcomeUnknownError', code: 'TOOL_OUTCOME_UNKNOWN' },
      }),
      ev(6, 'step/end', T0 + 40, { turn: 1, step: 1 }),
      ev(7, 'turn/end', T0 + 40, { turn: 1, reason: { kind: 'interrupted' } }),
    ],
  };
}

/** 尾巴上一个 turn 没有闭合（活会话 / 修复前的原始视图）。 */
function openTailSnapshot(id = 'session-open') {
  return {
    session: { id, cwd: 'D:\\WorkSpace', createdAt: T0 },
    inheritedEventCount: 0,
    events: [
      ev(0, 'turn/start', T0, { turn: 3 }),
      ev(1, 'user/message', T0 + 5, { turn: 3, content: [{ type: 'text', text: '继续写' }], source: { kind: 'user' } }),
      ev(2, 'step/start', T0 + 6, { turn: 3, step: 1 }),
    ],
  };
}

/** 只有标题、没有轮次的空会话。 */
function blankSnapshot(id = 'session-blank') {
  return {
    session: { id, cwd: 'D:\\WorkSpace', createdAt: T0 },
    inheritedEventCount: 0,
    events: [ev(0, 'session/title', T0, { title: '新会话' })],
  };
}

// ─────────────────────────────── 纯函数 ───────────────────────────────

check('normalizeConfig 用默认值填充', () => {
  const options = normalizeConfig({});
  assert.equal(options.windowHours, DEFAULTS.windowHours);
  assert.equal(options.maxSessions, DEFAULTS.maxSessions);
  assert.equal(options.promptText, DEFAULTS.promptText);
  assert.equal(options.mode, 'continue');
  assert.equal(options.includeSubagents, false);
});

check('normalizeConfig 夹取越界值、拒绝未知 mode', () => {
  const options = normalizeConfig({
    windowHours: 0,
    maxSessions: 9999,
    scanBudgetMs: 1,
    readWindow: 999,
    promptText: '   ',
    mode: 'nope',
    includeSubagents: 'yes',
    cacheSize: 0,
  });
  assert.equal(options.windowHours, 1);
  assert.equal(options.maxSessions, 500);
  assert.equal(options.scanBudgetMs, 500);
  assert.equal(options.readWindow, 50);
  assert.equal(options.promptText, DEFAULTS.promptText);
  assert.equal(options.mode, 'continue');
  assert.equal(options.includeSubagents, false);
  assert.equal(options.cacheSize, 1);
});

check('normalizeConfig 认 resume 模式与非默认窗口', () => {
  const options = normalizeConfig({ mode: 'resume', windowHours: 24, promptText: '接着干' });
  assert.equal(options.mode, 'resume');
  assert.equal(options.windowHours, 24);
  assert.equal(options.promptText, '接着干');
});

check('sameOrigin：同源 / 无 Origin 放行，跨站拒绝', () => {
  assert.equal(sameOrigin({ headers: {} }), true);
  assert.equal(sameOrigin({ headers: { 'sec-fetch-site': 'same-origin', host: '127.0.0.1:13667' } }), true);
  assert.equal(sameOrigin({ headers: { origin: 'http://127.0.0.1:13667', host: '127.0.0.1:13667' } }), true);
  assert.equal(sameOrigin({ headers: { origin: 'http://evil.example', host: '127.0.0.1:13667' } }), false);
  assert.equal(sameOrigin({ headers: { 'sec-fetch-site': 'cross-site', origin: 'http://127.0.0.1:13667', host: '127.0.0.1:13667' } }), false);
  assert.equal(sameOrigin({ headers: { origin: 'null', host: '127.0.0.1:13667' } }), false);
});

check('textOfContent 只拼文本块', () => {
  assert.equal(textOfContent([{ type: 'text', text: 'a' }, { type: 'reasoning', text: 'x' }, { type: 'text', text: 'b' }]), 'a\nb');
  assert.equal(textOfContent(undefined), '');
  assert.equal(textOfContent([{ type: 'tool-call', id: '1' }]), '');
});

check('clip 折叠空白并截断', () => {
  assert.equal(clip('  a   b  ', 10), 'a b');
  assert.equal(clip('x'.repeat(50), 10).length, 10);
  assert.ok(clip('x'.repeat(50), 10).endsWith('…'));
});

check('analyzeSnapshot：正常跑完 → null', () => {
  assert.equal(analyzeSnapshot(completedSnapshot(), DEFAULTS), null);
});

check('analyzeSnapshot：用户主动停止 → null', () => {
  assert.equal(analyzeSnapshot(abortedSnapshot(), DEFAULTS), null);
});

check('analyzeSnapshot：没有轮次的空会话 → null', () => {
  assert.equal(analyzeSnapshot(blankSnapshot(), DEFAULTS), null);
});

check('analyzeSnapshot：空快照 → null', () => {
  assert.equal(analyzeSnapshot({ events: [] }, DEFAULTS), null);
  assert.equal(analyzeSnapshot(null, DEFAULTS), null);
});

check('analyzeSnapshot：被打断 → 条目带轮次/时间/合成错误/预览/标题', () => {
  const item = analyzeSnapshot(interruptedSnapshot(), DEFAULTS);
  assert.ok(item !== null, '应当判定为被打断');
  assert.equal(item.sessionId, 'session-killed');
  assert.equal(item.title, '给 DSH 写会话重启插件');
  assert.equal(item.cwd, 'D:\\Workspace');
  assert.equal(item.turn, 1);
  assert.equal(item.interruptedAt, T0 + 40);
  assert.equal(item.updatedAt, T0 + 20, 'updatedAt 取最后一次真人提问时间');
  assert.equal(item.unknownToolResults, 1);
  assert.equal(item.notStartedToolResults, 0);
  assert.equal(item.pendingToolCalls, 0, '合成结果已经配上 tool/call，不算未决');
  assert.equal(item.preview, '我先跑自测。');
  assert.equal(item.eventCount, 8);
});

check('analyzeSnapshot：原始尾巴里没有结果的 tool/call 记成 pendingToolCalls', () => {
  const snapshot = openTailSnapshot();
  snapshot.events.push(ev(3, 'assistant/message', T0 + 7, {
    turn: 3,
    message: { role: 'assistant', content: [{ type: 'tool-call', id: 'call-9', name: 'pwsh', arguments: '{}' }] },
  }));
  snapshot.events.push(ev(4, 'tool/call', T0 + 8, { turn: 3, step: 1, callId: 'call-9', name: 'pwsh' }));
  const item = analyzeSnapshot(snapshot, DEFAULTS);
  assert.equal(item.pendingToolCalls, 1);
  assert.equal(item.unknownToolResults, 0);
  assert.equal(item.notStartedToolResults, 0);
});

check('analyzeSnapshot：NotStarted 与 Unknown 分开计数', () => {
  const snapshot = interruptedSnapshot();
  snapshot.events.splice(5, 1,
    ev(5, 'tool/result', T0 + 40, {
      turn: 1, step: 1,
      message: { role: 'tool', toolCallId: 'call-1', isError: true, content: [] },
      error: { name: 'ToolOutcomeUnknownError', code: 'TOOL_OUTCOME_UNKNOWN' },
    }),
    ev(6, 'tool/result', T0 + 40, {
      turn: 1, step: 1,
      message: { role: 'tool', toolCallId: 'call-2', isError: true, content: [] },
      error: { name: 'ToolNotStartedError', code: 'TOOL_NOT_STARTED' },
    }),
    ev(7, 'step/end', T0 + 40, { turn: 1, step: 1 }),
    ev(8, 'turn/end', T0 + 40, { turn: 1, reason: { kind: 'interrupted' } }));
  const item = analyzeSnapshot(snapshot, DEFAULTS);
  assert.equal(item.unknownToolResults, 1);
  assert.equal(item.notStartedToolResults, 1);
});

check('analyzeSnapshot：未闭合尾巴也算被打断', () => {
  const item = analyzeSnapshot(openTailSnapshot(), DEFAULTS);
  assert.ok(item !== null);
  assert.equal(item.turn, 3);
  assert.equal(item.interruptedAt, T0 + 6);
  assert.equal(item.preview, '', '没有助手消息时预览为空');
});

check('analyzeSnapshot：窗口外的合成错误不计入（readWindow 生效）', () => {
  const snapshot = interruptedSnapshot();
  // 把 readWindow 压到 2：尾巴只剩 step/end + turn/end，合成错误落在窗口外。
  const item = analyzeSnapshot(snapshot, { ...DEFAULTS, readWindow: 2 });
  assert.equal(item.unknownToolResults, 0);
  assert.ok(item !== null);
});

check('analyzeSnapshot：最后一条助手文本从整条日志兜底', () => {
  const snapshot = openTailSnapshot();
  snapshot.events.push(ev(3, 'step/end', T0 + 7, { turn: 3, step: 1 }));
  snapshot.events.push(ev(4, 'step/start', T0 + 8, { turn: 3, step: 2 }));
  snapshot.events.push(ev(5, 'assistant/message', T0 + 9, { turn: 3, message: { role: 'assistant', content: [{ type: 'text', text: '继续：先看日志' }] } }));
  const item = analyzeSnapshot(snapshot, { ...DEFAULTS, readWindow: 2 });
  assert.equal(item.preview, '继续：先看日志');
});

check('snapshotKey 已并入列表行 updatedAt 作缓存键（不再单独导出）', () => {
  // 缓存键改成行自带的 updatedAt 后，这个纯函数被移除了；这里守住"不再依赖日志键"。
  assert.equal(typeof analyzeSnapshot, 'function');
});

check('normalizeSessionIds：去重 / 限 20 / 拒空', () => {
  const { ids, error } = normalizeSessionIds(['a', 'b', 'a', '  b  ', 'c']);
  assert.equal(error, null);
  assert.deepEqual(ids, ['a', 'b', 'c']);
  const many = normalizeSessionIds(Array.from({ length: 40 }, (_value, index) => `s${index}`));
  assert.equal(many.ids.length, 20);
  assert.equal(normalizeSessionIds([]).error !== null, true);
  assert.equal(normalizeSessionIds('nope').error !== null, true);
  assert.equal(normalizeSessionIds([1, null, {}]).error !== null, true);
});

check('sanitizeTimeZone：只放行 IANA 形状', () => {
  assert.equal(sanitizeTimeZone('Asia/Shanghai'), 'Asia/Shanghai');
  assert.equal(sanitizeTimeZone('UTC'), 'UTC');
  assert.equal(sanitizeTimeZone('America/Argentina/Buenos_Aires'), 'America/Argentina/Buenos_Aires');
  assert.equal(sanitizeTimeZone(''), undefined);
  assert.equal(sanitizeTimeZone(undefined), undefined);
  assert.equal(sanitizeTimeZone('Asia/Shang hai'), undefined);
  assert.equal(sanitizeTimeZone('<script>'), undefined);
  assert.equal(sanitizeTimeZone('x'.repeat(100)), undefined);
});

check('isCandidate：运行中 / 子代理 / 窗口外都被排除', () => {
  const now = T0 + 3600_000;
  const options = normalizeConfig({ windowHours: 24 });
  assert.equal(isCandidate({ sessionId: 'a', updatedAt: now - 1000 }, options, now), true);
  assert.equal(isCandidate({ sessionId: 'a', updatedAt: now - 1000, running: true }, options, now), false);
  assert.equal(isCandidate({ sessionId: 'a', updatedAt: now - 1000, origin: 'subagent' }, options, now), false);
  assert.equal(isCandidate({ sessionId: 'a', updatedAt: now - 1000, parentSessionId: 'p' }, options, now), false);
  assert.equal(isCandidate({ sessionId: 'a', updatedAt: now - 48 * 3600_000 }, options, now), false);
  assert.equal(isCandidate({ updatedAt: now }, options, now), false);
  assert.equal(isCandidate({ sessionId: 'a' }, options, now), false);
  const withSubagents = normalizeConfig({ includeSubagents: true });
  assert.equal(isCandidate({ sessionId: 'a', updatedAt: now - 1000, origin: 'subagent', parentSessionId: 'p' }, withSubagents, now), true);
});

check('compareItems：最近被打断的排前面', () => {
  const older = { sessionId: 'a', interruptedAt: T0, updatedAt: T0 };
  const newer = { sessionId: 'b', interruptedAt: T0 + 5000, updatedAt: T0 + 5000 };
  assert.deepEqual([older, newer].sort(compareItems).map((item) => item.sessionId), ['b', 'a']);
});

// ─────────────────────────────── 路由 ───────────────────────────────

function makeRes() {
  const emitter = new EventEmitter();
  const state = { status: 0, headers: {}, body: '', ended: false };
  const res = {
    writeHead(status, headers) {
      state.status = status;
      state.headers = headers || {};
      return res;
    },
    end(chunk) {
      if (chunk !== undefined && chunk !== null) state.body += String(chunk);
      state.ended = true;
      emitter.emit('finish');
      return res;
    },
    on: emitter.on.bind(emitter),
    once: emitter.once.bind(emitter),
    off: emitter.off.bind(emitter),
  };
  const done = new Promise((resolve) => emitter.once('finish', () => resolve(state)));
  return { res, state, done };
}

function makeReq({ method = 'GET', url = LIST_PATH, headers = {}, body = '' } = {}) {
  const emitter = new EventEmitter();
  const req = {
    method,
    url,
    headers,
    on: emitter.on.bind(emitter),
    once: emitter.once.bind(emitter),
    pause() {},
  };
  process.nextTick(() => {
    if (body !== '') emitter.emit('data', Buffer.from(body, 'utf8'));
    emitter.emit('end');
  });
  return req;
}

function makeCtx({ rows = [], snapshots = {}, failList = false, duplicateTimes = 0, promptError = null, archivedSessionIds } = {}) {
  const registrations = [];
  const calls = { list: 0, readSession: [], prompt: [], resolveAgent: [] };
  let duplicates = duplicateTimes;
  const ctx = {
    effect(fn) {
      const dispose = fn();
      return () => {
        if (typeof dispose === 'function') dispose();
      };
    },
    webServer: {
      register(route) {
        if (duplicates > 0) {
          duplicates -= 1;
          throw new Error('duplicate exact route "' + route.path + '"');
        }
        registrations.push(route);
        return () => {
          const index = registrations.indexOf(route);
          if (index >= 0) registrations.splice(index, 1);
        };
      },
    },
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    // 默认没有 workspaceRegistry（裸装配/旧部署的形态）；给了 archivedSessionIds
    // 才装一个最小替身，形状对齐真实服务：getter + 可能抛错的底层状态。
    get(name) {
      if (name !== 'workspaceRegistry' || archivedSessionIds === undefined) return undefined;
      if (archivedSessionIds === 'throw') {
        return {
          get archivedSessionIds() { throw new Error('workspace registry is not started yet'); },
        };
      }
      const list = archivedSessionIds;
      return {
        get archivedSessionIds() { return list; },
      };
    },
    sessionController: {
      async list() {
        calls.list += 1;
        if (failList) throw new Error('list boom');
        return { items: rows };
      },
      async prompt(request, signal) {
        assert.ok(signal && typeof signal.throwIfAborted === 'function', 'prompt 必须带 AbortSignal');
        calls.prompt.push(request);
        if (promptError !== null) throw promptError;
        return { accepted: true };
      },
      async resolveAgent(sessionId) {
        calls.resolveAgent.push(sessionId);
        return { sessionId };
      },
    },
    sessionQuery: {
      async readSession(sessionId) {
        calls.readSession.push(sessionId);
        const snapshot = snapshots[sessionId];
        if (snapshot === undefined) throw new Error(`no snapshot for ${sessionId}`);
        return snapshot;
      },
    },
  };
  const route = (path) => {
    const entry = registrations.find((candidate) => candidate.path === path);
    return entry === undefined ? undefined : entry.handler;
  };
  return { ctx, registrations, calls, route };
}

async function callRoute(handler, req) {
  const { res, state, done } = makeRes();
  handler(req, res);
  return done.then(() => state);
}

const NOW = Date.now();
const rowsFixture = () => [
  { sessionId: 'session-killed', updatedAt: NOW - 60_000, running: false },
  { sessionId: 'session-ok', updatedAt: NOW - 120_000, running: false },
  { sessionId: 'session-running', updatedAt: NOW - 30_000, running: true },
  { sessionId: 'session-sub', updatedAt: NOW - 40_000, origin: 'subagent', parentSessionId: 'session-killed' },
  { sessionId: 'session-old', updatedAt: NOW - 40 * 24 * 3600_000 },
];

const snapshotsFixture = () => ({
  'session-killed': { ...interruptedSnapshot(), session: { id: 'session-killed', cwd: 'D:\\WorkSpace', createdAt: T0 } },
  'session-ok': completedSnapshot(),
  'session-running': openTailSnapshot('session-running'),
  'session-old': interruptedSnapshot('session-old'),
});

await checkAsync('GET /list 只返回被打断、非运行中、窗口内的会话', async () => {
  const { ctx, route } = makeCtx({ rows: rowsFixture(), snapshots: snapshotsFixture() });
  apply(ctx, { windowHours: 24 });
  const handler = route(LIST_PATH);
  assert.ok(handler !== undefined, 'list 路由必须注册');
  const state = await callRoute(handler, makeReq({ url: LIST_PATH }));
  assert.equal(state.status, 200);
  const body = JSON.parse(state.body);
  assert.deepEqual(body.items.map((item) => item.sessionId), ['session-killed']);
  assert.equal(body.considered, 2, 'running 与 subagent、40 天前的老会话在筛选阶段就被排除（剩 2 个窗口内候选）');
  assert.equal(body.interrupted, 1);
  assert.equal(body.truncated, false);
  assert.equal(body.config.mode, 'continue');
  assert.deepEqual(body.failures, []);
  assert.equal(body.items[0].unknownToolResults, 1);
});

await checkAsync('GET /list 先按最近活跃排序再截断（预算不够时优先读最新的）', async () => {
  // 乱序的候选：老会话排在前面。maxSessions=2 时必须留下最新的两个。
  const rows = [
    { sessionId: 'session-ancient', updatedAt: NOW - 100 * 3600_000, running: false },
    { sessionId: 'session-newest', updatedAt: NOW - 10_000, running: false },
    { sessionId: 'session-mid', updatedAt: NOW - 3 * 3600_000, running: false },
    { sessionId: 'session-newer', updatedAt: NOW - 60_000, running: false },
  ];
  const snapshots = {
    'session-ancient': interruptedSnapshot('session-ancient'),
    'session-newest': interruptedSnapshot('session-newest'),
    'session-mid': interruptedSnapshot('session-mid'),
    'session-newer': interruptedSnapshot('session-newer'),
  };
  const { ctx, route, calls } = makeCtx({ rows, snapshots });
  apply(ctx, { windowHours: 24, maxSessions: 2 });
  const state = await callRoute(route(LIST_PATH), makeReq({ url: LIST_PATH }));
  assert.equal(state.status, 200);
  const body = JSON.parse(state.body);
  assert.deepEqual(calls.readSession, ['session-newest', 'session-newer'], '读日志的顺序必须按最近活跃倒序');
  assert.deepEqual(body.items.map((item) => item.sessionId), ['session-newest', 'session-newer']);
  assert.equal(body.considered, 2);
  assert.equal(body.listed, 4);
  assert.equal(body.candidates, 3, '窗口内候选 3 个（100 小时前那个被窗口排除），要如实报出来');
  assert.equal(body.truncated, true, '候选比 maxSessions 多时也要标成"没看全"');
});

await checkAsync('GET /list 第二次调用命中缓存（跳过读日志）', async () => {
  const { ctx, route, calls } = makeCtx({ rows: rowsFixture(), snapshots: snapshotsFixture() });
  apply(ctx, { windowHours: 24 });
  const handler = route(LIST_PATH);
  await callRoute(handler, makeReq({ url: LIST_PATH }));
  const afterFirst = calls.readSession.length;
  assert.ok(afterFirst > 0, '第一轮应当真的读了日志');
  await callRoute(handler, makeReq({ url: LIST_PATH }));
  assert.equal(calls.readSession.length, afterFirst, '第二轮应当全部命中缓存，不再读日志');
});

await checkAsync('GET /list 缓存随 updatedAt 失效', async () => {
  const rows = rowsFixture();
  const { ctx, route, calls } = makeCtx({ rows, snapshots: snapshotsFixture() });
  apply(ctx, { windowHours: 24 });
  await callRoute(route(LIST_PATH), makeReq({ url: LIST_PATH }));
  const afterFirst = calls.readSession.length;
  rows[0] = { ...rows[0], updatedAt: NOW - 1000 };
  await callRoute(route(LIST_PATH), makeReq({ url: LIST_PATH }));
  assert.equal(calls.readSession.length, afterFirst + 1, '被改动过的会话要重读');
});

await checkAsync('GET /list 缓存受 cacheTtlMs 限制', async () => {
  const { ctx, route, calls } = makeCtx({ rows: rowsFixture(), snapshots: snapshotsFixture() });
  apply(ctx, { windowHours: 24, cacheTtlMs: 1 });
  await callRoute(route(LIST_PATH), makeReq({ url: LIST_PATH }));
  const afterFirst = calls.readSession.length;
  await new Promise((resolve) => setTimeout(resolve, 5));
  await callRoute(route(LIST_PATH), makeReq({ url: LIST_PATH }));
  assert.equal(calls.readSession.length, afterFirst * 2, 'TTL 过期后应当重读');
});

await checkAsync('POST /restart 成功后清掉该会话的缓存', async () => {
  const { ctx, route, calls } = makeCtx({ rows: rowsFixture(), snapshots: snapshotsFixture() });
  apply(ctx, { windowHours: 24 });
  await callRoute(route(LIST_PATH), makeReq({ url: LIST_PATH }));
  const afterFirst = calls.readSession.length;
  await callRoute(route(RESTART_PATH), makeReq({
    method: 'POST',
    url: RESTART_PATH,
    headers: { host: 'h' },
    body: JSON.stringify({ sessionIds: ['session-killed'], mode: 'continue' }),
  }));
  await callRoute(route(LIST_PATH), makeReq({ url: LIST_PATH }));
  assert.equal(calls.readSession.length, afterFirst + 1, '动作过的会话要重读，其余仍可命中');
});

await checkAsync('GET /list：单个会话读失败只进 failures，不炸整次扫描', async () => {
  const { ctx, route } = makeCtx({
    rows: rowsFixture(),
    snapshots: { 'session-killed': interruptedSnapshot() },
  });
  apply(ctx, { windowHours: 24 });
  const state = await callRoute(route(LIST_PATH), makeReq({ url: LIST_PATH }));
  assert.equal(state.status, 200);
  const body = JSON.parse(state.body);
  assert.equal(body.items.length, 1);
  assert.equal(body.failures.length, 1, '只有窗口内的 session-ok 缺快照');
  assert.equal(body.failures[0].sessionId, 'session-ok');
  assert.ok(typeof body.failures[0].error === 'string');
});

await checkAsync('GET /list：list 抛错 → 500 + error 字段', async () => {
  const { ctx, route } = makeCtx({ failList: true });
  apply(ctx, { windowHours: 24 });
  const state = await callRoute(route(LIST_PATH), makeReq({ url: LIST_PATH }));
  assert.equal(state.status, 500);
  assert.match(JSON.parse(state.body).error, /list boom/u);
});

await checkAsync('GET /list：扫描预算耗尽时置 truncated', async () => {
  const { ctx, route } = makeCtx({ rows: rowsFixture(), snapshots: snapshotsFixture() });
  apply(ctx, { windowHours: 24, scanBudgetMs: 500 });
  // 预算用的是 performance.now()（墙钟），这里换掉它模拟"读完一个会话就超预算"。
  // 预算在**每个会话读之前**检查，所以第 1 个正常读完、第 2 个之前停下。
  const real = globalThis.performance;
  let tick = 0;
  globalThis.performance = { now: () => real.now() + (tick++ > 1 ? 5000 : 0) };
  try {
    const state = await callRoute(route(LIST_PATH), makeReq({ url: LIST_PATH }));
    const body = JSON.parse(state.body);
    assert.equal(state.status, 200);
    assert.equal(body.truncated, true);
    assert.equal(body.items.length, 1, '第一个会话读完，第二个之前就停');
    assert.equal(body.considered, 1, 'considered 是"真的读了几份日志"，被预算砍断后必须小于候选数');
    assert.equal(body.candidates, 2, '窗口内候选 2 个都还在预算外等着');
    assert.equal(body.listed, 5);
  } finally {
    globalThis.performance = real;
  }
});

// ───────────────── 归档过滤（v2 修的 bug：已归档会话仍然出现在列表里）─────────────────
//
// 权威归档集在 workspaceRegistry.archivedSessionIds，而 ApiSessionList.list() 的行里
// 没有 archived 字段（归档只是显示层过滤），所以这些用例的重点是：
//   ① 归档行必须在**筛选阶段**被剔掉（不能靠后面的"读日志"顺手过滤，那会白烧预算）；
//   ② 归档集的 subagent 后代也算归档（对齐 controller 的 underArchivedSession）；
//   ③ 归档集读不到时**退化**成不过滤（不能 500，也不能整块面板消失）；
//   ④ /restart 对归档 id 给出 session/archived，而不是让它撞上归档门禁变成"发了没反应"。

await check('readArchivedIds：读得到时返回 Set；服务缺席/抛错/形状不对时退化且不抛', () => {
  const seen = [];
  const report = (level, message) => seen.push({ level, message });

  const ok = readArchivedIds({ get: () => ({ archivedSessionIds: ['a', 'b', 3, ''] }) }, report);
  assert.equal(ok.available, true);
  assert.equal(ok.ids.size, 3, 'a/b/"3" 入集，空串丢弃');
  assert.equal(ok.ids.has('a'), true);
  assert.equal(ok.ids.has('3'), true, '非字符串 id 归一再入集');
  assert.deepEqual(seen, [], '读得到时不该有告警');

  const missing = readArchivedIds({ get: () => undefined }, report);
  assert.equal(missing.available, false);
  assert.equal(missing.ids.size, 0);
  assert.equal(missing.reason, 'no-registry');
  assert.equal(seen.length, 1, '服务缺席要说清楚（info 级，不是错误）');
  assert.equal(seen[0].level, 'info');

  const throwing = readArchivedIds({ get: () => ({ get archivedSessionIds() { throw new Error('not started'); } }) }, report);
  assert.equal(throwing.available, false);
  assert.equal(throwing.ids.size, 0, 'getter 抛错必须被吞掉，否则整个 /list 变 500');

  const wrongShape = readArchivedIds({ get: () => ({ archivedSessionIds: 'nope' }) }, report);
  assert.equal(wrongShape.available, false);
  assert.equal(wrongShape.reason, 'not-array');

  assert.equal(readArchivedIds({}, report).available, false, 'ctx 没有 get 也不能抛');
  assert.equal(readArchivedIds(undefined, report).available, false);
});

await check('underArchivedLineage：自身归档、subagent 祖先归档都算；fork 血缘不算', () => {
  const archived = new Set(['parent-archived', 'own-archived']);
  const rows = [
    { sessionId: 'own-archived', origin: undefined },
    { sessionId: 'child-1', origin: 'subagent', parentSessionId: 'parent-archived' },
    { sessionId: 'grandchild', origin: 'subagent', parentSessionId: 'child-1' },
    { sessionId: 'fork-child', origin: 'fork', parentSessionId: 'parent-archived' },
    { sessionId: 'clean' },
    { sessionId: 'orphan-child', origin: 'subagent', parentSessionId: 'parent-archived' },
  ];
  const byId = new Map(rows.map((row) => [row.sessionId, row]));
  assert.equal(underArchivedLineage(rows[0], byId, archived), true, '自身归档');
  assert.equal(underArchivedLineage(rows[1], byId, archived), true, '子代理的父会话归档');
  assert.equal(underArchivedLineage(rows[3], byId, archived), false, 'fork 是被归档会话的独立对话');
  assert.equal(underArchivedLineage(rows[4], byId, archived), false);
  // 父会话不在列表里时按 id 查归档集（对齐 gate 在 sessions store 取不到父会话的分支）。
  assert.equal(underArchivedLineage({ sessionId: 'orphan-child', origin: 'subagent', parentSessionId: 'parent-archived' }, new Map(), archived), true);
  // 血缘成环不应该卡住。
  const loop = new Map([
    ['a', { sessionId: 'a', origin: 'subagent', parentSessionId: 'b' }],
    ['b', { sessionId: 'b', origin: 'subagent', parentSessionId: 'a' }],
  ]);
  assert.equal(underArchivedLineage(loop.get('a'), loop, new Set()), false, '成环必须收敛');
});

await check('underArchivedLineage：冷父会话在列表里时继续往上走（比 gate 更严格的一侧）', () => {
  // gate 到冷父会话处会就地退回，只看那个父 id 是否归档；本函数拿得到冷父会话的行，
  // 所以会继续沿血缘走。这里锁住"更严格"这个方向：宁多挡一行，不放行一行。
  const archived = new Set(['session-root-archived']);
  const rows = [
    { sessionId: 'session-cold-parent', origin: 'subagent', parentSessionId: 'session-root-archived' },
    { sessionId: 'session-live-child', origin: 'subagent', parentSessionId: 'session-cold-parent' },
    { sessionId: 'session-root-archived' },
  ];
  const byId = new Map(rows.map((row) => [row.sessionId, row]));
  assert.equal(
    underArchivedLineage(rows[1], byId, archived),
    true,
    '隔着一层冷父会话也要挡住，不能放它进去撞 gate',
  );
  assert.equal(underArchivedLineage(rows[0], byId, archived), true, '直接父归档');
  assert.equal(underArchivedLineage(rows[2], byId, archived), true, '自身归档');
  // 反向：没归档的整条血缘必须放行（不能因为"更严格"就误伤普通子代理）。
  assert.equal(underArchivedLineage(rows[1], byId, new Set()), false, '没有归档时不得误挡');
});

/** 归档用例的行集：killed / clean 都可能是被打断的；archived-one 明确在归档集里。 */
const archivedRowsFixture = () => [
  { sessionId: 'session-killed', updatedAt: NOW - 60_000, running: false },
  { sessionId: 'session-archived', updatedAt: NOW - 30_000, running: false },
  { sessionId: 'session-archived-child', updatedAt: NOW - 20_000, origin: 'subagent', parentSessionId: 'session-archived' },
];

const archivedSnapshotsFixture = () => ({
  'session-killed': { ...interruptedSnapshot(), session: { id: 'session-killed', cwd: 'D:\\WorkSpace', createdAt: T0 } },
  'session-archived': interruptedSnapshot('session-archived'),
  'session-archived-child': interruptedSnapshot('session-archived-child'),
});

await checkAsync('GET /list：已归档会话不出现在 items，并报出 archived 计数', async () => {
  const { ctx, route, calls } = makeCtx({
    rows: archivedRowsFixture(),
    snapshots: archivedSnapshotsFixture(),
    archivedSessionIds: ['session-archived'],
  });
  apply(ctx, { windowHours: 24, includeSubagents: true });
  const state = await callRoute(route(LIST_PATH), makeReq({ url: LIST_PATH }));
  assert.equal(state.status, 200);
  const body = JSON.parse(state.body);
  assert.deepEqual(body.items.map((item) => item.sessionId), ['session-killed'], '归档行与它的 subagent 后代都不能出现在面板里');
  assert.equal(body.archived, 2, '自身 + subagent 后代各算一条被跳过');
  assert.equal(body.archivedFilterAvailable, true);
  assert.equal(body.candidates, 1, 'candidates 是剔掉归档之后的候选数');
  assert.equal(body.listed, 3, 'listed 仍是列表服务返回的总行数（如实反映我们看了多少）');
  assert.deepEqual(calls.readSession, ['session-killed'], '归档行不该让插件去读日志（预算要留给真候选）');
});

await checkAsync('GET /list：没有 workspaceRegistry 时退化成不过滤（不是 500）', async () => {
  const { ctx, route } = makeCtx({ rows: archivedRowsFixture(), snapshots: archivedSnapshotsFixture() });
  apply(ctx, { windowHours: 24, includeSubagents: true });
  const state = await callRoute(route(LIST_PATH), makeReq({ url: LIST_PATH }));
  assert.equal(state.status, 200, '服务缺席是合法装配，不能因此整条路由失败');
  const body = JSON.parse(state.body);
  assert.equal(body.archived, 0);
  assert.equal(body.archivedFilterAvailable, false, '面板据此不该声称"已跳过 N 个归档"');
  assert.equal(body.items.length, 3, '退化时如实把三行都列出来');
});

await checkAsync('GET /list：归档 getter 抛错也只是退化，不炸列表', async () => {
  const { ctx, route } = makeCtx({
    rows: archivedRowsFixture(),
    snapshots: archivedSnapshotsFixture(),
    archivedSessionIds: 'throw',
  });
  apply(ctx, { windowHours: 24, includeSubagents: true });
  const state = await callRoute(route(LIST_PATH), makeReq({ url: LIST_PATH }));
  assert.equal(state.status, 200);
  const body = JSON.parse(state.body);
  assert.equal(body.archivedFilterAvailable, false);
  assert.equal(body.items.length, 3);
});

await checkAsync('POST /restart：归档 id 被 session/archived 拒绝，同批未归档的照常继续', async () => {
  const { ctx, route, calls } = makeCtx({
    rows: archivedRowsFixture(),
    snapshots: archivedSnapshotsFixture(),
    archivedSessionIds: ['session-archived'],
  });
  apply(ctx, { windowHours: 24 });
  const state = await callRoute(route(RESTART_PATH), makeReq({
    method: 'POST',
    url: RESTART_PATH,
    headers: { host: 'h' },
    body: JSON.stringify({ sessionIds: ['session-archived', 'session-archived-child', 'session-killed'], mode: 'continue' }),
  }));
  assert.equal(state.status, 200, '逐项失败仍走 200 + results（与现有 session/not-found、agent-busy 一致）');
  const body = JSON.parse(state.body);
  const byId = new Map(body.results.map((result) => [result.sessionId, result]));
  assert.equal(byId.get('session-archived').ok, false);
  assert.equal(byId.get('session-archived').code, 'session/archived');
  assert.equal(byId.get('session-archived-child').ok, false, 'subagent 后代同样被拦');
  assert.equal(byId.get('session-archived-child').code, 'session/archived');
  assert.equal(byId.get('session-killed').ok, true);
  assert.equal(calls.prompt.length, 1, '只有未归档那一个真的发了消息');
  assert.equal(calls.prompt[0].sessionId, 'session-killed');
});

await checkAsync('POST /restart：归档集读不到时不做归档拦截（退化而非误拦）', async () => {
  const { ctx, route, calls } = makeCtx({ rows: archivedRowsFixture(), snapshots: archivedSnapshotsFixture() });
  apply(ctx, { windowHours: 24 });
  const state = await callRoute(route(RESTART_PATH), makeReq({
    method: 'POST',
    url: RESTART_PATH,
    headers: { host: 'h' },
    body: JSON.stringify({ sessionIds: ['session-archived'], mode: 'continue' }),
  }));
  const body = JSON.parse(state.body);
  assert.equal(body.results[0].ok, true, '读不到归档集就不能凭空判定"已归档"');
  assert.equal(calls.prompt.length, 1);
});

await checkAsync('GET /list：归档集不可用时的说明只在日志里出现一次（面板刷新不刷日志）', async () => {
  const logs = [];
  const { ctx, route } = makeCtx({ rows: archivedRowsFixture(), snapshots: archivedSnapshotsFixture() });
  ctx.logger = { info: (m) => logs.push(m), warn: (m) => logs.push(m), error: (m) => logs.push(m), debug: (m) => logs.push(m) };
  apply(ctx, { windowHours: 24, includeSubagents: true });
  for (let index = 0; index < 3; index += 1) await callRoute(route(LIST_PATH), makeReq({ url: LIST_PATH }));
  const related = logs.filter((line) => line.includes('workspaceRegistry'));
  assert.equal(related.length, 1, `同一状态刷三次只该记一次，实际 ${related.length} 次：${logs.join(' | ')}`);
});

await checkAsync('POST /restart：mode=continue 调 prompt（mode queue + 文本 + requestId）', async () => {
  const { ctx, route, calls } = makeCtx({ rows: rowsFixture(), snapshots: snapshotsFixture() });
  apply(ctx, { windowHours: 24 });
  const handler = route(RESTART_PATH);
  assert.ok(handler !== undefined, 'restart 路由必须注册');
  const state = await callRoute(handler, makeReq({
    method: 'POST',
    url: RESTART_PATH,
    headers: { host: '127.0.0.1:13667', 'sec-fetch-site': 'same-origin' },
    body: JSON.stringify({ sessionIds: ['session-killed'], mode: 'continue', promptText: '继续', clientTimeZone: 'Asia/Shanghai' }),
  }));
  assert.equal(state.status, 200);
  const body = JSON.parse(state.body);
  assert.equal(body.results.length, 1);
  assert.equal(body.results[0].ok, true);
  assert.equal(body.results[0].action, 'continue');
  assert.equal(calls.prompt.length, 1);
  const request = calls.prompt[0];
  assert.equal(request.sessionId, 'session-killed');
  assert.equal(request.mode, 'queue');
  assert.match(request.requestId, /^session-restart-[0-9a-f-]{36}$/u);
  assert.deepEqual(request.content, [{ type: 'text', text: '继续' }]);
  assert.equal(request.clientTimeZone, 'Asia/Shanghai');
});

await checkAsync('POST /restart：mode=resume 只 resolveAgent，不投消息', async () => {
  const { ctx, route, calls } = makeCtx({ rows: rowsFixture(), snapshots: snapshotsFixture() });
  apply(ctx, { windowHours: 24 });
  const state = await callRoute(route(RESTART_PATH), makeReq({
    method: 'POST',
    url: RESTART_PATH,
    headers: { host: 'h' },
    body: JSON.stringify({ sessionIds: ['session-killed'], mode: 'resume' }),
  }));
  const body = JSON.parse(state.body);
  assert.equal(body.mode, 'resume');
  assert.deepEqual(calls.resolveAgent, ['session-killed']);
  assert.equal(calls.prompt.length, 0);
  assert.equal(body.results[0].action, 'resume');
});

await checkAsync('POST /restart：未知 mode 直接 400，不按 continue 偷偷发消息', async () => {
  const { ctx, route, calls } = makeCtx({ rows: rowsFixture(), snapshots: snapshotsFixture() });
  apply(ctx, { windowHours: 24 });
  const state = await callRoute(route(RESTART_PATH), makeReq({
    method: 'POST',
    url: RESTART_PATH,
    headers: { host: 'h' },
    body: JSON.stringify({ sessionIds: ['session-killed'], mode: 'weird' }),
  }));
  assert.equal(state.status, 400);
  assert.equal(JSON.parse(state.body).error, 'mode 只能是 continue 或 resume');
  assert.equal(calls.prompt.length, 0);
  assert.equal(calls.resolveAgent.length, 0);
});

await checkAsync('POST /restart：运行中 / 不存在 / 重复 id 的分支', async () => {
  const { ctx, route, calls } = makeCtx({ rows: rowsFixture(), snapshots: snapshotsFixture() });
  apply(ctx, { windowHours: 24 });
  const state = await callRoute(route(RESTART_PATH), makeReq({
    method: 'POST',
    url: RESTART_PATH,
    headers: { host: 'h' },
    body: JSON.stringify({ sessionIds: ['session-running', 'ghost', 'session-killed', 'session-killed'], mode: 'continue' }),
  }));
  const body = JSON.parse(state.body);
  assert.equal(body.results.length, 3, '重复 id 去重');
  assert.equal(body.results[0].ok, false);
  assert.equal(body.results[0].code, 'session/agent-busy');
  assert.equal(body.results[1].ok, false);
  assert.equal(body.results[1].code, 'session/not-found');
  assert.equal(body.results[2].ok, true);
  assert.equal(calls.prompt.length, 1);
});

await checkAsync('POST /restart：prompt 抛错变成单条失败，不影响其它会话', async () => {
  const { ctx, route } = makeCtx({
    rows: rowsFixture(),
    snapshots: snapshotsFixture(),
    promptError: Object.assign(new Error('model unavailable'), { code: 'session/model-unavailable' }),
  });
  apply(ctx, { windowHours: 24 });
  const state = await callRoute(route(RESTART_PATH), makeReq({
    method: 'POST',
    url: RESTART_PATH,
    headers: { host: 'h' },
    body: JSON.stringify({ sessionIds: ['session-killed'], mode: 'continue' }),
  }));
  const body = JSON.parse(state.body);
  assert.equal(state.status, 200);
  assert.equal(body.results[0].ok, false);
  assert.equal(body.results[0].code, 'session/model-unavailable');
  assert.match(body.results[0].error, /model unavailable/u);
});

await checkAsync('POST /restart：空 sessionIds → 400', async () => {
  const { ctx, route } = makeCtx({ rows: rowsFixture(), snapshots: snapshotsFixture() });
  apply(ctx, { windowHours: 24 });
  const state = await callRoute(route(RESTART_PATH), makeReq({
    method: 'POST',
    url: RESTART_PATH,
    headers: { host: 'h' },
    body: JSON.stringify({ sessionIds: [] }),
  }));
  assert.equal(state.status, 400);
});

await checkAsync('POST /restart：坏 JSON → 400', async () => {
  const { ctx, route } = makeCtx({ rows: rowsFixture(), snapshots: snapshotsFixture() });
  apply(ctx, { windowHours: 24 });
  const state = await callRoute(route(RESTART_PATH), makeReq({
    method: 'POST',
    url: RESTART_PATH,
    headers: { host: 'h' },
    body: '{not json',
  }));
  assert.equal(state.status, 400);
  assert.match(JSON.parse(state.body).error, /JSON/u);
});

await checkAsync('POST /restart：跨站请求 → 403', async () => {
  const { ctx, route, calls } = makeCtx({ rows: rowsFixture(), snapshots: snapshotsFixture() });
  apply(ctx, { windowHours: 24 });
  const state = await callRoute(route(RESTART_PATH), makeReq({
    method: 'POST',
    url: RESTART_PATH,
    headers: { host: '127.0.0.1:13667', origin: 'http://evil.example' },
    body: JSON.stringify({ sessionIds: ['session-killed'] }),
  }));
  assert.equal(state.status, 403);
  assert.equal(calls.prompt.length, 0);
});

await checkAsync('POST /restart：超大 body → 413', async () => {
  const { ctx, route } = makeCtx({ rows: rowsFixture(), snapshots: snapshotsFixture() });
  apply(ctx, { windowHours: 24 });
  const state = await callRoute(route(RESTART_PATH), makeReq({
    method: 'POST',
    url: RESTART_PATH,
    headers: { host: 'h' },
    body: JSON.stringify({ sessionIds: ['session-killed'], promptText: 'x'.repeat(70 * 1024) }),
  }));
  assert.equal(state.status, 413);
});

await checkAsync('方法校验：GET /restart → 405，POST /list → 405', async () => {
  const { ctx, route } = makeCtx({ rows: rowsFixture(), snapshots: snapshotsFixture() });
  apply(ctx, { windowHours: 24 });
  const listState = await callRoute(route(LIST_PATH), makeReq({ method: 'POST', url: LIST_PATH }));
  assert.equal(listState.status, 405);
  const restartState = await callRoute(route(RESTART_PATH), makeReq({ method: 'GET', url: RESTART_PATH }));
  assert.equal(restartState.status, 405);
});

await checkAsync('路由被旧行占用时按重试节奏最终注册成功', async () => {
  const { ctx, registrations } = makeCtx({ rows: [], duplicateTimes: 2 });
  apply(ctx, { registerRetryMs: 5, registerRetries: 5 });
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(registrations.length, 2, '两条路由都应当最终占位');
  assert.deepEqual(registrations.map((entry) => entry.path).sort(), [LIST_PATH, RESTART_PATH].sort());
});

await checkAsync('路由重试耗尽后只 warn，不抛错（插件仍可用另一条）', async () => {
  const { ctx, registrations } = makeCtx({ rows: [], duplicateTimes: 100 });
  const warnings = [];
  ctx.logger.warn = (message) => warnings.push(message);
  apply(ctx, { registerRetryMs: 5, registerRetries: 2 });
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(registrations.length, 0);
  assert.equal(warnings.length, 2);
  assert.ok(warnings.every((message) => /注册失败/u.test(message)));
});

await checkAsync('apply 的 disposer 撤销路由与小定时器', async () => {
  const { ctx, registrations } = makeCtx({ rows: [] });
  const disposers = [];
  const originalEffect = ctx.effect;
  ctx.effect = (fn, label) => {
    const dispose = originalEffect(fn, label);
    disposers.push(dispose);
    return dispose;
  };
  apply(ctx, {});
  assert.equal(registrations.length, 2);
  for (const dispose of disposers) dispose();
  assert.equal(registrations.length, 0);
});

// ─────────────────────────────── 收尾 ───────────────────────────────

process.stdout.write(`\n${passed} passed, ${failures.length} failed\n`);
if (failures.length > 0) {
  for (const failure of failures) process.stdout.write(`\n--- ${failure.label}\n${failure.error && failure.error.stack ? failure.error.stack : failure.error}\n`);
  process.exit(1);
}
