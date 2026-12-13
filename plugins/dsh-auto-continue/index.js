/**
 * dsh-auto-continue — 「输出 token 上限」截断自动续推（host 半边）。
 *
 * 触发契约（证据链，DSH 0.2.2-rc.5）：
 *   模型输出达到请求级 maxTokens → provider stop_reason 'max_tokens'（DeepSeek
 *   Messages，dsh-llm-deepseek/src/translate.ts:100）或 'length'（pi-ai，
 *   dsh-llm-pi-ai/src/stream.ts:117）→ FinishReason { kind:'max-tokens' }
 *   （dsh-llm/src/types.ts:166）→ dsh-agent-loop/src/agent.ts:590 step 以
 *   {kind:'max-tokens'} 收束 → 粘性轮结局（agent.ts:374-379）→ 会话事件
 *   turn/end { reason:{kind:'max-tokens'} }（agent.ts:428）。网页端把它渲染成
 *   「已达到输出 token 上限 / 回答被截断……发送“继续”可让模型接着输出」
 *   （dsh-client-ui-chat/src/client/locale.ts:190-191，渲染节点
 *   conversation-nodes/turn-max-tokens.ts:42-55）。
 *
 * 本插件监听同一条服务端事件（ctx.on('session/event')，官方同款消费者：
 * dsh-goal-round-driver/src/index.ts:338），若本会话开关启用，就把可配置文本
 * （默认「继续」）经公开 Host 服务 ctx.sessionController.prompt() 投回该会话——
 * 与人手打一句「继续」完全同一条链路（dsh-api-session-controller/src/commands.ts:321-387
 * → agent.followup → inbox 'next-turn' 持久入列 agent/inbox/spliced → 驱动自动开
 * 新一轮），且 requestId 幂等（commands.ts:390-413）、冷会话自动 resume
 * （resolveAgent）。本机先例：dsh-session-restart/entry-v2.js:682-688。
 *
 * 护栏（每条独立判据，任一不满足即跳过，绝不硬来）：
 *   1. 开关：本会话 override > 全局默认（默认关）。
 *   2. 子代理会话默认跳过（session.header.origin === 'subagent'，可开）。
 *   3. goal 驱动轮跳过：该轮唤醒消息 source.kind === 'goal' 时交给官方
 *      goal-round-driver（其对 max-tokens 的既定策略是 disarm，
 *      dsh-goal-round-driver/src/index.ts:348-351，双写只会互相踩）。
 *   4. 排队优先：注入前 agent.inbox.hasPending 则跳过——人已经在输入/别的
 *      驱动者已入列。
 *   5. 连续预算：每会话连续自动续推 ≤ maxContinues（默认 8）；任何非
 *      max-tokens 收尾（completed/aborted/error/interrupted/blocked）清零计数。
 *   6. 去重：自动注入用确定性 requestId 'auto-continue-<sid>-t<turn>'，同轮
 *      重放被 prompt 回执账本幂等吞掉；同轮只自动注入一次。
 *   7. 延迟注入：turn/end 发布期是同步临界区（dsh-session/src/index.ts:960-962
 *      重入闸「session append cannot reenter」），监听器只记账，真正的 prompt 由
 *      injectDelayMs（默认 400ms）后的定时器发出，让可能正在抢跑的人手输入赢。
 *
 * 工具箱（dsh-workbench）契约：本插件不写任何前端代码，只出三条本机路由，由
 * 工作箱按通用件渲染（行注册表在 dsh-workbench/index.js 的 ACTIONS，row id
 * 'auto-continue'；工作箱轮询 GET <前缀>/status，动作 POST <前缀>/action，
 * 二级菜单 GET/POST <前缀>/menu，与 dsh-inject-switch 同款）。
 *
 * 边界：只读会话事件、只经 sessionController.prompt 注入、只写自己的
 * $DSH_HOME/dsh-auto-continue/state.json。不碰 inbox 内部状态、不改宿主、
 * 不装/卸任何插件。config 可被 profile patch 层的 {id, config} 覆盖
 * （整表替换语义，见 dsh-config-editor；本插件对缺键回退默认值）。
 *
 * @module dsh-auto-continue
 */

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const name = 'auto-continue';

/** 硬依赖：没有 webServer 就没有路由；没有 sessionController 就既检测不了也注入不了。 */
export const inject = ['webServer', 'sessionController'];

const ROUTE = '/dsh-auto-continue';
const STATE_VERSION = 1;
const MAX_BODY_BYTES = 64 * 1024;
/** state.json 里 sessions 表的软上限：超额按 touched 淘汰未启用条目。 */
const SESSION_CAP = 300;
/** 「立即续推一次」回看日志尾巴的事件数窗口。 */
const TAIL_WINDOW = 64;

/** 可调默认值；profile patch 层可用 config 覆盖同名键。 */
export const DEFAULTS = {
  /** 全局默认：新会话（无 override）是否自动续推。默认关——这是显式 opt-in 工具。 */
  defaultEnabled: false,
  /** 截断后作为用户消息发出的文本。 */
  promptText: '继续',
  /** 每会话「连续截断」的自动续推上限；任何非截断收尾清零。 */
  maxContinues: 8,
  /** 子代理会话是否也续推。默认关：子代理被截断由父会话/子代理管理器决策。 */
  includeSubagents: false,
  /** 截断发生到实际注入的延迟：让可能正在抢跑的人手输入/队列消息赢。 */
  injectDelayMs: 400,
};

// ── 路径与落盘（与 inject-switch/workbench 同一套纪律：tmp+rename 原子写） ──────

function dshHome() {
  const env = typeof process.env.DSH_HOME === 'string' ? process.env.DSH_HOME.trim() : '';
  return env !== '' ? env : join(homedir(), '.dsh');
}

function statePath() {
  return join(dshHome(), 'dsh-auto-continue', 'state.json');
}

function readJson(file, fallback) {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return parsed !== null && typeof parsed === 'object' ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function writeAtomic(file, text) {
  mkdirSync(dirname(file), { recursive: true });
  const temp = file + '.tmp-' + process.pid + '-' + Date.now();
  writeFileSync(temp, text, 'utf8');
  try {
    renameSync(temp, file);
  } catch {
    // Windows 上 rename 撞并发读时退回直接写（本插件是唯一写者，概率极低）。
    writeFileSync(file, text, 'utf8');
    try { rmSync(temp, { force: true }); } catch { /* 尽力 */ }
  }
}

// ── 纯逻辑（导出供 selftest.mjs 离线断言） ────────────────────────────────────

const errorText = (error) => String(error instanceof Error ? error.message : error);

/** 数值夹取。 */
export function clampInt(value, min, max, fallback) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  const rounded = Math.trunc(parsed);
  if (rounded < min) return min;
  if (rounded > max) return max;
  return rounded;
}

/** 文本夹取。 */
function clampText(value, fallback, limit) {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  if (trimmed === '') return fallback;
  return trimmed.length > limit ? trimmed.slice(0, limit) : trimmed;
}

/** 配置归一：只收已知键，数值夹区间，其余回退默认值（session-restart 同款）。 */
export function normalizeConfig(config = {}) {
  const source = config !== null && typeof config === 'object' ? config : {};
  const bool = (value, fallback) => (typeof value === 'boolean' ? value : fallback);
  return {
    defaultEnabled: bool(source.defaultEnabled, DEFAULTS.defaultEnabled),
    promptText: clampText(source.promptText, DEFAULTS.promptText, 200),
    maxContinues: clampInt(source.maxContinues, 1, 32, DEFAULTS.maxContinues),
    includeSubagents: bool(source.includeSubagents, DEFAULTS.includeSubagents),
    injectDelayMs: clampInt(source.injectDelayMs, 0, 5000, DEFAULTS.injectDelayMs),
  };
}

/**
 * 状态归一：文件值优先，缺键/坏值回退 options；sessions 表逐条消毒。
 * 版本不认识 → 从默认值重来（状态是非关键数据，宁可丢不可猜）。
 */
export function normalizeState(raw, options) {
  const source = raw !== null && typeof raw === 'object' ? raw : {};
  const sessionsSource = source.version === STATE_VERSION && typeof source.sessions === 'object'
    && source.sessions !== null && !Array.isArray(source.sessions)
    ? source.sessions : {};
  const sessions = {};
  for (const [sid, value] of Object.entries(sessionsSource)) {
    if (typeof sid !== 'string' || sid === '' || value === null || typeof value !== 'object') continue;
    const record = {
      autoCount: clampInt(value.autoCount, 0, Number.MAX_SAFE_INTEGER, 0),
      touched: clampInt(value.touched, 0, Number.MAX_SAFE_INTEGER, Date.now()),
    };
    if (typeof value.enabled === 'boolean') record.enabled = value.enabled;
    if (typeof value.lastInjectedTurn === 'number' && Number.isFinite(value.lastInjectedTurn)) {
      record.lastInjectedTurn = value.lastInjectedTurn;
    }
    if (typeof value.lastInjectedAt === 'string' && value.lastInjectedAt !== '') {
      record.lastInjectedAt = value.lastInjectedAt;
    }
    if (typeof value.lastSkip === 'string' && value.lastSkip !== '') record.lastSkip = value.lastSkip;
    if (typeof value.lastError === 'string' && value.lastError !== '') record.lastError = value.lastError;
    if (typeof value.lastErrorAt === 'string' && value.lastErrorAt !== '') {
      record.lastErrorAt = value.lastErrorAt;
    }
    sessions[sid] = record;
  }
  return {
    version: STATE_VERSION,
    defaultEnabled: typeof source.defaultEnabled === 'boolean'
      ? source.defaultEnabled : options.defaultEnabled,
    promptText: clampText(source.promptText, options.promptText, 200),
    maxContinues: clampInt(source.maxContinues, 1, 32, options.maxContinues),
    includeSubagents: typeof source.includeSubagents === 'boolean'
      ? source.includeSubagents : options.includeSubagents,
    injectDelayMs: clampInt(source.injectDelayMs, 0, 5000, options.injectDelayMs),
    sessions,
  };
}

/** 有效启用态：会话 override > 全局默认；override=false 的显式关永远压过默认开。 */
export function effectiveEnabled(record, defaultEnabled) {
  if (record !== null && typeof record === 'object' && typeof record.enabled === 'boolean') {
    return record.enabled;
  }
  return defaultEnabled === true;
}

/**
 * 截断发生时是否自动注入的纯判定。判据顺序即优先级，skip 时带 reason 供菜单展示。
 * @returns {{ action: 'inject' } | { action: 'skip', reason: string }}
 */
export function decideAuto(input) {
  const value = input !== null && typeof input === 'object' ? input : {};
  const enabled = value.enabled;
  const isSubagent = value.isSubagent;
  const includeSubagents = value.includeSubagents;
  const wakingKind = value.wakingKind;
  const autoCount = value.autoCount;
  const maxContinues = value.maxContinues;
  const turn = value.turn;
  const lastInjectedTurn = value.lastInjectedTurn;
  const hasPending = value.hasPending;
  if (enabled !== true) return { action: 'skip', reason: 'disabled' };
  if (isSubagent === true && includeSubagents !== true) {
    return { action: 'skip', reason: 'subagent' };
  }
  if (wakingKind === 'goal') return { action: 'skip', reason: 'goal-round' };
  if (hasPending === true) return { action: 'skip', reason: 'pending-input' };
  if (typeof lastInjectedTurn === 'number' && lastInjectedTurn === turn) {
    return { action: 'skip', reason: 'already-injected' };
  }
  if (clampInt(autoCount, 0, Number.MAX_SAFE_INTEGER, 0) >= maxContinues) {
    return { action: 'skip', reason: 'budget' };
  }
  return { action: 'inject' };
}

/** 从一段日志里找最后一个 turn/end（「立即续推」的判据读取）。 */
export function lastTurnEndOf(events) {
  if (!Array.isArray(events)) return undefined;
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event !== null && typeof event === 'object' && event.type === 'turn/end') return event;
  }
  return undefined;
}

// ── 路由守卫（与 dsh-inject-switch / dsh-admin-channel 同一套） ────────────────
// 工作箱在 host 进程内 fetch（不带 Origin / Sec-Fetch-Site），浏览器页面一律 403。

function sendJson(res, status, value) {
  if (res.headersSent === true || res.writableEnded === true) {
    res.destroy?.();
    return false;
  }
  let text;
  try {
    text = JSON.stringify(value);
  } catch {
    text = JSON.stringify({ error: '响应无法序列化为 JSON' });
    status = 500;
  }
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(text);
  return true;
}

const isLoopbackRequest = (req) => {
  const address = req.socket?.remoteAddress ?? '';
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
};

function isBrowserRequest(req) {
  const origin = req.headers.origin;
  if (typeof origin === 'string' && origin !== '') return true;
  const site = req.headers['sec-fetch-site'];
  return typeof site === 'string' && site !== '';
}

function rejectUnsafeRequest(req, res) {
  if (!isLoopbackRequest(req)) {
    sendJson(res, 403, { error: '仅接受本机回环请求' });
    return true;
  }
  if (isBrowserRequest(req)) {
    sendJson(res, 403, { error: 'cross-origin request rejected' });
    return true;
  }
  return false;
}

function readJsonBody(req) {
  return new Promise((resolveBody, rejectBody) => {
    const chunks = [];
    let size = 0;
    let done = false;
    const finish = (error, value) => {
      if (done) return;
      done = true;
      if (error) rejectBody(error);
      else resolveBody(value);
    };
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        finish(Object.assign(new Error('请求体过大'), { status: 413 }));
        req.destroy?.();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (text === '') return finish(null, {});
      try {
        const parsed = JSON.parse(text);
        finish(null, parsed !== null && typeof parsed === 'object' ? parsed : {});
      } catch (error) {
        finish(Object.assign(new Error('请求体不是 JSON：' + error.message), { status: 400 }));
      }
    });
    req.on('error', (error) => finish(error));
  });
}

// ── 插件主体 ─────────────────────────────────────────────────────────────────

export function apply(ctx, config = {}) {
  const options = normalizeConfig(config);
  const log = (level, text) => {
    try {
      ctx.logger?.[level]?.(text);
    } catch { /* 日志失败不影响插件 */ }
  };

  // 状态：文件值优先，缺键回退 config 默认。全程内存持有，落盘原子。
  const state = normalizeState(readJson(statePath(), {}), options);
  const persist = () => {
    // 软上限：未启用的陈旧条目先淘汰（启用的永远保留）。
    const entries = Object.entries(state.sessions);
    if (entries.length > SESSION_CAP) {
      const stale = entries
        .filter((entry) => entry[1].enabled !== true)
        .sort((a, b) => (a[1].touched ?? 0) - (b[1].touched ?? 0));
      for (const entry of stale.slice(0, entries.length - SESSION_CAP)) delete state.sessions[entry[0]];
    }
    try {
      writeAtomic(statePath(), JSON.stringify(state, null, 2) + '\n');
    } catch (error) {
      log('warn', 'dsh-auto-continue: 状态落盘失败：' + errorText(error));
    }
  };

  /** 本会话唤醒消息的 source.kind（goal 轮判据；用后即清，Map 不随会话数膨胀）。 */
  const wakingKinds = new Map();
  /** 每会话至多一个待注入定时器。 */
  const timers = new Map();

  const enabledOf = (sid) => effectiveEnabled(state.sessions[sid], state.defaultEnabled);

  const recordOf = (sid) => {
    let record = state.sessions[sid];
    if (record === undefined) {
      record = { autoCount: 0, touched: Date.now() };
      state.sessions[sid] = record;
    }
    return record;
  };

  const noteSkip = (sid, reason) => {
    const record = state.sessions[sid];
    if (record !== undefined && record.lastSkip !== reason) {
      record.lastSkip = reason;
      record.touched = Date.now();
      persist();
    }
  };

  /** 注入一段文本为普通用户消息（与人手发送同链路；requestId 幂等）。 */
  const injectContinue = async (sid, turn, manual) => {
    const requestId = manual === true
      ? 'auto-continue-' + sid + '-t' + turn + '-m' + Date.now().toString(36)
      : 'auto-continue-' + sid + '-t' + turn;
    await ctx.sessionController.prompt({
      requestId,
      sessionId: sid,
      mode: 'queue',
      content: [{ type: 'text', text: state.promptText }],
    }, new AbortController().signal);
  };

  /** 延迟窗口到点后的自动注入：复核开关与队列，让人手输入永远优先。 */
  const fireAuto = async (sid, turn) => {
    try {
      if (enabledOf(sid) !== true) {
        noteSkip(sid, 'disabled-at-fire');
        return;
      }
      const agents = ctx.get('agents');
      const agent = typeof agents?.get === 'function' ? agents.get(sid) : undefined;
      if (agent !== undefined && agent?.inbox?.hasPending === true) {
        noteSkip(sid, 'pending-at-fire');
        return;
      }
      await injectContinue(sid, turn, false);
      log('info', 'dsh-auto-continue: 已向 <' + sid + '> 注入「' + state.promptText + '」（第 ' + turn + ' 轮截断后自动续推）');
    } catch (error) {
      const record = state.sessions[sid];
      if (record !== undefined) {
        record.lastError = errorText(error).slice(0, 300);
        record.lastErrorAt = new Date().toISOString();
        record.touched = Date.now();
        persist();
      }
      log('warn', 'dsh-auto-continue: 向 <' + sid + '> 自动续推失败：' + errorText(error));
    }
  };

  const scheduleAuto = (sid, turn) => {
    const previous = timers.get(sid);
    if (previous !== undefined) clearTimeout(previous);
    const timer = setTimeout(() => {
      timers.delete(sid);
      void fireAuto(sid, turn);
    }, clampInt(state.injectDelayMs, 0, 5000, DEFAULTS.injectDelayMs));
    timers.set(sid, timer);
  };

  /** 截断收尾：先记账（预算、去重），再排定延迟注入。 */
  const onTruncated = (session, sid, turn, wakingKind) => {
    if (enabledOf(sid) !== true) return; // 未启用会话不记账，state 不膨胀
    const record = recordOf(sid);
    record.touched = Date.now();
    const decision = decideAuto({
      enabled: true,
      isSubagent: session?.header?.origin === 'subagent',
      includeSubagents: state.includeSubagents,
      wakingKind,
      autoCount: record.autoCount,
      maxContinues: state.maxContinues,
      turn,
      lastInjectedTurn: record.lastInjectedTurn,
      hasPending: false, // 事件期读不到 live inbox；fire 时复核
    });
    if (decision.action !== 'inject') {
      if (record.lastSkip !== decision.reason) {
        record.lastSkip = decision.reason;
        persist();
        log('info', 'dsh-auto-continue: <' + sid + '> 第 ' + turn + ' 轮截断但跳过自动续推（' + decision.reason + '）');
      }
      return;
    }
    // 预算在排定时消耗（不重试）：注入失败也计一次，杜绝失败风暴。
    record.autoCount += 1;
    record.lastInjectedTurn = turn;
    record.lastInjectedAt = new Date().toISOString();
    record.lastSkip = undefined;
    persist();
    scheduleAuto(sid, turn);
    log('info', 'dsh-auto-continue: <' + sid + '> 第 ' + turn + ' 轮截断，排定自动续推'
      + '（连续第 ' + record.autoCount + '/' + state.maxContinues + ' 次，延迟 ' + state.injectDelayMs + 'ms）');
  };

  /** 任何非截断收尾：这一轮跑顺了/被人接手了，连续计数清零。 */
  const resetRun = (sid) => {
    const record = state.sessions[sid];
    if (record !== undefined && (record.autoCount > 0 || record.lastInjectedTurn !== undefined)) {
      record.autoCount = 0;
      record.lastInjectedTurn = undefined;
      record.touched = Date.now();
      persist();
    }
  };

  // 事件面：顶层 ctx 无 scope 标签，对所有会话放行（dsh-scope/src/index.ts:170-181）。
  const onSessionEvent = (session, event) => {
    try {
      const sid = session?.id;
      if (typeof sid !== 'string' || sid === '') return;
      if (event?.type === 'user/message') {
        const kind = event.data?.source?.kind;
        wakingKinds.set(sid, typeof kind === 'string' ? kind : '');
        return;
      }
      if (event?.type !== 'turn/end') return;
      const wakingKind = wakingKinds.get(sid) ?? '';
      wakingKinds.delete(sid);
      const reason = event.data?.reason?.kind;
      const turn = event.data?.turn;
      if (reason === 'max-tokens') {
        onTruncated(session, sid, typeof turn === 'number' ? turn : -1, wakingKind);
      } else {
        resetRun(sid);
      }
    } catch (error) {
      log('warn', 'dsh-auto-continue: session/event 处理失败：' + errorText(error));
    }
  };

  const onSessionDisposed = (session) => {
    try {
      const sid = typeof session === 'string' ? session : session?.id;
      if (typeof sid !== 'string' || sid === '') return;
      wakingKinds.delete(sid);
      const timer = timers.get(sid);
      if (timer !== undefined) {
        clearTimeout(timer);
        timers.delete(sid);
      }
    } catch { /* 清理失败不影响宿主 */ }
  };

  /** 「立即续推一次」：读取会话日志最后一个 turn/end，若为 max-tokens 且空闲则注入。 */
  const continueNow = async (sid) => {
    const found = await ctx.sessionController.resolveAgent(sid);
    if (found !== null && typeof found === 'object' && found.error !== undefined) {
      return { ok: false, code: 'session/not-found', error: errorText(found.error) };
    }
    const agent = found?.agent;
    if (agent?.status === 'running') {
      return { ok: false, code: 'busy', error: '这一轮正在跑；截断发生时会自动续推' };
    }
    if (agent?.inbox?.hasPending === true) {
      return { ok: false, code: 'pending', error: '队列里已有待处理输入，先让它跑完' };
    }
    const session = agent?.session;
    const seq = typeof session?.seq === 'number' ? session.seq : undefined;
    const events = typeof seq === 'number' && typeof session?.snapshotEvents === 'function'
      ? session.snapshotEvents(Math.max(0, seq - TAIL_WINDOW)) : undefined;
    const last = lastTurnEndOf(events);
    if (last === undefined || last.data?.reason?.kind !== 'max-tokens') {
      return { ok: false, code: 'nothing-to-continue', error: '最后一轮不是被截断收尾，无需续推' };
    }
    const turn = typeof last.data.turn === 'number' ? last.data.turn : -1;
    await injectContinue(sid, turn, true);
    return { ok: true, turn };
  };

  // ── 工作箱四条路由 ────────────────────────────────────────────────────────

  const statusOf = (sid) => {
    const enabled = enabledOf(sid);
    const record = sid !== '' ? state.sessions[sid] : undefined;
    let note;
    if (sid === '') note = '未指定会话';
    else if (enabled !== true) note = '未启用';
    else if ((record?.autoCount ?? 0) >= state.maxContinues) {
      note = '连续续推已达上限（' + (record?.autoCount ?? 0) + '/' + state.maxContinues + '），菜单里可调或清零';
    } else if ((record?.autoCount ?? 0) > 0) {
      note = '已启用 · 本轮连续续推 ' + (record?.autoCount ?? 0) + '/' + state.maxContinues + ' 次';
    } else {
      note = '已启用 · 等待截断发生';
    }
    if (record?.lastError) note += ' · 上次注入失败：' + record.lastError.slice(0, 80);
    return {
      running: enabled === true,
      phase: enabled === true ? 'running' : 'off',
      armed: false,
      available: true,
      note,
      hint: '输出达到 token 上限被截断时，自动把「继续」作为用户消息发出（goal 轮与子代理默认跳过）',
      menu: { route: ROUTE + '/menu', label: '续推设置' },
    };
  };

  const SKIP_LABEL = {
    disabled: '未启用',
    subagent: '子代理会话（默认跳过）',
    'goal-round': 'goal 驱动轮（交给 goal-round-driver）',
    'pending-input': '队列已有待处理输入',
    'already-injected': '该轮已注入过',
    budget: '连续上限已到',
    'disabled-at-fire': '注入前开关已被关',
    'pending-at-fire': '注入前队列已有输入',
  };

  const sessionSummary = (sid) => {
    const record = sid !== '' ? state.sessions[sid] : undefined;
    const parts = [];
    parts.push(effectiveEnabled(record, state.defaultEnabled) ? '已启用' : '未启用');
    if (record !== undefined) {
      parts.push('连续计数 ' + record.autoCount + '/' + state.maxContinues);
      if (record.lastInjectedAt !== undefined) {
        parts.push('上次注入 ' + record.lastInjectedAt.slice(0, 19).replace('T', ' '));
      }
      if (record.lastSkip !== undefined) {
        parts.push('上次跳过：' + (SKIP_LABEL[record.lastSkip] ?? record.lastSkip));
      }
      if (record.lastError !== undefined) parts.push('上次失败：' + record.lastError.slice(0, 80));
    } else {
      parts.push('尚无本会话记录');
    }
    return parts.join(' · ');
  };

  const buildMenuSpec = (sid) => ({
    title: '自动续推',
    refreshMs: 4000,
    items: [
      { kind: 'heading', text: '本会话' },
      {
        kind: 'switch',
        id: 'session',
        label: '本会话启用',
        value: enabledOf(sid),
        hint: '截断发生时自动把「继续」作为用户消息发出；关闭后本会话不再自动续推',
      },
      {
        kind: 'note',
        tone: enabledOf(sid) ? 'ok' : undefined,
        text: sessionSummary(sid),
      },
      {
        kind: 'buttons',
        buttons: [
          { op: 'continue-now', label: '立即续推一次' },
          { op: 'reset-counter', label: '清零连续计数' },
        ],
      },
      { kind: 'heading', text: '全局' },
      {
        kind: 'switch',
        id: 'defaultEnabled',
        label: '新会话默认启用',
        value: state.defaultEnabled,
        hint: '无本会话 override 的会话（含 headless/计划任务）跟随此默认',
      },
      {
        kind: 'switch',
        id: 'includeSubagents',
        label: '子代理会话也续推',
        value: state.includeSubagents,
        hint: '默认关：子代理被截断由父会话决策，避免与子代理管理器抢方向盘',
      },
      {
        kind: 'select',
        id: 'maxContinues',
        label: '连续续推上限',
        value: String(state.maxContinues),
        options: [1, 2, 4, 8, 16, 32].map((n) => ({ value: String(n), label: n + ' 次' })),
        hint: '连续截断的自动续推次数；任何非截断收尾（正常完成/中止/出错）自动清零',
      },
      {
        kind: 'text',
        id: 'promptText',
        label: '续推文本',
        value: state.promptText,
        placeholder: '继续',
        hint: '截断后作为用户消息发出的文本（≤200 字）',
      },
      {
        kind: 'note',
        text: '监听 session/event 的 turn/end·max-tokens，经 sessionController.prompt 注入'
          + '（requestId 幂等）。状态文件：' + statePath(),
      },
    ],
  });

  const applyMenuOp = async (sid, body) => {
    const op = typeof body.op === 'string' ? body.op : '';
    if (op === 'set') {
      const id = typeof body.id === 'string' ? body.id : '';
      if (id === 'session') {
        if (typeof sid !== 'string' || sid === '') throw Object.assign(new Error('缺少 sessionId'), { status: 400 });
        const record = recordOf(sid);
        record.enabled = body.value === true;
        record.touched = Date.now();
        persist();
      } else if (id === 'defaultEnabled') {
        state.defaultEnabled = body.value === true;
        persist();
      } else if (id === 'includeSubagents') {
        state.includeSubagents = body.value === true;
        persist();
      } else if (id === 'maxContinues') {
        state.maxContinues = clampInt(body.value, 1, 32, state.maxContinues);
        persist();
      } else if (id === 'promptText') {
        state.promptText = clampText(body.value, state.promptText, 200);
        persist();
      } else {
        throw Object.assign(new Error('未知条目：' + id), { status: 400 });
      }
      return undefined;
    }
    if (op === 'continue-now') {
      if (typeof sid !== 'string' || sid === '') throw Object.assign(new Error('缺少 sessionId'), { status: 400 });
      return continueNow(sid);
    }
    if (op === 'reset-counter') {
      if (typeof sid !== 'string' || sid === '') throw Object.assign(new Error('缺少 sessionId'), { status: 400 });
      const record = state.sessions[sid];
      if (record !== undefined) {
        record.autoCount = 0;
        record.lastInjectedTurn = undefined;
        record.touched = Date.now();
        persist();
      }
      return { ok: true };
    }
    throw Object.assign(new Error('未知操作：' + op), { status: 400 });
  };

  const sessionIdOf = (req) => {
    try {
      return new URL(req.url, 'http://localhost').searchParams.get('sessionId') ?? '';
    } catch {
      return '';
    }
  };

  const handleStatus = async (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return sendJson(res, 405, { error: 'Method Not Allowed' });
    if (rejectUnsafeRequest(req, res)) return;
    return sendJson(res, 200, statusOf(sessionIdOf(req)));
  };

  const handleAction = async (req, res) => {
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'Method Not Allowed' });
    if (rejectUnsafeRequest(req, res)) return;
    let body;
    try {
      body = await readJsonBody(req);
    } catch (error) {
      return sendJson(res, Number(error?.status) || 400, { error: errorText(error) });
    }
    const sid = typeof body.sessionId === 'string' ? body.sessionId : '';
    if (sid === '') return sendJson(res, 400, { error: 'sessionId 必填' });
    const target = typeof body.enabled === 'boolean' ? body.enabled : !enabledOf(sid);
    const record = recordOf(sid);
    record.enabled = target;
    record.touched = Date.now();
    persist();
    // 拨开即接手：若当前正停在「被截断」的尾巴上，立即补一发（显式手势，允许绕过预算）。
    let catchUp = null;
    if (target === true) {
      try {
        catchUp = await continueNow(sid);
        if (catchUp.ok === true) {
          log('info', 'dsh-auto-continue: <' + sid + '> 开关拨开并立即续推（第 ' + catchUp.turn + ' 轮）');
        }
      } catch (error) {
        catchUp = { ok: false, code: 'error', error: errorText(error) };
      }
    }
    return sendJson(res, 200, { ...statusOf(sid), catchUp });
  };

  const handleMenuGet = async (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return sendJson(res, 405, { error: 'Method Not Allowed' });
    if (rejectUnsafeRequest(req, res)) return;
    return sendJson(res, 200, buildMenuSpec(sessionIdOf(req)));
  };

  const handleMenuPost = async (req, res) => {
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'Method Not Allowed' });
    if (rejectUnsafeRequest(req, res)) return;
    let body;
    try {
      body = await readJsonBody(req);
    } catch (error) {
      return sendJson(res, Number(error?.status) || 400, { error: errorText(error) });
    }
    const sid = typeof body.sessionId === 'string' ? body.sessionId : '';
    try {
      const result = await applyMenuOp(sid, body);
      const spec = buildMenuSpec(sid);
      if (result !== undefined) spec.result = result;
      return sendJson(res, 200, spec);
    } catch (error) {
      return sendJson(res, Number(error?.status) || 400, {
        error: '菜单操作失败：' + errorText(error),
        ...buildMenuSpec(sid),
      });
    }
  };

  const handleMenu = (req, res) => (req.method === 'POST' ? handleMenuPost(req, res) : handleMenuGet(req, res));

  // 路由注册：容忍热重挂时旧行短暂占用同名路径（session-restart 同款）。
  const registerRoute = (path, handler, label) => ctx.effect(() => {
    let disposed = false;
    let unregister = null;
    let timer = null;
    const attempt = (remaining) => {
      if (disposed) return;
      try {
        unregister = ctx.webServer.register({
          kind: 'exact',
          path,
          handler: (req, res) => {
            Promise.resolve(handler(req, res)).catch((error) => {
              sendJson(res, 500, { error: 'auto-continue 路由内部错误：' + errorText(error) });
            });
          },
        });
      } catch (error) {
        if (remaining > 0 && /duplicate .*route/iu.test(errorText(error))) {
          timer = setTimeout(() => attempt(remaining - 1), 120);
          return;
        }
        log('warn', 'dsh-auto-continue: 路由 ' + path + ' 注册失败：' + errorText(error));
      }
    };
    attempt(8);
    return () => {
      disposed = true;
      if (timer !== null) clearTimeout(timer);
      try { unregister?.(); } catch { /* 旧行可能已先行拆除 */ }
    };
  }, label);

  // 事件监听随插件 fiber 自动回收；定时器手动清。
  ctx.on('session/event', onSessionEvent);
  ctx.on('session/disposed', onSessionDisposed);
  ctx.effect(() => () => {
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
  }, 'dsh-auto-continue: timers');

  registerRoute(ROUTE + '/status', handleStatus, 'dsh-auto-continue: status');
  registerRoute(ROUTE + '/action', handleAction, 'dsh-auto-continue: action');
  registerRoute(ROUTE + '/menu', handleMenu, 'dsh-auto-continue: menu');

  log('info', 'dsh-auto-continue: 就绪（默认' + (state.defaultEnabled ? '开' : '关')
    + '，连续上限 ' + state.maxContinues + '，延迟 ' + state.injectDelayMs + 'ms，state=' + statePath() + '）');
}
