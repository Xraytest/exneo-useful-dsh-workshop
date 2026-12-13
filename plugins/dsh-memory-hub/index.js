/**
 * dsh-memory-hub —— host 半边（Cordis 静态插件）。
 *
 * 功能一句话：**工作区记忆中枢**——资源台账 + 需求台账，落盘后在每个请求的
 * system prompt 装配期重放，治两类病：
 *   ① 未发现资源：资源在配置完成的那一刻登记进台账，冷启动速览让智能体
 *      至少知道"有什么、叫什么"；动手前 memory_search 可查详情。
 *   ② 需求遗忘：用户的历史指示从对话流外置到磁盘，每轮重放，压缩只删
 *      对话、删不了台账。
 *
 * 三条实现路径（与 dsh-workspace-context 同一套写法，那个插件是本插件的
 * 结构范本）：
 *   ① 注入：`system-prompt/assemble` 瀑布（`{prepend:true}`）。装配期按
 *      `context.agent.session.header.cwd` 取台账（精确命中，否则最近祖先），
 *      把 `memory:hub` section 插进装配结果——每个请求都在场、改文件下一
 *      次请求即生效、不会被压实摘要盖掉、不往会话日志写任何可见消息。
 *   ② 模型工具：memory_register / memory_list / memory_search /
 *      memory_adjudicate，注册在 host tools 注册表上，与会话的 agent 预设无关。
 *   ③ 浏览器半边：右侧边栏「记忆中枢」标签页（见 ./client.js），全部走本
 *      文件注册的同源路由 /dsh-memory-hub/*。
 *
 * 裁定原则（设计定稿）：机器只做发现与执行，删留取舍全部由用户裁定——
 *   新捕获的工作区级条目一律 pending（不进重放，面板确认后才 active）；
 *   疑似矛盾进"待裁定"（重放里显式标注，智能体可当面问用户）；
 *   账本 append-only，retire/supersede 只改状态不删条目，裁定全留痕。
 *
 * 维护：本 profile 未开模块热载，loader 按 specifier 缓存模块——改实现后要让
 *   运行实例生效，需改 cordis.patch.yml 里该行的 name（指向新文件）或重启
 *   dsh；只改 config 不改 name 走同 id 的 dispose→start 路径，是安全的。
 * 自测：node plugins/dsh-memory-hub/selftest.mjs（纯 node，无副作用）。
 *
 * @module dsh-memory-hub
 */

import {
  SCHEMA,
  canonicalPath,
  createStore,
  defaultStoreDir,
} from './store.js';

/** 插件版本（诊断回显用；改行为就 +1）。 */
const VERSION = 1;
/** 浏览器 API 前缀。 */
const ROUTE_PREFIX = '/dsh-memory-hub';
/** section 名（装配结果里可见，便于排查；也用于去重）。 */
const DEFAULT_SECTION_NAME = 'memory:hub';
/** 注入位置锚点：紧跟部署人设前缀。 */
const PERSONA_SECTION = 'deployment:persona-prefix';
/** 诊断里保留的最近 cwd 数。 */
const SEEN_CWD_LIMIT = 40;

/** ── 模型工具描述（英文，按生态惯例）──────────────────────────────────── */

const REGISTER_DESCRIPTION = [
  'Register one durable entry into this workspace\'s memory ledger (a plugin-maintained record replayed into EVERY request, immune to context compaction).',
  'kind="requirement": use when the user states a cross-turn or standing instruction ("以后/必须/不要/一律/记住" style). Quote their wording in text; write a short summary; set scope="session" for this-conversation-only rules and scope="workspace" for standing rules; estimate confidence honestly.',
  'kind="resource": use right after you finish configuring/deploying/building something reusable (a proxy, a service, a script, a verified access path). text = what it is + one line on WHEN to use it; trigger = the task situations it applies to; include the doc file path if one exists.',
  'Workspace-scope entries captured by you start as "pending" and replay only after the user confirms them in the Memory Hub panel; session-scope entries replay immediately.',
  'The result reports detected conflicts with existing entries: when conflicts appear, ask the user how to resolve them (or let them adjudicate in the panel) instead of silently superseding.',
].join(' ');

const LIST_DESCRIPTION = [
  'List this workspace\'s memory ledger entries (captured user requirements and registered resources).',
  'Filters: kind ("requirement" or "resource"), status ("active", "pending", "superseded", "merged", "retired"), or both.',
  'Defaults to this session\'s workspace; pass an absolute "path" for another workspace.',
].join(' ');

const SEARCH_DESCRIPTION = [
  'Keyword-search this workspace\'s memory ledger (requirements and resources) and return matched entries with scores.',
  'Use before starting a task that touches deployment, proxies, devices, naming rules, or any recurring concern: the ledger may already hold a configured resource or a standing user rule you must not violate or re-do.',
  'Empty query returns the most relevant active entries. Defaults to this session\'s workspace.',
].join(' ');

const ADJUDICATE_DESCRIPTION = [
  'Record the user\'s adjudication of conflicting or stale ledger entries. You only EXECUTE what the user decided; never decide yourself.',
  'Actions: "confirm" (id) activates a pending entry the user approved; "retire" (ids) moves entries out of replay (kept on file); "supersede" (winner + losers) marks the user chose the winner over the losers; "coexist" (ids) marks the user said both are true in different situations; "merge" (ids + text + summary) replaces several entries with one the user dictated.',
  'Use right after the user answers a conflict question in conversation; pass their wording in "note" when given.',
].join(' ');

const TOOL_PARAMETERS = {
  register: {
    type: 'object',
    additionalProperties: false,
    properties: {
      kind: {
        type: 'string',
        enum: ['requirement', 'resource'],
        description: 'requirement = 用户跨轮/长期指示；resource = 已配置可复用的能力/资产。',
      },
      text: {
        type: 'string',
        description: '原文/内容。requirement 尽量引用用户原话；resource 写"是什么 + 什么时候用我 + 文档路径"。',
      },
      summary: {
        type: 'string',
        description: '一句话归纳（重放视图用它省 token；缺省截取 text 首行）。',
      },
      scope: {
        type: 'string',
        enum: ['workspace', 'session'],
        description: 'workspace = 长期（面板确认后每轮重放）；session = 仅本会话。',
      },
      trigger: {
        type: 'string',
        description: '（resource 常用）适用场景/关键词，做哪类任务时该想起它。',
      },
      confidence: {
        type: 'string',
        enum: ['high', 'normal', 'low'],
        description: '捕获置信度。session 级且非 low 立即生效；workspace 级一律待用户确认。',
      },
      path: {
        type: 'string',
        description: '目标工作区绝对路径。省略 = 本会话工作目录。',
      },
    },
    required: ['kind', 'text'],
  },
  list: {
    type: 'object',
    additionalProperties: false,
    properties: {
      kind: { type: 'string', enum: ['requirement', 'resource'] },
      status: { type: 'string', enum: ['active', 'pending', 'superseded', 'merged', 'retired'] },
      path: { type: 'string', description: '目标工作区绝对路径，省略 = 本会话工作目录。' },
    },
  },
  search: {
    type: 'object',
    additionalProperties: false,
    properties: {
      query: { type: 'string', description: '搜索词（空 = 返回最相关的生效条目）。' },
      kind: { type: 'string', enum: ['requirement', 'resource'] },
      path: { type: 'string', description: '目标工作区绝对路径，省略 = 本会话工作目录。' },
    },
    required: ['query'],
  },
  adjudicate: {
    type: 'object',
    additionalProperties: false,
    properties: {
      action: {
        type: 'string',
        enum: ['confirm', 'retire', 'supersede', 'coexist', 'merge'],
        description: '用户做出的裁定类型。',
      },
      id: { type: 'string', description: 'confirm 的目标条目 id。' },
      ids: { type: 'array', items: { type: 'string' }, description: 'retire / coexist / merge 的条目 id 列表。' },
      winner: { type: 'string', description: 'supersede：用户选中的新条目 id。' },
      losers: { type: 'array', items: { type: 'string' }, description: 'supersede：被顶替的旧条目 id 列表。' },
      text: { type: 'string', description: 'merge：用户口述的合并后内容。' },
      summary: { type: 'string', description: 'merge：合并后的一句话归纳（可选）。' },
      note: { type: 'string', description: '用户裁定时的原话（留痕，可选）。' },
      path: { type: 'string', description: '目标工作区绝对路径，省略 = 本会话工作目录。' },
    },
    required: ['action'],
  },
};

/** ── 通用小工具 ─────────────────────────────────────────────────────── */

/** 把返回值清成 lossless JSON：含 undefined 键的对象会被判 INVALID_TOOL_OUTPUT。 */
function lossless(value) {
  if (Array.isArray(value)) return value.map(lossless);
  if (value !== null && typeof value === 'object') {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      if (item === undefined) continue;
      out[key] = lossless(item);
    }
    return out;
  }
  return value;
}

/** 单行化 + 截断（防伪造工具输出行）。 */
function oneLine(text, limit) {
  const line = String(text ?? '').replace(/[\r\n]+/g, ' ').trim();
  const cap = Number.isFinite(limit) ? limit : 300;
  return line.length > cap ? `${line.slice(0, cap)}…` : line;
}

/** 取会话的工作目录（SessionHeader.cwd 是绝对路径；子代理继承父会话 cwd）。 */
function sessionCwd(agent) {
  const session = agent === undefined || agent === null ? undefined : agent.session;
  const header = session === undefined || session === null ? undefined : session.header;
  const cwd = header === undefined || header === null ? undefined : header.cwd;
  return typeof cwd === 'string' && cwd !== '' ? cwd : undefined;
}

/** 规范化 apply 的 config（loader 已保证是对象，这里再夹一遍取值边界）。 */
function normalizeConfig(config) {
  const input = config !== null && typeof config === 'object' ? config : {};
  const positiveInt = (value, fallback) => (Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback);
  return {
    enabled: input.enabled !== false,
    dir: typeof input.dir === 'string' && input.dir.trim() !== '' ? input.dir.trim() : defaultStoreDir(),
    ttlMs: positiveInt(input.ttlMs, 1000),
    maxBytes: Number.isFinite(input.maxBytes) && input.maxBytes >= 512 ? Math.floor(input.maxBytes) : 4096,
    sectionName: typeof input.sectionName === 'string' && input.sectionName.trim() !== ''
      ? input.sectionName.trim()
      : DEFAULT_SECTION_NAME,
  };
}

/** 把段插进装配结果：锚点 = 人设前缀之后；找不到则第一个 tool: 段之前。 */
function insertSections(assembly, sections) {
  const wanted = (Array.isArray(sections) ? sections : [sections])
    .filter((section) => section !== null && section !== undefined && typeof section === 'object');
  if (wanted.length === 0) return assembly;
  const list = Array.isArray(assembly.sections) ? assembly.sections.slice() : [];
  let at = -1;
  for (let index = 0; index < list.length; index += 1) {
    if (list[index] !== null && list[index] !== undefined && list[index].name === PERSONA_SECTION) at = index + 1;
  }
  if (at < 0) {
    for (let index = 0; index < list.length; index += 1) {
      const name = list[index] === null || list[index] === undefined ? undefined : list[index].name;
      if (typeof name === 'string' && name.startsWith('tool:')) {
        at = index;
        break;
      }
    }
  }
  if (at < 0) at = list.length;
  list.splice(at, 0, ...wanted);
  return { ...assembly, sections: list };
}

/** schemastery 运行期解析（包名在 DSH 版本间有 scoped/unscoped 两种形态）。 */
const SM_NAMES = ['@deepseek-ai/schemastery', 'schemastery'];
const smPick = (m) => {
  for (const candidate of [m && m.default, m]) {
    if (candidate && typeof candidate.object === 'function') return candidate;
  }
  return null;
};

let z = null;
for (const id of SM_NAMES) {
  try {
    const hit = smPick(await import(/* webpackIgnore: true */ id));
    if (hit) { z = hit; break; }
  } catch { /* 换下一个名字 */ }
}
if (z === null) {
  try {
    const { createRequire } = await import('node:module');
    const require = createRequire(import.meta.url);
    for (const id of SM_NAMES) {
      try {
        const hit = smPick(require(id));
        if (hit) { z = hit; break; }
      } catch { /* 继续 */ }
    }
  } catch { /* createRequire 不可用 */ }
}

export const Config = z === null ? undefined : z.object({
  enabled: z.boolean().default(true)
    .description('总开关：关掉后停止重放注入，工具与路由保留。'),
  dir: z.string().default('')
    .description('存储根目录（缺省 $DSH_HOME/memory-hub）。'),
  ttlMs: z.natural().min(0).default(1000)
    .description('外部改台账文件后多久内被读到（毫秒）。'),
  maxBytes: z.natural().min(512).default(4096)
    .description('重放块字节上限（超出按行截断并附提示）。'),
  sectionName: z.string().default(DEFAULT_SECTION_NAME)
    .description('装配段名（排查用）。'),
});

export const name = 'memory-hub';

/** 无硬依赖：tools / webServer / workspaceRegistry 都是可选消费。 */
export function apply(ctx, config = {}) {
  const options = normalizeConfig(config);
  const store = createStore({
    dir: options.dir,
    ttlMs: options.ttlMs,
    maxBytes: options.maxBytes,
  });

  /** 诊断：一切「为什么没注入」都能在这里看到，排查的第一现场。 */
  const diag = {
    version: VERSION,
    schema: SCHEMA,
    enabled: options.enabled,
    storeDir: store.dir,
    sectionName: options.sectionName,
    startedAt: new Date().toISOString(),
    assemblies: 0,
    injected: 0,
    skipped: { noSession: 0, noLedger: 0, empty: 0, disabled: 0 },
    lastInjection: undefined,
    lastSkip: undefined,
    toolCalls: 0,
    routeCalls: 0,
    routes: false,
    loadError: undefined,
  };

  /** 见过的会话 cwd（按最近使用排序，供面板选工作区）。 */
  const seenCwds = new Map();

  const rememberCwd = (cwd) => {
    if (typeof cwd !== 'string' || cwd === '') return;
    seenCwds.delete(cwd);
    seenCwds.set(cwd, Date.now());
    while (seenCwds.size > SEEN_CWD_LIMIT) {
      const oldest = seenCwds.keys().next();
      if (oldest.done === true) break;
      seenCwds.delete(oldest.value);
    }
  };

  const recordSkip = (reason, cwd) => {
    diag.lastSkip = { at: new Date().toISOString(), reason, cwd };
  };

  /** 工具执行里解析目标工作区：显式 path 优先，否则本会话 cwd。 */
  const targetCwd = (explicit) => {
    if (typeof explicit === 'string' && explicit.trim() !== '') return canonicalPath(explicit.trim());
    return undefined;
  };

  // ── ① 注入：装配期直注 ────────────────────────────────────────────────────
  ctx.on('system-prompt/assemble', async (_assembly, context, next) => {
    const assembly = await next();
    if (options.enabled !== true) return assembly;
    diag.assemblies += 1;
    const cwd = context === undefined || context === null ? undefined : sessionCwd(context.agent);
    if (cwd === undefined) {
      diag.skipped.noSession += 1;
      recordSkip('no-session-cwd', undefined);
      return assembly;
    }
    rememberCwd(cwd);
    let view;
    try {
      view = store.renderInjection(cwd);
    } catch (error) {
      diag.loadError = error && error.message ? error.message : String(error);
      recordSkip('load-error', cwd);
      return assembly;
    }
    if (view === undefined) {
      diag.skipped.empty += 1;
      recordSkip('empty-or-no-ledger', cwd);
      return assembly;
    }
    diag.injected += 1;
    diag.lastInjection = {
      at: new Date().toISOString(),
      cwd,
      path: view.path,
      via: view.via,
      truncated: view.truncated === true,
      bytes: view.bytes,
      counts: view.counts,
    };
    return insertSections(assembly, [{ name: options.sectionName, text: view.text }]);
  }, { prepend: true });

  // ── ② 模型工具 ───────────────────────────────────────────────────────────
  ctx.inject(['tools'], (toolsCtx) => {
    const register = (tool) => toolsCtx.tools.register(tool);
    // 收集每个工具的 disposer，插件卸载时统一执行（bilibili 同款模式；
    // 注意不 return ctx.inject(...) 的返回值——那是 fiber 不是函数）。
    const disposers = [];
    const combined = () => {
      for (const dispose of disposers) {
        try { if (typeof dispose === 'function') dispose(); } catch { /* 卸载期错误不致命 */ }
      }
    };

    disposers.push(register({
      name: 'memory_register',
      description: REGISTER_DESCRIPTION,
      parameters: TOOL_PARAMETERS.register,
      output: { schema: { type: 'object', additionalProperties: true } },
      render(_args, value) {
        return [{ type: 'text', text: renderRegister(value) }];
      },
      async execute(args, exec) {
        diag.toolCalls += 1;
        const input = args !== null && typeof args === 'object' ? args : {};
        const cwd = targetCwd(input.path) ?? sessionCwd(exec === undefined ? undefined : exec.agent);
        if (cwd === undefined) throw new Error('本会话没有工作目录（session.header.cwd 缺失），请显式传 path');
        const result = store.register(cwd, input, 'agent');
        if (result.conflicts.length > 0) {
          return lossless({
            ok: true,
            entry: result.entry,
            workspace: result.boundPath,
            conflicts: result.conflicts,
            note: '检测到疑似矛盾的既有条目（见 conflicts）。不要自行取舍：向用户说明两条内容并请其裁定（或让用户在记忆中枢面板处理），裁定后用 memory_adjudicate 记录。',
          });
        }
        return lossless({
          ok: true,
          entry: result.entry,
          workspace: result.boundPath,
          conflicts: [],
          note: result.entry.status === 'active'
            ? '已入账并进入每轮重放。'
            : '已入账为待确认（工作区级由模型捕获需用户在面板确认后才会重放）；可在回复里向用户复述这条需求请其确认。',
        });
      },
    }));

    disposers.push(register({
      name: 'memory_list',
      description: LIST_DESCRIPTION,
      parameters: TOOL_PARAMETERS.list,
      output: { schema: { type: 'object', additionalProperties: true } },
      render(_args, value) {
        return [{ type: 'text', text: renderList(value) }];
      },
      async execute(args, exec) {
        diag.toolCalls += 1;
        const input = args !== null && typeof args === 'object' ? args : {};
        const cwd = targetCwd(input.path) ?? sessionCwd(exec === undefined ? undefined : exec.agent);
        if (cwd === undefined) throw new Error('本会话没有工作目录，请显式传 path');
        const state = store.stateFor(cwd);
        if (state.exists !== true) {
          return lossless({ ok: true, exists: false, workspace: canonicalPath(cwd), entries: [], note: '该工作区还没有台账；用 memory_register 建立第一条。' });
        }
        let entries = state.entries;
        if (input.kind === 'requirement' || input.kind === 'resource') entries = entries.filter((e) => e.kind === input.kind);
        if (typeof input.status === 'string') entries = entries.filter((e) => e.status === input.status);
        return lossless({
          ok: true,
          exists: true,
          workspace: state.boundPath,
          via: state.via,
          total: state.entries.length,
          entries,
        });
      },
    }));

    disposers.push(register({
      name: 'memory_search',
      description: SEARCH_DESCRIPTION,
      parameters: TOOL_PARAMETERS.search,
      output: { schema: { type: 'object', additionalProperties: true } },
      render(_args, value) {
        return [{ type: 'text', text: renderSearch(value) }];
      },
      async execute(args, exec) {
        diag.toolCalls += 1;
        const input = args !== null && typeof args === 'object' ? args : {};
        const cwd = targetCwd(input.path) ?? sessionCwd(exec === undefined ? undefined : exec.agent);
        if (cwd === undefined) throw new Error('本会话没有工作目录，请显式传 path');
        const { results } = store.search(cwd, String(input.query ?? ''), { kind: input.kind });
        return lossless({
          ok: true,
          workspace: canonicalPath(cwd),
          query: String(input.query ?? ''),
          count: results.length,
          results,
        });
      },
    }));

    disposers.push(register({
      name: 'memory_adjudicate',
      description: ADJUDICATE_DESCRIPTION,
      parameters: TOOL_PARAMETERS.adjudicate,
      output: { schema: { type: 'object', additionalProperties: true } },
      render(_args, value) {
        return [{ type: 'text', text: renderAdjudicate(value) }];
      },
      async execute(args, exec) {
        diag.toolCalls += 1;
        const input = args !== null && typeof args === 'object' ? args : {};
        const cwd = targetCwd(input.path) ?? sessionCwd(exec === undefined ? undefined : exec.agent);
        if (cwd === undefined) throw new Error('本会话没有工作目录，请显式传 path');
        const result = store.adjudicate(cwd, input, 'agent-conversation');
        return lossless({
          ok: true,
          action: input.action,
          changed: result.changed,
          workspace: result.boundPath,
          note: '裁定已记录（append-only 留痕）。若这不符合用户本意，用户可在记忆中枢面板重新裁定。',
        });
      },
    }));

    return combined;
  });

  // ── ③ 浏览器半边的同源路由 ───────────────────────────────────────────────
  // webServer 在冷启动里不一定已就绪（patch 的 insert 行可能先于 webserver fiber）：
  // 用 ctx.inject 等它出现再注册，不声明硬依赖，免得把注入与工具一起拖住。
  ctx.inject(['webServer'], (webCtx) => {
    const webServer = webCtx.get('webServer');
    if (webServer === undefined || webServer === null || typeof webServer.register !== 'function') return;

    diag.routes = true;

    const apiJson = (res, status, value) => {
      const body = JSON.stringify(value);
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
      res.end(body);
    };
    const apiError = (res, status, error) => {
      const message = error && error.message ? error.message : String(error ?? 'error');
      try { ctx.logger?.warning?.(`[dsh-memory-hub] 路由错误：${oneLine(message, 200)}`); } catch { /* 非关键 */ }
      apiJson(res, status, { ok: false, error: message });
    };
    const sameOrigin = (req) => {
      const origin = req.headers?.origin;
      if (typeof origin !== 'string' || origin === '') return true;
      try {
        const host = new URL(origin).hostname;
        return host === '127.0.0.1' || host === 'localhost' || host === '[::1]';
      } catch {
        return false;
      }
    };
    const readBody = (req) => new Promise((resolveBody, rejectBody) => {
      let text = '';
      req.on('data', (chunk) => {
        text += chunk;
        if (text.length > 1_000_000) rejectBody(new Error('请求体过大'));
      });
      req.on('end', () => resolveBody(text));
      req.on('error', rejectBody);
    });

    /** 已知工作区：workspaceRegistry 正式记录 + 本插件见过的 cwd + 磁盘台账。 */
    const knownWorkspaces = () => {
      const list = [];
      const seen = new Set();
      const registry = ctx.get('workspaceRegistry');
      if (registry !== undefined && registry !== null && typeof registry.list === 'function') {
        try {
          for (const workspace of registry.list()) {
            if (workspace !== null && typeof workspace === 'object' && typeof workspace.path === 'string') {
              list.push({ path: canonicalPath(workspace.path) ?? workspace.path, title: workspace.title, source: 'registry' });
            }
          }
        } catch (error) {
          diag.loadError = `workspaceRegistry.list 失败：${error && error.message ? error.message : error}`;
        }
      }
      for (const cwd of seenCwds.keys()) {
        if (!seen.has(cwd)) { list.push({ path: cwd, source: 'seen' }); seen.add(cwd); }
      }
      for (const w of store.listWorkspaces()) {
        if (w.broken === true) continue;
        const path = canonicalPath(w.path);
        if (path !== undefined && !seen.has(path)) { list.push({ path, title: w.title, source: 'ledger' }); seen.add(path); }
      }
      return list;
    };

    /** 面板状态视图。 */
    const stateView = (cwd) => {
      const current = cwd === undefined ? undefined : store.stateFor(cwd);
      return lossless({
        ok: true,
        version: VERSION,
        schema: SCHEMA,
        storeDir: store.dir,
        sectionName: options.sectionName,
        workspaces: knownWorkspaces(),
        current: current === undefined ? { exists: false } : current,
        diag: {
          ...diag,
          seenCwds: [...seenCwds.keys()].slice(0, SEEN_CWD_LIMIT),
        },
      });
    };

    const resolveCwd = (args, req) => {
      let cwd = typeof args?.cwd === 'string' && args.cwd.trim() !== '' ? canonicalPath(args.cwd.trim()) : undefined;
      if (cwd === undefined && typeof args?.path === 'string' && args.path.trim() !== '') {
        cwd = canonicalPath(args.path.trim());
      }
      if (cwd === undefined) {
        try {
          const fromUrl = new URL(req.url, 'http://localhost').searchParams.get('cwd');
          if (fromUrl) cwd = canonicalPath(fromUrl);
        } catch { /* 无 cwd 参数 */ }
      }
      return cwd;
    };

    ctx.effect(() => webServer.register({
      kind: 'exact',
      path: ROUTE_PREFIX + '/state',
      handler: (req, res) => {
        if (req.method !== 'GET') return apiError(res, 405, 'Method Not Allowed');
        if (!sameOrigin(req)) return apiError(res, 403, 'cross-origin request rejected');
        diag.routeCalls += 1;
        try {
          return apiJson(res, 200, stateView(resolveCwd({}, req)));
        } catch (error) {
          return apiError(res, 500, error);
        }
      },
    }), 'dsh-memory-hub state route');

    const postRoute = (path, handler) => {
      ctx.effect(() => webServer.register({
        kind: 'exact',
        path,
        handler: (req, res) => {
          if (req.method !== 'POST') return apiError(res, 405, 'Method Not Allowed');
          if (!sameOrigin(req)) return apiError(res, 403, 'cross-origin request rejected');
          diag.routeCalls += 1;
          readBody(req).then(async (text) => {
            let args = {};
            if (text !== '') {
              try {
                args = JSON.parse(text);
              } catch {
                return apiError(res, 400, 'body 不是合法 JSON');
              }
            }
            try {
              return apiJson(res, 200, lossless(await handler(args === null || typeof args !== 'object' ? {} : args, req)));
            } catch (error) {
              return apiError(res, 400, error);
            }
          }).catch((error) => apiError(res, 400, error));
        },
      }), `dsh-memory-hub ${path} route`);
    };

    // 人写/改一条（面板）。
    postRoute(ROUTE_PREFIX + '/entry', (args) => {
      const cwd = resolveCwd(args, { url: '' });
      if (cwd === undefined) throw new Error('cwd 必填（面板要带着工作区路径来）');
      if (typeof args.id === 'string' && args.id !== '') {
        const result = store.updateEntry(cwd, args.id, args, 'human');
        return { ok: true, entry: result.entry, current: store.stateFor(cwd) };
      }
      const result = store.register(cwd, args, 'human');
      return { ok: true, entry: result.entry, conflicts: result.conflicts, current: store.stateFor(cwd) };
    });

    // 人裁定（面板）。
    postRoute(ROUTE_PREFIX + '/adjudicate', (args) => {
      const cwd = resolveCwd(args, { url: '' });
      if (cwd === undefined) throw new Error('cwd 必填');
      if (typeof args.action !== 'string' || args.action === '') throw new Error('action 必填');
      const result = store.adjudicate(cwd, args, 'human');
      return { ok: true, changed: result.changed, current: store.stateFor(cwd) };
    });
  });

  /** 纯函数暴露给 selftest（浏览器侧不读这个字段）。 */
  ctx.effect(() => () => {
    seenCwds.clear();
  }, 'dsh-memory-hub cleanup');
}

/** ── 工具输出的可读渲染 ───────────────────────────────────────────────── */

function renderRegister(value) {
  if (value && value.ok !== true) return `[memory_register 失败] ${oneLine(value.error, 300)}`;
  const e = value.entry ?? {};
  const lines = [
    `[memory_register] 已入账 ${e.id}（${e.kind === 'resource' ? '资源' : '需求'}｜${e.scope === 'session' ? '会话' : '工作区'}｜状态 ${e.status}）`,
    `内容：${oneLine(e.text, 200)}`,
  ];
  if (Array.isArray(value.conflicts) && value.conflicts.length > 0) {
    lines.push('⚠ 疑似与既有条目矛盾：');
    for (const c of value.conflicts.slice(0, 5)) {
      lines.push(`  - ${c.id}：${oneLine(c.summary ?? c.text, 120)}（${c.status}）`);
    }
    lines.push('→ 请把两条都呈给用户裁定，不要自行取舍。');
  }
  if (value.note) lines.push(`说明：${oneLine(value.note, 200)}`);
  return lines.join('\n');
}

function renderList(value) {
  if (value && value.ok !== true) return `[memory_list 失败] ${oneLine(value.error, 300)}`;
  if (value.exists !== true) return `[memory_list] ${value.workspace ?? ''} 还没有台账。`;
  const lines = [`[memory_list] ${value.workspace ?? ''}（命中 ${value.entries.length}/${value.total} 条）`];
  for (const e of value.entries.slice(0, 40)) {
    lines.push(`- ${e.id} [${e.kind === 'resource' ? '资源' : '需求'}|${e.scope === 'session' ? '会话' : '长期'}|${e.status}] ${oneLine(e.summary ?? e.text, 160)}`);
  }
  if (value.entries.length > 40) lines.push(`…（其余 ${value.entries.length - 40} 条略）`);
  return lines.join('\n');
}

function renderSearch(value) {
  if (value && value.ok !== true) return `[memory_search 失败] ${oneLine(value.error, 300)}`;
  const lines = [`[memory_search] "${oneLine(value.query, 60)}" → ${value.count} 条命中`];
  for (const e of (value.results ?? []).slice(0, 20)) {
    lines.push(`- ${e.id} (${e.score ?? '-'}) [${e.kind === 'resource' ? '资源' : '需求'}|${e.status}] ${oneLine(e.summary ?? e.text, 160)}`);
  }
  if (value.count === 0) lines.push('无命中。若任务确属该工作区常见事务，可在动手前用 memory_list 全量浏览一遍。');
  return lines.join('\n');
}

function renderAdjudicate(value) {
  if (value && value.ok !== true) return `[memory_adjudicate 失败] ${oneLine(value.error, 300)}`;
  const lines = [`[memory_adjudicate] ${value.action} 已记录，影响条目：${(value.changed ?? []).join(', ')}`];
  if (value.note) lines.push(`说明：${oneLine(value.note, 200)}`);
  return lines.join('\n');
}
