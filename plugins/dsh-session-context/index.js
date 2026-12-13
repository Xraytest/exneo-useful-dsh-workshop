import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

import {
  DEFAULT_TIERS,
  formatTokens,
  isUnpinned,
  matchOverride,
  normalizeOverrideRecord,
  normalizeRoute,
  normalizeTiers,
  routeOfSelection,
} from './logic.js'

/** 插件名（cordis 用）。 */
export const name = 'dsh-session-context'

/**
 * 只要 llm：补丁必须在会话跑起来之前挂上。webServer / agents 一律用时再取（ctx.get /
 * ctx.inject），这样 headless 组合里没有 webServer 也不会让整个插件不加载。
 */
export const inject = ['llm']

/** cordis 可追踪代理上取原始实例的符号（reflect.ts:177 对 symbols.original 直返 target）。 */
const ORIGINAL = Symbol.for('cordis.original')

/** 打在 llm 原始实例上的补丁标记；带着它说明已经有某个 fiber 装过补丁，后来者只接管不重包。 */
const PATCH = Symbol.for('dsh-session-context/patch')

/**
 * 本模块实例的身份。HMR 换代码后是新模块、新 token；据此判断 llm 上那套包装器
 * 是不是上一个模块实例留下的（是就还原原始方法再重装，别沿用旧包装器里的旧逻辑）。
 */
const MODULE_IDENTITY = {}

/** 探测适配器真实上下文窗口的超时（毫秒）：拿不到就按「未知」显示，不拖住菜单。 */
const PROBE_TIMEOUT_MS = 2500

/** 适配器窗口探测缓存时长（毫秒）。 */
const PROBE_TTL_MS = 90000

/** 冷会话路由解析（sessionQuery.inspectSession）的超时：读不出来按未知处理，不拖住点击。 */
const RESOLVE_TIMEOUT_MS = 4000

/** 会话覆盖记录保留天数：过期记录在载入时丢弃，避免文件无限增长。 */
const RECORD_TTL_MS = 30 * 24 * 60 * 60 * 1000

/** `at` 是「最近一次使用/钉死」的时间戳，也是 30 天过期的基准；命中时按这个间隔刷新，避免每次命中都写。 */
const RECORD_TOUCH_MS = 12 * 60 * 60 * 1000

/**
 * 取服务的原始实例。ctx.llm / ctx.get('llm') 每次返回的都是新的 cordis 追踪代理，
 * 在代理上赋值会走进 createShadow 的递归路径，因此统一穿透到 target 后再打补丁。
 * @param {unknown} service - 服务值（可能是追踪代理）。
 * @returns {any} 原始实例；无法穿透时原样返回。
 */
function rawOf(service) {
  if (service === null || service === undefined) return service
  try {
    const raw = service[ORIGINAL]
    return raw === undefined ? service : raw
  } catch {
    return service
  }
}

/**
 * 读当前发起调用的会话 id。取不到一律返回 undefined（fail-closed：没会话就不覆盖）。
 * @param {any} ctx - 本 fiber 的上下文。
 * @returns {string | undefined} 会话 id。
 */
function currentSessionId(ctx) {
  try {
    const agents = ctx.get('agents')
    if (agents === undefined || agents === null || typeof agents.currentInitiator !== 'function') return undefined
    const agent = agents.currentInitiator()
    const id = agent === null || agent === undefined ? undefined : agent.id
    return typeof id === 'string' && id !== '' ? id : undefined
  } catch {
    return undefined
  }
}

/**
 * 取服务（拿不到返回 undefined，绝不抛）。插件在别的组合里可能没有 agents / sessions /
 * sessionQuery，因此每个服务都单独探测，缺了就退到下一个来源。
 * @param {any} ctx - 本 fiber 的上下文。
 * @param {string} key - 服务名。
 * @returns {any} 服务实例或 undefined。
 */
function serviceOf(ctx, key) {
  try {
    const value = ctx.get(key)
    return value === undefined ? undefined : value
  } catch {
    return undefined
  }
}

/**
 * 把一个会话的 modelSelection 投影视图读成路由（宿主侧只读，不改任何状态）。
 * @param {any} ctx - 本 fiber 的上下文。
 * @param {any} session - Session。
 * @returns {{ route: { provider: string, model: string } | null, note: string }} 路由与「为什么是 null」。
 *   note ∈ 'ok' | 'empty'（真的没有模型记录）| 'no-projections' | 'read-error' | 'partial-route'。
 */
function routeOfSession(ctx, session) {
  const projections = serviceOf(ctx, 'sessionProjections')
  if (projections === undefined || typeof projections.snapshot !== 'function') {
    return { route: null, note: 'no-projections' }
  }
  let views
  try {
    const snapshot = projections.snapshot(session, ['modelSelection'])
    views = snapshot === null || snapshot === undefined ? undefined : snapshot.values
  } catch {
    return { route: null, note: 'read-error' }
  }
  const view = views === undefined ? undefined : views.modelSelection
  const route = routeOfSelection(view)
  if (route !== null) return { route, note: 'ok' }
  const candidate = view === null || view === undefined ? null : (view.next ?? view.lastUsed)
  if (candidate !== null && candidate !== undefined) return { route: null, note: 'partial-route' }
  return { route: null, note: 'empty' }
}

/**
 * 解析某个会话当前的模型路由 —— 浏览器拿不到路由时（冷会话、新会话、页面刚打开）的兜底。
 *
 * 顺序：实时 Agent（model.current() 已经把「已记录的选择」和「Agent options」都算进去）→
 * 已载入 Session 的投影 → sessionQuery 的「已准备会话」（冷会话，不 attach Agent）。
 *
 * 返回两个独立事实 + 一个原因码：
 *   · route —— 解析到的路由，null 表示「读到了会话但拿不到路由」；
 *   · known —— 是否确实读到了这个会话（false 只说明「没读到」，不等于「不存在」）；
 *   · reason —— 供调用方决定后续动作（not-found 才敢回 404，其它一律按未知处理）：
 *     agent / agent-empty / session / session-empty / session-unreadable / cold / cold-empty /
 *     unloaded / no-query / timeout / corrupt / io-error / error / not-found。
 * @param {any} ctx - 本 fiber 的上下文。
 * @param {string} sessionId - 会话 id。
 * @param {{ allowCold?: boolean }} [options] - allowCold：允许从持久化里准备冷会话（较慢）。
 * @returns {Promise<{ route: { provider: string, model: string } | null, known: boolean, reason: string }>} 解析结果。
 */
async function resolveSessionRoute(ctx, sessionId, options) {
  const allowCold = options !== null && typeof options === 'object' && options.allowCold === true
  const agents = serviceOf(ctx, 'agents')
  if (agents !== undefined && typeof agents.get === 'function') {
    let agent
    try {
      agent = agents.get(sessionId)
    } catch {
      agent = undefined
    }
    const model = agent === null || agent === undefined ? undefined : agent.model
    if (model !== undefined && model !== null && typeof model.current === 'function') {
      try {
        const route = normalizeRoute(model.current())
        return { route, known: true, reason: route === null ? 'agent-empty' : 'agent' }
      } catch {
        return { route: null, known: true, reason: 'session-unreadable' }
      }
    }
  }
  const sessions = serviceOf(ctx, 'sessions')
  if (sessions !== undefined && typeof sessions.get === 'function') {
    let session
    try {
      session = sessions.get(sessionId)
    } catch {
      session = undefined
    }
    if (session !== undefined && session !== null) {
      const read = routeOfSession(ctx, session)
      if (read.route !== null) return { route: read.route, known: true, reason: 'session' }
      if (read.note === 'empty') return { route: null, known: true, reason: 'session-empty' }
      return { route: null, known: true, reason: 'session-unreadable' }
    }
  }
  if (allowCold !== true) return { route: null, known: false, reason: 'unloaded' }
  const query = serviceOf(ctx, 'sessionQuery')
  if (query === undefined || typeof query.inspectSession !== 'function') {
    return { route: null, known: false, reason: 'no-query' }
  }
  const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(RESOLVE_TIMEOUT_MS)
    : undefined
  // signal 是协作式取消：持久层万一不理它，await 会一直挂着。这里再加一道硬上限。
  const HARD_STOP = Symbol('hard-stop')
  let timer = null
  const guard = new Promise((settle) => {
    if (typeof setTimeout !== 'function') return settle(HARD_STOP)
    timer = setTimeout(() => settle(HARD_STOP), RESOLVE_TIMEOUT_MS + 500)
    if (timer !== null && typeof timer.unref === 'function') timer.unref()
  })
  const pending = query.inspectSession(sessionId, (session) => routeOfSession(ctx, session), signal)
  let outcome
  try {
    outcome = await Promise.race([
      pending.then((read) => ({ read }), (error) => ({ error })),
      guard,
    ])
  } finally {
    if (timer !== null) clearTimeout(timer)
  }
  if (outcome === HARD_STOP) {
    // 不 await 它：拿到的结果已经没人要了，但别让未处理的 rejection 冒出来。
    Promise.resolve(pending).catch(() => {})
    return { route: null, known: false, reason: 'timeout' }
  }
  if (outcome.error !== undefined) {
    const code = typeof outcome.error.code === 'string' ? outcome.error.code : ''
    if (code === 'SESSION_QUERY_SESSION_NOT_FOUND') return { route: null, known: false, reason: 'not-found' }
    if (code === 'SESSION_QUERY_ABORTED') return { route: null, known: false, reason: 'timeout' }
    if (code === 'SESSION_QUERY_CORRUPT_SESSION') return { route: null, known: false, reason: 'corrupt' }
    if (code === 'SESSION_QUERY_PERSISTENCE_FAILED') return { route: null, known: false, reason: 'io-error' }
    return { route: null, known: false, reason: 'error' }
  }
  const read = outcome.read
  if (read !== null && typeof read === 'object' && read.route !== null) {
    return { route: read.route, known: true, reason: 'cold' }
  }
  const note = read !== null && typeof read === 'object' && typeof read.note === 'string' ? read.note : 'empty'
  if (note === 'empty') return { route: null, known: true, reason: 'cold-empty' }
  return { route: null, known: true, reason: 'session-unreadable' }
}

/** 解析失败时给用户看的短句（不放原始英文错误码，但保留区分度便于排障）。 */
const RESOLVE_REASON_TEXT = Object.freeze({
  'no-query': '当前组合没有会话查询服务',
  unloaded: '会话未载入',
  timeout: '会话日志读取超时',
  corrupt: '会话日志损坏',
  'io-error': '会话日志读取失败',
  'session-unreadable': '会话状态读取失败',
  error: '会话状态读取失败',
})

/** 「会话里真的还没有模型记录」这一类原因：提示要说「还没有」，不是「读不出来」。 */
const EMPTY_ROUTE_REASONS = Object.freeze(['agent-empty', 'session-empty', 'cold-empty'])

/**
 * 把一条「未定路由」记录钉死到给定路由（有路由才钉）。调用方负责决定何时调用。
 * @param {any} state - 插件状态。
 * @param {string} sessionId - 会话 id。
 * @param {{ provider: string, model: string } | null} route - 要钉的路由。
 * @param {string} stamp - 时间戳。
 * @returns {boolean} 是否发生了变化。
 */
function pinRecord(state, sessionId, route, stamp) {
  if (sessionId === '' || route === null) return false
  const record = state.overrides.get(sessionId)
  if (isUnpinned(record) !== true) return false
  state.overrides.set(sessionId, { ...record, provider: route.provider, model: route.model, at: stamp })
  state.stats.lastPin = { sessionId, provider: route.provider, model: route.model, at: stamp }
  if (typeof state.persistLater === 'function') state.persistLater()
  return true
}

/**
 * 读这个会话「自己」当前的模型路由（只走实时 Agent，不做冷读）。
 * 用于「未定路由」记录的钉死判定：钉死必须和会话自身的路由一致，
 * 否则一次辅助 LLM 调用（标题/翻译等用别的模型）就会把记录永久钉到错误模型上。
 * @param {any} state - 插件状态。
 * @param {string} sessionId - 会话 id。
 * @returns {{ provider: string, model: string } | null} 路由或 null。
 */
function sessionRouteOf(state, sessionId) {
  const agents = serviceOf(state.ctx, 'agents')
  if (agents === undefined || typeof agents.get !== 'function') return null
  try {
    const agent = agents.get(sessionId)
    const model = agent === null || agent === undefined ? undefined : agent.model
    if (model === undefined || model === null || typeof model.current !== 'function') return null
    return normalizeRoute(model.current())
  } catch {
    return null
  }
}

/**
 * 判定本次调用要不要覆盖，并记账（命中/未命中都记最后一条，便于事后核对）。
 *
 * 「未定路由」记录有两条纪律：
 *   1. 只对**会话自身**的路由生效（辅助调用——标题/翻译等配了别的模型的请求——既不套用也不钉死）；
 *   2. 会话自身路由第一次命中时钉死，之后回到精确匹配。
 * 命中时顺便把 `at` 刷新成最近一次使用时刻（节流 12h），这样天天在用的记录不会因为
 * 「创建得早」在 30 天 TTL 里被清掉。
 * @param {any} state - 插件状态。
 * @param {string} provider - 本次调用的 provider。
 * @param {string} model - 本次调用的 model。
 * @returns {number | null} 覆盖值或 null。
 */
function resolveWindow(state, provider, model) {
  if (typeof provider !== 'string' || typeof model !== 'string') return null
  const sessionId = currentSessionId(state.ctx)
  const stamp = new Date().toISOString()
  const miss = (note) => {
    state.stats.lastMiss = { sessionId: sessionId === undefined ? null : sessionId, provider, model, at: stamp, note }
    return null
  }
  const window = matchOverride(state.overrides, sessionId, provider, model)
  if (window === null) return miss('no-record')
  const record = sessionId === undefined ? undefined : state.overrides.get(sessionId)
  if (sessionId !== undefined && isUnpinned(record) === true) {
    const own = sessionRouteOf(state, sessionId)
    if (own !== null && (own.provider !== provider || own.model !== model)) {
      // 这次调用不是这个会话自己的路由（辅助调用）：不套用、不钉死，等真正的会话调用。
      return miss('aux-route')
    }
    if (own !== null) {
      pinRecord(state, sessionId, { provider, model }, stamp)
      if (isUnpinned(state.overrides.get(sessionId)) === true) return miss('pin-race')
    }
  } else if (sessionId !== undefined && record !== undefined) {
    const at = Date.parse(record.at)
    if (!Number.isFinite(at) || at < Date.now() - RECORD_TOUCH_MS) {
      state.overrides.set(sessionId, { ...record, at: stamp })
      if (typeof state.persistLater === 'function') state.persistLater()
    }
  }
  state.stats.applied += 1
  const indexKey = sessionId === undefined ? '' : sessionId
  const previous = state.stats.hitIndex.get(indexKey)
  state.stats.hitIndex.set(indexKey, {
    count: (previous === undefined ? 0 : previous.count) + 1,
    provider,
    model,
    contextWindow: window,
    at: stamp,
  })
  if (state.stats.hitIndex.size > 32) {
    let oldestKey = ''
    let oldestAt = Number.POSITIVE_INFINITY
    for (const [key, value] of state.stats.hitIndex) {
      const at = Date.parse(value.at)
      if (at < oldestAt) {
        oldestAt = at
        oldestKey = key
      }
    }
    state.stats.hitIndex.delete(oldestKey)
  }
  state.stats.lastApplied = {
    sessionId: sessionId === undefined ? null : sessionId,
    provider,
    model,
    contextWindow: window,
    at: stamp,
  }
  return window
}

/**
 * resolveWindow 的绝不抛版：任何异常都退回「不覆盖」，绝不把错误带进模型调用链。
 * @param {any} record - 补丁记录。
 * @param {string} provider - provider。
 * @param {string} model - model。
 * @returns {number | null} 覆盖值或 null。
 */
function safeWindow(record, provider, model) {
  const state = record.box.current
  if (state === null || state === undefined) return null
  try {
    return resolveWindow(state, provider, model)
  } catch (cause) {
    record.warnOnce('覆盖判定异常（本次按不覆盖处理）', cause)
    return null
  }
}

/**
 * 包装 normalizeModelInfo —— 这是唯一的天然收敛点：resolveModelInfo 与 prepareCall 都经过它
 * （resolveModelInfoFor → normalizeModelInfo；prepareCall → adapter.prepareCall → normalizeModelInfo），
 * 所以一处补丁同时喂饱「request/context 事件的容量」与「压缩阈值」。
 * 它是 TS private，但产物里方法名保留；拿不到就退回双公共方法（见 installPatch）。
 * @param {any} record - 补丁记录。
 * @param {any} registration - 适配器注册项（provider 在这里）。
 * @param {string} model - model id。
 * @param {any} resolved - 适配器返回的模型能力。
 * @returns {any} 模型信息。
 */
function wrapNormalize(record, registration, model, resolved) {
  const info = record.origNormalize.call(record.raw, registration, model, resolved)
  const providerOf = registration !== null && typeof registration === 'object' && registration.provider !== null && typeof registration.provider === 'object'
    ? registration.provider.id
    : undefined
  const provider = providerOf !== undefined ? providerOf : (resolved === null || resolved === undefined ? undefined : resolved.provider)
  const window = safeWindow(record, provider, model)
  if (window === null || info === null || info === undefined) return info
  const context = info.context
  if (context !== null && context !== undefined && context.contextWindow === window) return info
  return { ...info, context: { ...(context ?? {}), contextWindow: window } }
}

/**
 * 包装 resolveModelInfo（回退路径用）：适配器结果上把 context.contextWindow 换成覆盖值。
 * 压缩阈值（dsh-compaction-basic 直接调这个方法）走的就是这条路径。
 * @param {any} record - 补丁记录。
 * @param {string} provider - provider。
 * @param {string} model - model。
 * @param {AbortSignal | undefined} signal - 取消信号。
 * @returns {Promise<any>} 模型信息。
 */
async function wrapResolve(record, provider, model, signal) {
  const info = await record.origResolve.call(record.raw, provider, model, signal)
  const window = safeWindow(record, provider, model)
  if (window === null || info === null || info === undefined) return info
  return { ...info, context: { contextWindow: window } }
}

/**
 * 包装 prepareCall：agent-loop 用它拿到 PreparedLlmCall，再把 context.contextWindow
 * 写进 request/context 事件（UI 占用率、token-meter 都读那条事件）。
 * 返回值是深冻结对象，所以必须整体重建。
 * @param {any} record - 补丁记录。
 * @param {any} config - LlmCallConfig。
 * @param {AbortSignal | undefined} signal - 取消信号。
 * @param {any} configure - 可选的控制项选择器。
 * @returns {Promise<any>} PreparedLlmCall。
 */
async function wrapPrepare(record, config, signal, configure) {
  const prepared = await record.origPrepare.call(record.raw, config, signal, configure)
  const provider = config === null || typeof config !== 'object' ? undefined : config.provider
  const model = config === null || typeof config !== 'object' ? undefined : config.model
  const window = safeWindow(record, provider, model)
  if (window === null || prepared === null || prepared === undefined) return prepared
  const context = Object.freeze({ ...(prepared.context ?? {}), contextWindow: window })
  return Object.freeze({ ...prepared, context })
}

/**
 * 装上（或接管）llm 补丁。
 * 同一进程里只包一次：HMR 重载导致新 fiber 先于旧 fiber 卸载时，新 fiber 只接管状态盒，
 * 不叠加第二层包装；旧的卸载只把盒子置空，包装器退化成直通。
 * @param {any} ctx - 本 fiber 的上下文。
 * @param {{ ctx: any, current: any }} box - 状态盒。
 * @param {(message: string, error?: unknown) => void} log - 日志。
 * @returns {{ release: () => void }} 释放句柄。
 */
function installPatch(ctx, box, log) {
  let service
  try {
    service = ctx.get('llm')
  } catch (cause) {
    log('取不到 llm 服务：上下文覆盖未生效', cause)
    return { release() {} }
  }
  const raw = rawOf(service)
  if (raw === null || raw === undefined || (typeof raw !== 'object' && typeof raw !== 'function')) {
    log('llm 服务为空：上下文覆盖未生效')
    return { release() {} }
  }
  let record = raw[PATCH]
  if (record !== undefined && record.owner !== MODULE_IDENTITY) {
    // 上一个模块实例留下的包装器：它闭包的是旧代码，必须摘掉重装，否则「改钩子逻辑」
    // 要等真正的进程重启才生效。record 里存的是真原始方法，还原后再用本模块的包装器包一次。
    try {
      if (typeof record.origNormalize === 'function') raw.normalizeModelInfo = record.origNormalize
      if (typeof record.origResolve === 'function') raw.resolveModelInfo = record.origResolve
      if (typeof record.origPrepare === 'function') raw.prepareCall = record.origPrepare
    } catch (cause) {
      log('还原上一个模块实例的包装器失败', cause)
    }
    record = undefined
  }
  if (record === undefined) {
    const origNormalize = raw.normalizeModelInfo
    const origResolve = raw.resolveModelInfo
    const origPrepare = raw.prepareCall
    const normalizeUsable = typeof origNormalize === 'function'
    if (!normalizeUsable && (typeof origResolve !== 'function' || typeof origPrepare !== 'function')) {
      log('llm 服务既没有 normalizeModelInfo，也没有 resolveModelInfo+prepareCall：上下文覆盖未生效（本 DSH 版本不支持）')
      return { release() {}, mode: 'none' }
    }
    const warned = new Set()
    record = {
      raw,
      origNormalize,
      origResolve,
      origPrepare,
      mode: normalizeUsable ? 'normalize' : 'public',
      owner: MODULE_IDENTITY,
      box: { ctx, current: null },
      warnOnce(message, cause) {
        if (warned.has(message)) return
        warned.add(message)
        log(message, cause)
      },
    }
    if (normalizeUsable) {
      raw.normalizeModelInfo = function (registration, model, resolved) {
        return wrapNormalize(record, registration, model, resolved)
      }
    } else {
      raw.resolveModelInfo = function (provider, model, signal) {
        return wrapResolve(record, provider, model, signal)
      }
      raw.prepareCall = function (config, signal, configure) {
        return wrapPrepare(record, config, signal, configure)
      }
    }
    try {
      Object.defineProperty(raw, PATCH, { value: record, enumerable: false, configurable: true })
    } catch (cause) {
      log('补丁标记写入失败（不影响本次生效）', cause)
    }
    log('已在 llm 服务上挂上下文覆盖钩子（补丁点 ' + record.mode + '）')
  }
  record.box = box
  const mine = box
  return {
    mode: record.mode,
    release() {
      if (record.box === mine) mine.current = null
    },
  }
}

/**
 * 同源校验：无 Origin（本机 curl / 同页无头请求）放行，Origin: null 拒绝，其余必须同 host。
 * @param {{ headers: Record<string, any> }} req - 请求。
 * @returns {boolean} 是否放行。
 */
function sameOrigin(req) {
  const origin = req.headers['origin']
  if (typeof origin !== 'string' || origin === '') return true
  if (origin === 'null') return false
  try {
    const parsed = new URL(origin)
    return parsed.host === req.headers['host']
  } catch {
    return false
  }
}

/**
 * 读请求体（上限 1MB）。超限不 destroy：移除 data 监听后 resume 排空，保证 400 能送达。
 * @param {any} req - 请求。
 * @param {number} [limit] - 上限字节数。
 * @returns {Promise<{ ok: true, text: string } | { ok: false, error: string }>} 结果。
 */
function readBody(req, limit = 1 << 20) {
  return new Promise((settle) => {
    const chunks = []
    let size = 0
    let done = false
    const finish = (value) => {
      if (done) return
      done = true
      settle(value)
    }
    req.on('data', (chunk) => {
      if (done) return
      size += chunk.length
      if (size > limit) {
        req.removeAllListeners('data')
        req.resume()
        finish({ ok: false, error: '请求体过大' })
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => finish({ ok: true, text: Buffer.concat(chunks).toString('utf8') }))
    req.on('error', (cause) => finish({ ok: false, error: String(cause && cause.message ? cause.message : cause) }))
  })
}

/**
 * 取查询参数。
 * @param {{ url?: string }} req - 请求。
 * @param {string} key - 参数名。
 * @returns {string} 参数值；缺失为空串。
 */
function queryOf(req, key) {
  try {
    return new URL(req.url ?? '/', 'http://localhost').searchParams.get(key) ?? ''
  } catch {
    return ''
  }
}

/**
 * 写 JSON（原子替换；Windows 上 rename 偶发 EPERM 时换名重试一次）。
 * @param {string} path - 目标文件。
 * @param {unknown} value - 待写值。
 */
function writeJsonAtomic(path, value) {
  mkdirSync(dirname(path), { recursive: true })
  const text = JSON.stringify(value, null, 2)
  const attempt = (suffix) => {
    const tmp = path + '.tmp-' + suffix
    writeFileSync(tmp, text, 'utf8')
    renameSync(tmp, path)
  }
  try {
    attempt(String(process.pid) + '-' + String(Date.now()))
  } catch {
    attempt('retry-' + String(process.pid) + '-' + String(Date.now()))
  }
}

/**
 * 读 JSON；任何异常都退回 fallback（坏文件不阻塞插件）。
 * @param {string} path - 文件。
 * @param {unknown} fallback - 兜底值。
 * @returns {any} 解析结果或兜底值。
 */
function readJson(path, fallback) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return fallback
  }
}

/**
 * 插件入口。
 * @param {any} ctx - cordis 上下文。
 * @param {{ tiers?: unknown }} [config] - bundle 配置（cordis.patch.yml 的 config）。
 */
export function apply(ctx, config) {
  const log = (message, error) => {
    try {
      const logger = ctx.logger ?? console
      const warn = typeof logger.warn === 'function' ? logger.warn.bind(logger) : console.warn.bind(console)
      warn('[dsh-session-context] ' + message, error === undefined ? '' : error)
    } catch {
      /* 记日志失败绝不影响插件 */
    }
  }

  const homeDir = (() => {
    const configured = process.env['DSH_HOME']
    if (typeof configured === 'string' && configured.trim() !== '') return configured.trim()
    return join(homedir(), '.dsh')
  })()
  const dataDir = join(homeDir, 'dsh-session-context')
  const settingsPath = join(dataDir, 'settings.json')
  const sessionsPath = join(dataDir, 'sessions.json')

  const bundleTiers = normalizeTiers(Array.isArray(config && config.tiers) ? config.tiers : DEFAULT_TIERS)

  const loadedSettings = readJson(settingsPath, null)
  const tiers = loadedSettings !== null && Array.isArray(loadedSettings.tiers)
    ? normalizeTiers(loadedSettings.tiers)
    : bundleTiers

  const overrides = new Map()
  const loadedSessions = readJson(sessionsPath, null)
  if (loadedSessions !== null && loadedSessions.overrides !== null && typeof loadedSessions.overrides === 'object') {
    const cutoff = Date.now() - RECORD_TTL_MS
    for (const [key, value] of Object.entries(loadedSessions.overrides)) {
      const checked = normalizeOverrideRecord(value, { allowUnpinned: true })
      if (!checked.ok) continue
      const at = Date.parse(checked.value.at)
      if (Number.isFinite(at) && at < cutoff) continue
      overrides.set(key, checked.value)
    }
  }

  const adapterWindows = new Map()

  const state = {
    ctx,
    tiers,
    overrides,
    patchMode: 'pending',
    persistLater: null,
    stats: { applied: 0, lastApplied: null, lastMiss: null, lastPin: null, hitIndex: new Map() },
  }
  /** fiber 卸下后置真：所有落盘入口据此停写。 */
  let disposed = false

  const persistSettings = () => {
    try {
      writeJsonAtomic(settingsPath, { version: 1, tiers: state.tiers, updatedAt: new Date().toISOString() })
    } catch (cause) {
      log('设置落盘失败（本次仅内存生效）', cause)
    }
  }

  const persistSessions = () => {
    // fiber 卸载后不再写：新 fiber 可能已经用磁盘上的旧值建好内存态，尾写会把它的视图抹掉。
    if (disposed === true) return
    try {
      // 无原型对象：sessionId 若恰好是 __proto__ 也不会被当成原型设置而丢条。
      const plain = Object.create(null)
      for (const [key, value] of state.overrides) plain[key] = value
      writeJsonAtomic(sessionsPath, { version: 1, overrides: plain, updatedAt: new Date().toISOString() })
    } catch (cause) {
      log('会话覆盖落盘失败（本次仅内存生效）', cause)
    }
  }
  // 覆盖判定（llm 补丁内部）在「未定路由被钉死」时要落盘，但那里拿不到这个闭包：挂到 state 上。
  // 钉死发生在模型调用热路径上，所以只标脏、下一拍再写，避免在同步准备阶段做整表原子写。
  let persistTimer = null
  const cancelScheduled = () => {
    if (persistTimer === null) return
    if (typeof clearImmediate === 'function') clearImmediate(persistTimer)
    else clearTimeout(persistTimer)
    persistTimer = null
  }
  state.persistLater = () => {
    if (disposed || persistTimer !== null) return
    const schedule = typeof setImmediate === 'function' ? setImmediate : (fn) => setTimeout(fn, 0)
    persistTimer = schedule(() => {
      persistTimer = null
      if (disposed) return
      persistSessions()
    })
    if (persistTimer !== null && typeof persistTimer.unref === 'function') persistTimer.unref()
  }
  // fiber 卸下时把待写的这一拍撤掉：否则新 fiber 已经从磁盘载入旧值，旧 fiber 的尾写会把它反向抹掉。
  ctx.effect(() => () => {
    disposed = true
    cancelScheduled()
    state.persistLater = null
  }, 'dsh-session-context: pending persistence')

  // ── 补丁：整个插件的核心 ────────────────────────────────────────────────
  const box = { ctx, current: state }
  ctx.effect(() => {
    const patch = installPatch(ctx, box, log)
    state.patchMode = typeof patch.mode === 'string' ? patch.mode : 'unknown'
    return () => {
      state.patchMode = 'uninstalled'
      patch.release()
    }
  }, 'dsh-session-context: llm window patch')

  /**
   * 探测某个路由在适配器里的真实上下文窗口（只读、带缓存与超时）。
   * 用包装器之前抓到的原始 resolveModelInfo，所以探测结果永远是真值而不是覆盖值。
   * @param {string} provider - provider。
   * @param {string} model - model。
   * @returns {Promise<number | null>} 窗口或 null。
   */
  const probeAdapterWindow = async (provider, model) => {
    if (typeof provider !== 'string' || provider === '' || typeof model !== 'string' || model === '') return null
    const key = provider + '::' + model
    const hit = adapterWindows.get(key)
    if (hit !== undefined && Date.now() - hit.at < PROBE_TTL_MS) return hit.window
    const llm = rawOf((() => { try { return ctx.get('llm') } catch { return undefined } })())
    if (llm === null || llm === undefined || typeof llm.resolveModelInfo !== 'function') return null
    let timer
    const timeout = new Promise((settle) => {
      timer = setTimeout(() => { settle(null) }, PROBE_TIMEOUT_MS)
    })
    let window = null
    try {
      const info = await Promise.race([llm.resolveModelInfo(provider, model), timeout])
      const context = info === null || info === undefined ? undefined : info.context
      const value = context === null || context === undefined ? undefined : context.contextWindow
      window = Number.isSafeInteger(value) ? value : null
    } catch {
      window = null
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
    adapterWindows.set(key, { at: Date.now(), window })
    return window
  }

  /**
   * 组装给浏览器的一屏状态。
   * @param {string} sessionId - 会话 id（可为空）。
   * @param {boolean} withAdapter - 是否顺带探测适配器窗口。
   * @param {{ route?: any, warning?: string, allowCold?: boolean }} [options] - route：调用方已经解析好的
   *   会话路由（不传 = 现场解析，null = 明确没有）；warning：给界面显示的一句提示；allowCold：允许冷读。
   * @returns {Promise<any>} 状态载荷。
   */
  const buildState = async (sessionId, withAdapter, options) => {
    const opts = options === null || typeof options !== 'object' ? {} : options
    const record = sessionId === '' ? undefined : state.overrides.get(sessionId)
    let sessionRoute = null
    if (Object.prototype.hasOwnProperty.call(opts, 'route')) {
      sessionRoute = normalizeRoute(opts.route)
    } else if (sessionId !== '') {
      const resolved = await resolveSessionRoute(ctx, sessionId, { allowCold: opts.allowCold === true })
      sessionRoute = resolved.route
    }
    // 自愈：会话路由已知而记录还是「未定路由」时，顺手钉死。
    // 否则一条在 model.current() 读不到的那一刻落下的记录会永远挂在那里（对任何路由都生效）。
    if (sessionRoute !== null && sessionId !== '' && isUnpinned(state.overrides.get(sessionId)) === true) {
      pinRecord(state, sessionId, sessionRoute, new Date().toISOString())
    }
    const current = sessionId === '' ? undefined : state.overrides.get(sessionId)
    const override = current === undefined ? null : { ...current }
    const pinned = override === null || isUnpinned(override) === true
      ? null
      : { provider: override.provider, model: override.model }
    const adapterWindow = withAdapter && pinned !== null
      ? await probeAdapterWindow(pinned.provider, pinned.model)
      : null
    return {
      ok: true,
      sessionId,
      tiers: state.tiers.map((tier) => ({ tokens: tier.tokens, label: tier.label })),
      override,
      route: sessionRoute,
      warning: typeof opts.warning === 'string' ? opts.warning : '',
      adapterWindow,
      patchMode: state.patchMode,
      codeVersion: 6,
      stats: {
        applied: state.stats.applied,
        lastApplied: state.stats.lastApplied,
        lastMiss: state.stats.lastMiss,
        lastPin: state.stats.lastPin,
        hits: [...state.stats.hitIndex].map(([sessionId, value]) => ({ sessionId, ...value })),
      },
      dataDir,
    }
  }

  // ── HTTP 路由（给浏览器半边用）────────────────────────────────────────
  ctx.inject(['webServer'], (scope) => {
    const server = scope.webServer
    if (server === undefined || server === null || typeof server.register !== 'function') {
      log('webServer 不可用：会话上下文菜单行与设置页拿不到数据')
      return
    }
    const register = (path, handler) => {
      scope.effect(() => server.register({
        kind: 'exact',
        path,
        handler: (req, res) => {
          const json = (status, value) => {
            if (res.headersSent) return
            res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
            res.end(JSON.stringify(value))
          }
          Promise.resolve(handler(req, json)).catch((cause) => {
            json(500, { ok: false, error: '路由内部错误：' + String(cause && cause.message ? cause.message : cause) })
          })
        },
      }), 'dsh-session-context: ' + path)
    }

    /**
     * 仅内存的客户端自检回执：浏览器把它看到的计算样式（核心控件 vs 本插件控件）回传到这里，
     * 让「版式是否与核心一致」可以在无 GUI 的情况下被实测核对，而不是靠猜。不落盘、不驻留敏感信息。
     */
    const diagnostics = { reports: [], count: 0, at: '' }

    register('/dsh-session-context/diagnostics', async (req, json) => {
      if (req.method === 'GET') {
        if (!sameOrigin(req)) return json(403, { ok: false, error: '跨源请求被拒绝' })
        return json(200, { ok: true, count: diagnostics.count, at: diagnostics.at, reports: diagnostics.reports })
      }
      if (req.method !== 'POST') return json(405, { ok: false, error: '只支持 GET/POST' })
      if (!sameOrigin(req)) return json(403, { ok: false, error: '跨源请求被拒绝' })
      const body = await readBody(req)
      if (!body.ok) return json(400, { ok: false, error: body.error })
      let parsed
      try {
        parsed = JSON.parse(body.text)
      } catch {
        return json(400, { ok: false, error: '请求体不是合法 JSON' })
      }
      if (parsed === null || typeof parsed !== 'object') return json(400, { ok: false, error: '请求体必须是对象' })
      diagnostics.reports.push(parsed)
      while (diagnostics.reports.length > 20) diagnostics.reports.shift()
      diagnostics.count += 1
      diagnostics.at = new Date().toISOString()
      json(200, { ok: true, count: diagnostics.count })
    })

    register('/dsh-session-context/state', async (req, json) => {
      if (req.method !== 'GET') return json(405, { ok: false, error: '只支持 GET' })
      if (!sameOrigin(req)) return json(403, { ok: false, error: '跨源请求被拒绝' })
      const sessionId = queryOf(req, 'sessionId').trim()
      const withAdapter = queryOf(req, 'adapter') === '1'
      json(200, await buildState(sessionId, withAdapter))
    })

    register('/dsh-session-context/session', async (req, json) => {
      if (req.method !== 'POST') return json(405, { ok: false, error: '只支持 POST' })
      if (!sameOrigin(req)) return json(403, { ok: false, error: '跨源请求被拒绝' })
      const body = await readBody(req)
      if (!body.ok) return json(400, { ok: false, error: body.error })
      let parsed
      try {
        parsed = JSON.parse(body.text)
      } catch {
        return json(400, { ok: false, error: '请求体不是合法 JSON' })
      }
      if (parsed === null || typeof parsed !== 'object') return json(400, { ok: false, error: '请求体必须是对象' })
      const sessionId = typeof parsed.sessionId === 'string' ? parsed.sessionId.trim() : ''
      if (sessionId === '' || sessionId.length > 200) return json(400, { ok: false, error: 'sessionId 非法' })
      const tokens = parsed.tokens === undefined ? parsed.contextWindow : parsed.tokens
      if (tokens === null || tokens === undefined || parsed.op === 'clear') {
        const had = state.overrides.delete(sessionId)
        if (had) persistSessions()
        const resolved = await resolveSessionRoute(ctx, sessionId, { allowCold: false })
        return json(200, await buildState(sessionId, true, { route: resolved.route }))
      }
      const rawProvider = typeof parsed.provider === 'string' ? parsed.provider.trim() : ''
      const rawModel = typeof parsed.model === 'string' ? parsed.model.trim() : ''
      let record
      let warning = ''
      let routeForResponse = null
      if (rawProvider !== '' || rawModel !== '') {
        // 浏览器给得出路由就用浏览器的：那是「用户点击那一刻显示的模型」，语义最准。
        const checked = normalizeOverrideRecord({
          provider: rawProvider,
          model: rawModel,
          contextWindow: tokens,
          label: parsed.label,
        })
        if (!checked.ok) return json(400, { ok: false, error: checked.error })
        record = checked.value
      } else {
        // 浏览器拿不到路由（新会话 / 冷会话 / 页面刚打开时投影还没到）：
        // 由宿主从会话状态解析；解析不出来就落一条「未定路由」记录，等会话自身第一个真实调用钉死。
        const resolved = await resolveSessionRoute(ctx, sessionId, { allowCold: true })
        // 只有 sessionQuery 明确说「没有这个会话」才敢 404；超时/损坏/IO 失败/没有查询服务
        // 都只说明「现在读不到」，不该据此断言会话被删掉，更不该挡住写入。
        if (resolved.reason === 'not-found') {
          return json(404, { ok: false, error: '找不到这个会话：刷新会话列表后重试' })
        }
        const checked = normalizeOverrideRecord({
          provider: resolved.route === null ? '' : resolved.route.provider,
          model: resolved.route === null ? '' : resolved.route.model,
          contextWindow: tokens,
          label: parsed.label,
        }, { allowUnpinned: true })
        if (!checked.ok) return json(400, { ok: false, error: checked.error })
        record = checked.value
        routeForResponse = resolved.route
        if (resolved.route === null) {
          warning = EMPTY_ROUTE_REASONS.indexOf(resolved.reason) >= 0
            ? '这个会话还没有模型记录：已按「未定路由」保存，会话第一次调用模型时钉死到那条路由。'
            : '会话状态暂时读不出来（' + (RESOLVE_REASON_TEXT[resolved.reason] ?? '未知原因') + '）：已按「未定路由」保存。'
        }
      }
      state.overrides.set(sessionId, record)
      persistSessions()
      // 回包里不再顺带探测适配器真值（最多 2.5s）：那是打开菜单时才需要的信息，别拖慢这次点击。
      // route 报「会话眼下的路由」（解析到就给真的），而不是回显刚写进去的记录。
      json(200, await buildState(sessionId, false, { route: routeForResponse ?? record, warning }))
    })

    register('/dsh-session-context/settings', async (req, json) => {
      if (req.method === 'GET') {
        if (!sameOrigin(req)) return json(403, { ok: false, error: '跨源请求被拒绝' })
        return json(200, {
          ok: true,
          tiers: state.tiers,
          bundleTiers,
          defaults: DEFAULT_TIERS.map((value) => ({ tokens: value, label: formatTokens(value) })),
          path: settingsPath,
        })
      }
      if (req.method !== 'POST') return json(405, { ok: false, error: '只支持 GET/POST' })
      if (!sameOrigin(req)) return json(403, { ok: false, error: '跨源请求被拒绝' })
      const body = await readBody(req)
      if (!body.ok) return json(400, { ok: false, error: body.error })
      let parsed
      try {
        parsed = JSON.parse(body.text)
      } catch {
        return json(400, { ok: false, error: '请求体不是合法 JSON' })
      }
      if (parsed === null || typeof parsed !== 'object') return json(400, { ok: false, error: '请求体必须是对象' })
      const next = parsed.op === 'reset'
        ? normalizeTiers(DEFAULT_TIERS)
        : normalizeTiers(Array.isArray(parsed.tiers) ? parsed.tiers : [])
      state.tiers = next
      persistSettings()
      json(200, { ok: true, tiers: state.tiers, path: settingsPath })
    })
  })

  log('已加载：挡位 ' + state.tiers.map((tier) => tier.label).join(' / ') + '，会话覆盖 ' + String(state.overrides.size) + ' 条')
}

/** 供 selftest 直接引用的内部纯函数（不参与运行时契约）。 */
export const __internals = { currentSessionId, installPatch, resolveWindow, sameOrigin, wrapNormalize }
