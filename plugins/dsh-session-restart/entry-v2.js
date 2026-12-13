/**
 * dsh-session-restart — host 半边：找出「被上次关闭打断、至今没人接手」的会话，并让它们重新跑起来。
 *
 * 为什么需要这个插件
 * ──────────────────
 * DSH 进程在某一轮完成前退出（强杀 / 崩溃 / 关闭超时）时，会话日志的尾巴会停在一个
 * 没闭合的 turn 上。哈希（harness）不会在启动时修日志：真正写回复位事件的是懒修复
 * —— resume / 冷读时才由 `interruptedTurnClosers()` 补上工具结果的合成错误、
 * step/end 与 `turn/end { reason: { kind: 'interrupted' } }`。于是重启之后，
 * 每个被打断的会话都停在「已中止」状态，需要人重新打开它、再打一句「继续」。
 * 会话一多，这一步就得重复很多次——本插件把它变成一次点击。
 *
 * 判定（权威读法，不猜。）
 * ──────────────────────
 * `sessionQuery.readSession(id)` 读的是**修复后**的完整逻辑日志：冷日志在
 * `readColdSessionLog()` 里已经追加了 interruptedTurnClosers。所以「被打断」的
 * 唯一判据是：日志里最后一个 turn 边界是 `turn/end`，且
 * `data.reason.kind === 'interrupted'`（用户主动停止是 `aborted`，正常跑完是
 * `completed`，分叉种子是 `forked`，都不在此列）。这种会话既包括「崩溃后还没人
 * 打开过」的，也包括「已经显示成已中止、但一直没继续」的——两者对人都是同一件事：
 * 这一轮没跑完，要不要接着跑。
 *
 * 动作（用户点一下才发生，没有后台自动重启。）
 * ──────────────────────────────────
 *   · 打开并继续：`sessionController.prompt({ mode: 'queue', content: [{type:'text'}] },
 *     signal)` —— 它内部先 resolveAgent（resume 冷会话，顺带完成日志修复），再把
 *     这条消息投给 agent，等于用户自己打了一句「继续」。
 *   · 只打开不发送：`sessionController.resolveAgent(id)` —— 只恢复 agent，不投消息。
 *
 * 传输
 * ────
 * 浏览器半边用同源相对路径访问两条精确路由（cookie 随请求走，same-origin 校验与
 * dsh-archived-sessions 同一套口径）：
 *   GET  /dsh-session-restart/list
 *   POST /dsh-session-restart/restart
 *
 * 成本
 * ────
 * 只有被点开面板时才扫描，且只扫「非运行中 / 非子代理 / updatedAt 在窗口内」的会话，
 * 上限 maxSessions；每个会话一次 readSession，结果按 (事件数:末 seq:末 time) 缓存，
 * 会话没变就零成本复用。总耗时超过 scanBudgetMs 就带着 truncated 标记提前返回。
 *
 * 副作用边界
 * ──────────
 * 被打断那一轮里已经开始的工具调用，结果**是未知的**（日志里只有合成错误）。
 * 插件把这层信息显示出来（N 个结果未知 / N 个未执行），但不替用户判断要不要重放；
 * 继续的消息体默认只有「继续」，工具后果的判断留给模型和用户（合成结果的措辞本身
 * 就要求它先核对再重试）。
 */
import { randomUUID } from 'node:crypto';

/** 硬依赖：没有 webServer 就没有路由；没有这两个服务既检测不了也重启不了。 */
export const inject = ['webServer', 'sessionController', 'sessionQuery'];

/** 两条精确路由（浏览器半边也是这两个常量）。 */
export const LIST_PATH = '/dsh-session-restart/list';
export const RESTART_PATH = '/dsh-session-restart/restart';

/** 请求体上限：一次最多 20 个会话 id，64 KiB 足够。 */
const MAX_BODY_BYTES = 64 * 1024;
const MAX_RESTART_PER_CALL = 20;

/** 可调默认值；profile 的 patch 层可以用 config 覆盖同名键。 */
export const DEFAULTS = {
  /** 只看 updatedAt 在最近这么多小时内的会话；更老的留给人自己翻。 */
  windowHours: 168,
  /** 一次扫描最多读多少个会话日志（控制首屏成本）。 */
  maxSessions: 80,
  /** 单次扫描的墙钟预算（毫秒）；超了提前返回并置 truncated。 */
  scanBudgetMs: 8000,
  /** 判据窗口：从最后一个 turn/end 往前看多少个事件来统计合成错误/取回复预览。 */
  readWindow: 32,
  /** 「打开并继续」投出去的文本。 */
  promptText: '继续',
  /** 面板默认动作：'continue'（恢复并继续）或 'resume'（只恢复）。 */
  mode: 'continue',
  /** 是否把 subagent 会话也算进来（默认不算：它们由父会话拥有，单独重启没有意义）。 */
  includeSubagents: false,
  /** patch 层热重挂时，路由被旧行短暂占用需要的重试节奏。 */
  registerRetryMs: 120,
  registerRetries: 8,
  /** 扫描结果缓存条数上限。 */
  cacheSize: 200,
  /**
   * 扫描结果复用窗口（毫秒）。缓存键是列表行自带的 updatedAt（免费，而且只要会话
   * 有了新动作就一定变），所以命中时连日志都不读；TTL 只给「状态变了但 updatedAt
   * 没变」这种极少数情况兜底。
   */
  // 判定结果按 (sessionId, updatedAt) 记账：日志没变，结论就不会变，所以 TTL 可以放长。
  // 放长的真正好处是"第二次扫描几乎全是缓存命中原"，时间预算就够把候选全部过一遍。
  cacheTtlMs: 600000,
};

const compat = () => (typeof performance !== 'undefined' ? performance : Date);

/** 配置归一：只收已知键，数值做区间夹取，其余回退默认值。 */
export function normalizeConfig(config = {}) {
  const source = config !== null && typeof config === 'object' ? config : {};
  const int = (value, min, max, fallback) => {
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) return fallback;
    const rounded = Math.trunc(parsed);
    if (rounded < min) return min;
    if (rounded > max) return max;
    return rounded;
  };
  const text = (value, fallback, limit) => {
    if (typeof value !== 'string') return fallback;
    const trimmed = value.trim();
    if (trimmed === '') return fallback;
    return trimmed.length > limit ? trimmed.slice(0, limit) : trimmed;
  };
  return {
    windowHours: int(source.windowHours, 1, 24 * 365, DEFAULTS.windowHours),
    maxSessions: int(source.maxSessions, 1, 500, DEFAULTS.maxSessions),
    scanBudgetMs: int(source.scanBudgetMs, 500, 120000, DEFAULTS.scanBudgetMs),
    readWindow: int(source.readWindow, 2, 50, DEFAULTS.readWindow),
    promptText: text(source.promptText, DEFAULTS.promptText, 2000),
    mode: source.mode === 'resume' ? 'resume' : 'continue',
    includeSubagents: source.includeSubagents === true,
    registerRetryMs: int(source.registerRetryMs, 10, 5000, DEFAULTS.registerRetryMs),
    registerRetries: int(source.registerRetries, 0, 60, DEFAULTS.registerRetries),
    cacheSize: int(source.cacheSize, 1, 5000, DEFAULTS.cacheSize),
    cacheTtlMs: int(source.cacheTtlMs, 0, 3600000, DEFAULTS.cacheTtlMs),
  };
}

export const errorText = (error) => String(error && error.message ? error.message : error);

/** 统一的 JSON 回包。 */
export function json(res, status, value) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(JSON.stringify(value));
}

/**
 * Same-origin 判定，对齐 dsh-client-connection 的 isTrustedApiRequest：
 * `sec-fetch-site: cross-site` 一律拒绝；带 Origin 时必须与 Host 同源。
 * 无 Origin 的本机 curl / 同源 fetch 放行；解析不出的 Origin（含 'null'）按跨站处理。
 */
export function sameOrigin(req) {
  if (req.headers['sec-fetch-site'] === 'cross-site') return false;
  const origin = req.headers.origin;
  if (typeof origin !== 'string' || origin === '') return true;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

/** 读请求体：按字节计数，超限以 BODY_TOO_LARGE 拒绝（不 destroy，好让调用方写 413）。 */
export function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const fail = (error) => {
      if (settled) return;
      settled = true;
      if (typeof req.pause === 'function') req.pause();
      reject(error);
    };
    req.on('data', (chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      size += buf.length;
      if (size > MAX_BODY_BYTES) {
        const error = new Error('body too large');
        error.code = 'BODY_TOO_LARGE';
        fail(error);
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', (error) => fail(error));
    req.on('aborted', () => fail(new Error('request aborted')));
  });
}

// ─────────────────────────── 纯函数（selftest 直接调用） ───────────────────────────

/** 拼一条消息里的文本块。 */
export function textOfContent(content) {
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue;
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n').trim();
}

/** 截断到 limit 个字符，超出补省略号。 */
export function clip(value, limit) {
  const text = String(value === null || value === undefined ? '' : value).replace(/\s+/gu, ' ').trim();
  if (text.length <= limit) return text;
  return `${text.slice(0, Math.max(0, limit - 1)).trimEnd()}…`;
}

/**
 * 从一个**修复后**的完整逻辑日志里判定「最后一轮是否被关闭打断」，并把面板要显示
 * 的事实算出来。返回 null 表示这个会话不需要重启（正常跑完 / 用户主动停止 / 没有轮次）。
 *
 * @param snapshot - sessionQuery.readSession() 的返回值。
 * @param options - 归一后的配置（用 readWindow）。
 * @returns {object|null} 面板条目。
 */
export function analyzeSnapshot(snapshot, options = DEFAULTS) {
  const events = Array.isArray(snapshot && snapshot.events) ? snapshot.events : [];
  if (events.length === 0) return null;

  let sawTurn = false;
  let openTurn = null;
  let openTurnIndex = -1;
  let lastEnd = null;
  let lastEndIndex = -1;
  let title;
  let lastPromptAt;
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index];
    if (event === null || typeof event !== 'object') continue;
    switch (event.type) {
      case 'turn/start':
        sawTurn = true;
        openTurn = event;
        openTurnIndex = index;
        lastEnd = null;
        lastEndIndex = -1;
        break;
      case 'turn/end':
        openTurn = null;
        openTurnIndex = -1;
        lastEnd = event;
        lastEndIndex = index;
        break;
      case 'session/title':
        if (typeof event.data?.title === 'string') title = event.data.title;
        break;
      case 'user/message':
        if (event.data?.source?.kind === 'user') lastPromptAt = event.time;
        break;
      default:
        break;
    }
  }
  // 一次 turn 都没有的会话（刚建的空会话 / 只有标题）不算被打断。
  if (!sawTurn) return null;

  let interruptedAt;
  let turn;
  if (openTurn !== null) {
    // 尾巴上的 turn 没闭合（活会话，或冷日志没走修复通道）：同样算被打断。
    interruptedAt = events.at(-1)?.time;
    turn = openTurn.data?.turn;
  } else if (lastEnd !== null) {
    const kind = lastEnd.data?.reason?.kind;
    if (kind !== 'interrupted') return null;
    interruptedAt = lastEnd.time;
    turn = lastEnd.data?.turn;
  } else {
    return null;
  }

  // 只看被打断那一轮的尾巴：合成错误结果、最后的回复预览都在这里。
  const windowSize = Number.isInteger(options?.readWindow) ? options.readWindow : DEFAULTS.readWindow;
  const endIndex = lastEndIndex >= 0 ? lastEndIndex : events.length - 1;
  const startIndex = Math.max(0, endIndex - windowSize + 1);
  const tail = events.slice(startIndex, endIndex + 1);

  let unknownToolResults = 0;
  let notStartedToolResults = 0;
  let preview = '';
  const calledIds = new Set();
  const resultIds = new Set();
  for (let index = tail.length - 1; index >= 0; index -= 1) {
    const event = tail[index];
    if (event.type === 'tool/call') {
      // 真实记录里 tool/call 的 id 在 data.callId（dsh-session reducer 也这么读）。
      const callId = event.data?.callId;
      if (typeof callId === 'string') calledIds.add(callId);
      continue;
    }
    if (event.type === 'tool/result') {
      // 结果一侧的 id 在 data.message.toolCallId（合成事件同时给 source.callId）。
      const callId = event.data?.message?.toolCallId ?? event.data?.message?.source?.callId;
      if (typeof callId === 'string') resultIds.add(callId);
      const code = event.data?.error?.code;
      if (code === 'TOOL_OUTCOME_UNKNOWN') unknownToolResults += 1;
      else if (code === 'TOOL_NOT_STARTED') notStartedToolResults += 1;
      continue;
    }
    if (preview === '' && event.type === 'assistant/message') {
      const text = textOfContent(event.data?.message?.content);
      if (text !== '') preview = clip(text, 180);
    }
  }
  // 没补合成收尾事件的日志（原始尾巴）里，这些调用就是"结果未知"。
  let pendingToolCalls = 0;
  for (const callId of calledIds) if (!resultIds.has(callId)) pendingToolCalls += 1;
  // 窗口里没捞到回复就从日志整体找最后一条助手文本（窗口只用于统计合成错误）。
  if (preview === '') {
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index];
      if (event.type !== 'assistant/message') continue;
      const text = textOfContent(event.data?.message?.content);
      if (text !== '') {
        preview = clip(text, 180);
        break;
      }
    }
  }

  const header = snapshot?.session ?? {};
  const item = {
    sessionId: String(header.id ?? ''),
    title: clip(title ?? '', 120),
    cwd: typeof header.cwd === 'string' ? header.cwd : '',
    createdAt: typeof header.createdAt === 'number' ? header.createdAt : undefined,
    updatedAt: typeof lastPromptAt === 'number' ? lastPromptAt : typeof header.updatedAt === 'number' ? header.updatedAt : undefined,
    interruptedAt: typeof interruptedAt === 'number' ? interruptedAt : undefined,
    turn: typeof turn === 'number' ? turn : undefined,
    unknownToolResults,
    notStartedToolResults,
    pendingToolCalls,
    preview,
    eventCount: events.length,
  };
  void openTurnIndex;
  return item;
}

/** 请求里的 sessionIds 归一：字符串、去空、去重、限长。 */
export function normalizeSessionIds(raw) {
  if (!Array.isArray(raw)) return { ids: [], error: 'sessionIds 必须是数组' };
  const ids = [];
  const seen = new Set();
  for (const value of raw) {
    if (typeof value !== 'string') continue;
    const id = value.trim();
    if (id === '' || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
    if (ids.length >= MAX_RESTART_PER_CALL) break;
  }
  if (ids.length === 0) return { ids, error: '没有可重启的会话 id' };
  return { ids, error: null };
}

/** clientTimeZone 只做形状校验（真正的校验在 sessionController.prompt 里）。 */
export function sanitizeTimeZone(value) {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (trimmed === '' || trimmed.length > 64) return undefined;
  return /^[A-Za-z0-9_+\-/]+$/u.test(trimmed) ? trimmed : undefined;
}

/** 会话该不该进候选：非运行中、非子代理、不是空壳、updatedAt 在窗口内。 */
export function isCandidate(row, options, now = Date.now()) {
  if (row === null || typeof row !== 'object') return false;
  if (typeof row.sessionId !== 'string' || row.sessionId === '') return false;
  if (row.running === true) return false;
  if (!options.includeSubagents) {
    if (row.origin === 'subagent') return false;
    if (row.parentSessionId !== undefined && row.parentSessionId !== null) return false;
  }
  const updatedAt = Number(row.updatedAt);
  if (!Number.isFinite(updatedAt)) return false;
  return now - updatedAt <= options.windowHours * 3600_000;
}

/**
 * 读权威的「已归档会话集合」。返回 id 的 Set；**永不抛错**。
 *
 * 为什么必须自己读：`ApiSessionList.list()` 的行里没有 archived 字段——归档是
 * 显示层过滤（客户端 `visibleSessionIds` / workspace 的 `reusable` 各自把
 * `archivedSessionIds` 套在结果上），核心列表服务按设计返回全部可见会话。所以
 * 只靠列表行无法判断归档，必须读 `workspaceRegistry`。
 *
 * 为什么不用 `inject`：`workspaceRegistry` 不是每个部署都有（裸 webServer 装配、
 * 单测替身都没有）。把它写成硬依赖会让插件在这些环境里直接装不上，而归档过滤只是
 * 「锦上添花」的排除项——读不到就退化成「不过滤」，并用一条日志如实说明。
 *
 * getter 会抛：`archivedSessionIds` 是 getter（workspace-index.js:506），底层
 * `requireState()` 在 registry 没启动时抛 `workspace registry is not started yet`。
 * 所以取值本身也包在 try 里。
 *
 * @param ctx - Cordis 上下文。
 * @param report - 可选回调 (level, message) => void；只在出问题时调用。
 * @returns 归档 id 的 Set（不可用/读不到时为空集）。
 */
export function readArchivedIds(ctx, report) {
  const ids = new Set();
  const note = typeof report === 'function' ? report : () => {};
  const unavailable = (reason) => ({ ids, available: false, reason });
  let registry;
  try {
    registry = typeof ctx?.get === 'function' ? ctx.get('workspaceRegistry') : undefined;
  } catch (error) {
    note('warn', `dsh-session-restart: 取 workspaceRegistry 失败，本轮不做归档过滤：${errorText(error)}`);
    return unavailable('get-failed');
  }
  if (registry === undefined || registry === null) {
    // 没有这个服务是合法装配（不是错误），但要说清楚"这轮没过滤"。
    note('info', 'dsh-session-restart: 没有 workspaceRegistry 服务，本轮不做归档过滤。');
    return unavailable('no-registry');
  }
  let raw;
  try {
    // getter 等价于 `requireState().archivedSessionIds`：未启动时它抛
    // `workspace registry is not started yet`，而那一刻 `registry.state` 本身也是
    // undefined——所以"退回读 registry.state"是死路，这里不做那个假兜底。
    raw = registry.archivedSessionIds;
  } catch (error) {
    note('warn', `dsh-session-restart: 读归档集失败，本轮不做归档过滤：${errorText(error)}`);
    return unavailable('read-failed');
  }
  if (!Array.isArray(raw)) {
    note('warn', 'dsh-session-restart: workspaceRegistry 没有暴露 archivedSessionIds，本轮不做归档过滤。');
    return unavailable('not-array');
  }
  for (const value of raw) {
    const id = typeof value === 'string' ? value : String(value ?? '');
    if (id !== '') ids.add(id);
  }
  return { ids, available: true, reason: null };
}

/**
 * 会话是否「自身或它的 subagent 祖先」被归档。
 *
 * 对齐 controller 的 `ArchivedSessionGate.underArchivedSession`：只沿
 * `origin === 'subagent'` 的持久化血缘往上走（fork 是被归档会话的独立对话，
 * 不算在内），所以这里用列表行的 `origin` / `parentSessionId` 复刻同一条链。
 * 父会话不在列表里时，直接按 id 查归档集（gate 在 sessions store 里取不到父会话时
 * 也是这么做的）。
 *
 * 与 gate 的**唯一**已知差异：gate 用 `ctx.sessions.get(parentSession)` 取父会话，
 * 冷会话（没被激活过）不在 store 里，于是它在冷父会话处就地退回、只看这个父 id
 * 是否归档；而列表行里冷父会话是拿得到的，所以这里会继续往上走。换言之本函数
 * 在"父会话是冷的、但更上面的祖先被归档"这一角上比 gate 更严格。
 * 取舍：宁可多挡一行（那一行本来也确实属于已归档血缘），也不放行一行——放行的
 * 后果是消息投进去、回合被 gate 拒成 blocked，用户看到"点了没反应"，也就是本次
 * 要修的那个现象。实际影响很小：一个**活着**的子代理会话，其父会话必定被激活过，
 * 不会是冷的。
 *
 * @param row - 当前行。
 * @param byId - 本轮列表行按 id 的映射。
 * @param archivedIds - readArchivedIds 的结果。
 * @returns 是否落在已归档血缘内。
 */
export function underArchivedLineage(row, byId, archivedIds) {
  const visited = new Set();
  let current = row;
  // 深度上限只是防御（血缘出现环时不要把面板卡住）。
  for (let depth = 0; depth < 64; depth += 1) {
    if (current === null || typeof current !== 'object') return false;
    const id = String(current.sessionId ?? '');
    if (id === '') return false;
    if (archivedIds.has(id)) return true;
    if (visited.has(id)) return false;
    visited.add(id);
    if (current.origin !== 'subagent') return false;
    const parentId = current.parentSessionId;
    if (parentId === undefined || parentId === null) return false;
    const parentKey = String(parentId);
    if (archivedIds.has(parentKey)) return true;
    current = byId.get(parentKey);
    if (current === undefined) return false;
  }
  return false;
}

/** 面板里排序用：最近被打断的排前面。 */
export function compareItems(left, right) {
  const a = Number.isFinite(left.interruptedAt) ? left.interruptedAt : left.updatedAt ?? 0;
  const b = Number.isFinite(right.interruptedAt) ? right.interruptedAt : right.updatedAt ?? 0;
  return b - a;
}

// ─────────────────────────────────── 插件主体 ───────────────────────────────────

/**
 * @param ctx - Cordis 上下文（webServer / sessionController / sessionQuery 已注入）。
 * @param config - patch 层传来的配置，缺省用 DEFAULTS。
 */
export function apply(ctx, config = {}) {
  const options = normalizeConfig(config);
  /** sessionId → { updatedAt, at, value }：扫描结果复用（键是列表行自带的 updatedAt）。 */
  const cache = new Map();

  const log = (level, message) => {
    const logger = ctx.logger;
    if (logger && typeof logger[level] === 'function') logger[level](message);
  };

  // 归档集读不到是**持续状态**（服务缺席 / registry 没启动），每次刷新都会得到同一个
  // 结论；这类说明只该说一次，否则面板刷十次就刷十条一样的日志。按消息去重。
  const noted = new Set();
  const noteOnce = (level, message) => {
    const key = `${level}:${message}`;
    if (noted.has(key)) return;
    noted.add(key);
    log(level, message);
  };

  const remember = (sessionId, updatedAt, value) => {
    cache.set(sessionId, { updatedAt, at: Date.now(), value });
    while (cache.size > options.cacheSize) {
      const oldest = cache.keys().next();
      if (oldest.done === true) break;
      cache.delete(oldest.value);
    }
  };

  /**
   * 读一个会话并判定；不满足条件的返回 null。
   *
   * 缓存读在**读日志之前**：读日志（解压 + 重放 + 判定）是这条路径上唯一的贵操作，
   * 而列表行的 updatedAt 是免费的。命中条件：同一个 updatedAt 且未过 TTL。
   */
  const inspectSession = async (row, signal) => {
    const sessionId = row.sessionId;
    const updatedAt = Number(row.updatedAt);
    const stamp = Number.isFinite(updatedAt) ? updatedAt : 0;
    const hit = cache.get(sessionId);
    if (hit !== undefined && hit.updatedAt === stamp && Date.now() - hit.at <= options.cacheTtlMs) {
      return hit.value;
    }
    const snapshot = await ctx.sessionQuery.readSession(sessionId);
    signal?.throwIfAborted();
    const item = analyzeSnapshot(snapshot, options);
    const value = item === null ? null : {
      ...item,
      sessionId: item.sessionId === '' ? sessionId : item.sessionId,
      running: row.running === true,
      agentAvailable: row.agentAvailable === true,
    };
    remember(sessionId, stamp, value);
    return value;
  };

  /** 列出候选（只读，不 resume、不发消息）。 */
  const collectCandidates = async (signal) => {
    const startedAt = compat().now();
    const listed = await ctx.sessionController.list({}, signal);
    signal?.throwIfAborted();
    const rows = Array.isArray(listed?.items) ? listed.items : [];
    const now = Date.now();
    // 归档过滤必须在**排序与截断之前**：预算和条数是稀缺的，先把已知不会重启的
    // 会话剔掉，剩下的预算才轮到真正可能被打断的那批（否则归档会话会挤掉候选）。
    const archivedIds = readArchivedIds(ctx, noteOnce);
    const byId = new Map();
    for (const row of rows) {
      if (row !== null && typeof row === 'object' && typeof row.sessionId === 'string') byId.set(row.sessionId, row);
    }
    let archived = 0;
    const eligible = [];
    for (const row of rows) {
      if (!isCandidate(row, options, now)) continue;
      if (underArchivedLineage(row, byId, archivedIds.ids)) {
        archived += 1;
        continue;
      }
      eligible.push(row);
    }
    // 先按最近活跃排序再截断：预算/条数不够时，保留下来的必须是"最可能刚被关机打断"的那批，
    // 而不是列表返回的原始顺序。
    const ordered = eligible.sort((left, right) => Number(right.updatedAt) - Number(left.updatedAt));
    const picked = ordered.slice(0, options.maxSessions);
    const items = [];
    const failures = [];
    let budgetHit = false;
    let interrupted = 0;
    let scanned = 0;
    for (const row of picked) {
      if (compat().now() - startedAt > options.scanBudgetMs) {
        budgetHit = true;
        break;
      }
      scanned += 1;
      try {
        const value = await inspectSession(row, signal);
        if (value !== null) {
          interrupted += 1;
          items.push(value);
        }
      } catch (error) {
        if (signal?.aborted === true) throw error;
        failures.push({ sessionId: row.sessionId, error: errorText(error) });
      }
    }
    items.sort(compareItems);
    return {
      generatedAt: Date.now(),
      windowHours: options.windowHours,
      // 时间预算不够，或窗口内候选比 maxSessions 多：两种都算"没看全"，让面板如实提示。
      truncated: budgetHit || ordered.length > picked.length,
      // candidates = 窗口内候选数（已剔除归档）；considered = 这次真的读了几份日志（可能被预算提前砍断）。
      candidates: ordered.length,
      considered: scanned,
      listed: rows.length,
      // archived = 因为已归档（或落在已归档 subagent 血缘里）而在筛选阶段就被跳过的条数。
      // 面板据此说明"列表里没有它们"是有意的，而不是漏了。
      archived,
      // 归档集到底读到了没有：没读到（no-registry / read-failed / not-array）时
      // archived 恒为 0，面板不该声称"已跳过 N 个归档"。
      archivedFilterAvailable: archivedIds.available,
      interrupted,
      elapsedMs: Math.round(compat().now() - startedAt),
      config: { mode: options.mode, promptText: options.promptText, includeSubagents: options.includeSubagents },
      items,
      failures: failures.slice(0, 8),
    };
  };

  /** 重启所选：恢复会话（并按 mode 投一条继续消息）。 */
  const restartSelected = async (request, signal) => {
    const { ids, error: idError } = normalizeSessionIds(request?.sessionIds);
    if (idError !== null) {
      const failure = new Error(idError);
      failure.code = 'gateway/bad-request';
      throw failure;
    }
    // mode 只在请求里显式出现时才校验：写错了宁可 400，也不要悄悄按"发消息"执行。
    if (request?.mode !== undefined && request.mode !== 'resume' && request.mode !== 'continue') {
      const failure = new Error('mode 只能是 continue 或 resume');
      failure.code = 'gateway/bad-request';
      throw failure;
    }
    const mode = request?.mode === 'resume' ? 'resume' : request?.mode === 'continue' ? 'continue' : options.mode;
    const promptText = typeof request?.promptText === 'string' && request.promptText.trim() !== ''
      ? request.promptText.trim().slice(0, 2000)
      : options.promptText;
    const clientTimeZone = sanitizeTimeZone(request?.clientTimeZone);
    const startedAt = Date.now();
    const listed = await ctx.sessionController.list({}, signal);
    const rows = Array.isArray(listed?.items) ? listed.items : [];
    const byId = new Map();
    for (const row of rows) if (row !== null && typeof row === 'object' && typeof row.sessionId === 'string') byId.set(row.sessionId, row);
    // 与 /list 同一口径：面板不会把归档行送来，但请求体是外部输入（可以是手写的
    // fetch）。在这里挡住，比让 controller 的 ArchivedSessionGate 事后拒绝更好——
    // gate 的拒绝会让这一轮以 blocked 收尾，用户只看到"消息发了但没反应"。
    const archivedIds = readArchivedIds(ctx, noteOnce);
    const results = [];
    for (const sessionId of ids) {
      const row = byId.get(sessionId);
      if (row === undefined) {
        results.push({ sessionId, ok: false, code: 'session/not-found', error: '会话不存在或不可见' });
        continue;
      }
      if (archivedIds.available && underArchivedLineage(row, byId, archivedIds.ids)) {
        results.push({
          sessionId,
          ok: false,
          code: 'session/archived',
          error: '会话已归档：先取消归档再重启，否则这一步会被归档门禁拒绝',
        });
        continue;
      }
      if (row.running === true) {
        results.push({ sessionId, ok: false, code: 'session/agent-busy', error: '这一轮已经在跑了' });
        continue;
      }
      try {
        if (mode === 'resume') {
          // resolveAgent 不抛错：返回 { agent } 或 { error }（dsh-api-session-controller
          // facade:3037 → commands.resolveAgent）。这里把 error 显式抛出来，走下面的
          // 统一失败分支，避免"没恢复成功却报 ok"。
          const found = await ctx.sessionController.resolveAgent(sessionId);
          if (found !== null && typeof found === 'object' && found.error !== undefined) throw found.error;
          results.push({ sessionId, ok: true, action: 'resume' });
        } else {
          await ctx.sessionController.prompt({
            requestId: `session-restart-${randomUUID()}`,
            sessionId,
            mode: 'queue',
            content: [{ type: 'text', text: promptText }],
            ...(clientTimeZone === undefined ? {} : { clientTimeZone }),
          }, signal ?? new AbortController().signal);
          results.push({ sessionId, ok: true, action: 'continue' });
        }
        cache.delete(sessionId);
      } catch (caught) {
        const code = typeof caught?.code === 'string' ? caught.code : typeof caught?.name === 'string' ? caught.name : undefined;
        results.push({ sessionId, ok: false, ...(code === undefined ? {} : { code }), error: errorText(caught) });
      }
    }
    return { mode, promptText: mode === 'continue' ? promptText : undefined, startedAt, finishedAt: Date.now(), results };
  };

  /**
   * 注册一条精确路由，容忍 patch 层热重挂时旧行短暂占用同名路径
   * （loader 先建新行再拆旧行，duplicate 会抛错）。
   */
  const registerRoute = (label, path, handler) => ctx.effect(() => {
    let disposed = false;
    let unregister = null;
    let timer = null;
    const attempt = (remaining) => {
      if (disposed) return;
      try {
        unregister = ctx.webServer.register({ kind: 'exact', path, handler });
      } catch (error) {
        if (remaining > 0 && /duplicate .*route/iu.test(errorText(error))) {
          timer = setTimeout(() => attempt(remaining - 1), options.registerRetryMs);
          return;
        }
        log('warn', `dsh-session-restart: 路由 ${path} 注册失败：${errorText(error)}`);
      }
    };
    attempt(options.registerRetries);
    return () => {
      disposed = true;
      if (timer !== null) clearTimeout(timer);
      if (unregister !== null) unregister();
    };
  }, label);

  registerRoute('dsh-session-restart: list route', LIST_PATH, (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      json(res, 405, { error: 'Method Not Allowed' });
      return;
    }
    const controller = new AbortController();
    if (typeof res.on === 'function') res.on('close', () => controller.abort());
    collectCandidates(controller.signal)
      .then((value) => json(res, 200, value))
      .catch((error) => {
        if (controller.signal.aborted === true) return;
        log('warn', `dsh-session-restart: 扫描失败：${errorText(error)}`);
        json(res, 500, { error: errorText(error) });
      });
  });

  registerRoute('dsh-session-restart: restart route', RESTART_PATH, (req, res) => {
    if (req.method !== 'POST') {
      json(res, 405, { error: 'Method Not Allowed' });
      return;
    }
    if (!sameOrigin(req)) {
      json(res, 403, { error: 'cross-origin request rejected' });
      return;
    }
    const controller = new AbortController();
    if (typeof res.on === 'function') res.on('close', () => controller.abort());
    readBody(req)
      .then((text) => {
        let parsed;
        try {
          parsed = text.trim() === '' ? {} : JSON.parse(text);
        } catch {
          json(res, 400, { error: '请求体不是合法 JSON' });
          return undefined;
        }
        return restartSelected(parsed, controller.signal).then((value) => json(res, 200, value));
      })
      .catch((error) => {
        if (controller.signal.aborted === true) return;
        const status = error?.code === 'BODY_TOO_LARGE' ? 413 : error?.code === 'gateway/bad-request' ? 400 : 500;
        log('warn', `dsh-session-restart: 重启失败：${errorText(error)}`);
        json(res, status, { error: errorText(error) });
      });
  });

  log('info', 'dsh-session-restart: 已就绪（面板默认动作 ' + options.mode + '，窗口 ' + options.windowHours + 'h）');
}
