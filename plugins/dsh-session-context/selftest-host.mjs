/**
 * 宿主半边自测（零依赖，node selftest-host.mjs）。
 *
 * 覆盖：纯逻辑、llm 补丁（normalizeModelInfo 单点 / 双公共方法回退）、会话+模型精确匹配、
 * 子代理不继承、request 路径的冻结对象、三条 HTTP 路由、同源校验、落盘与重启后恢复、
 * HMR 二次 apply 不叠加包装。
 *
 * 不启动 DSH：假 ctx / 假 llm（复刻 LlmRuntime 的收敛结构）/ 假 webServer / 假 agents。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'

import {
  DEFAULT_TIERS,
  formatTokens,
  isUnpinned,
  matchOverride,
  normalizeOverrideRecord,
  normalizeRoute,
  normalizeTiers,
  parseTokens,
  routeOfSelection,
} from './logic.js'
import { apply, __internals } from './index.js'

const ORIGINAL = Symbol.for('cordis.original')
const PATCH = Symbol.for('dsh-session-context/patch')

let passed = 0
const failures = []
function check(name, fn) {
  try {
    fn()
    passed += 1
    console.log('  ok   ' + name)
  } catch (cause) {
    failures.push({ name, cause })
    console.log('  FAIL ' + name + ' -> ' + (cause && cause.message ? cause.message : String(cause)))
  }
}
async function checkAsync(name, fn) {
  try {
    await fn()
    passed += 1
    console.log('  ok   ' + name)
  } catch (cause) {
    failures.push({ name, cause })
    console.log('  FAIL ' + name + ' -> ' + (cause && cause.message ? cause.message : String(cause)))
  }
}

/** 复刻 LlmRuntime：resolveModelInfo 与 prepareCall 都收敛到 normalizeModelInfo。 */
class FakeLlm {
  constructor(windows, options) {
    this.windows = windows
    this.withNormalize = options === undefined || options.withNormalize !== false
    this.calls = 0
    this.windowOf = (provider, model) => {
      const group = this.windows[provider]
      const value = group === undefined ? undefined : group[model]
      return Number.isSafeInteger(value) ? value : 12000
    }
  }

  resolvedFor(provider, model) {
    return { provider, id: model, name: model, context: { contextWindow: this.windowOf(provider, model) } }
  }

  normalizeModelInfo(registration, model, resolved) {
    this.calls += 1
    return { provider: resolved.provider, id: resolved.id, name: resolved.name, context: { contextWindow: resolved.context.contextWindow } }
  }

  async resolveModelInfo(provider, model) {
    const registration = { provider: { id: provider } }
    const resolved = this.resolvedFor(provider, model)
    if (this.withNormalize) return this.normalizeModelInfo(registration, model, resolved)
    return this.normalizeModelInfo.call({ windows: this.windows }, registration, model, resolved)
  }

  async prepareCall(config) {
    const registration = { provider: { id: config.provider } }
    const resolved = this.resolvedFor(config.provider, config.model)
    const info = this.withNormalize
      ? this.normalizeModelInfo(registration, config.model, resolved)
      : this.normalizeModelInfo.call({ windows: this.windows }, registration, config.model, resolved)
    return Object.freeze({
      config,
      context: info.context === undefined ? undefined : Object.freeze({ ...info.context }),
      stream() { return null },
    })
  }
}

/** 把假 llm 包成 ctx.get('llm') 的形态：带 cordis.original 穿透符号。 */
function traceableOf(raw) {
  const proxy = { [ORIGINAL]: raw }
  return proxy
}

function makeAgents() {
  const agents = {
    current: undefined,
    currentInitiator() { return this.current },
  }
  return agents
}

function makeServer() {
  const routes = new Map()
  return {
    routes,
    register(route) {
      if (routes.has(route.path)) throw new Error('duplicate route ' + route.path)
      routes.set(route.path, route.handler)
      return () => { routes.delete(route.path) }
    },
  }
}

/**
 * 假的「会话世界」：同时提供 agents.get / sessions.get / sessionProjections.snapshot /
 * sessionQuery.inspectSession 四个来源，用来逐条验证宿主侧路由解析的分支。
 * @returns {any} 世界句柄。
 */
function makeWorld() {
  const sessions = new Map()
  const loaded = new Set()
  const views = new Map()
  const agents = new Map()
  let failNext = null
  const world = {
    initiator: undefined,
    agents: {
      currentInitiator() { return world.initiator },
      get(id) { return agents.get(id) },
    },
    sessions: {
      get(id) { return loaded.has(id) ? sessions.get(id) : undefined },
    },
    sessionProjections: {
      snapshot(session) {
        const view = views.get(session.id)
        return {
          asOfSeq: 0,
          values: { modelSelection: view === undefined ? { lastUsed: null, next: null } : view },
        }
      },
    },
    sessionQuery: {
      async inspectSession(id, read) {
        const session = sessions.get(id)
        if (session === undefined) {
          const error = new Error('session "' + id + '" not found')
          error.code = 'SESSION_QUERY_SESSION_NOT_FOUND'
          throw error
        }
        if (failNext !== null) {
          const error = new Error('probe failure: ' + failNext)
          error.code = failNext
          failNext = null
          throw error
        }
        return read(session)
      },
    },
    open(id, options) {
      sessions.set(id, { id })
      if (options === undefined || options.loaded !== false) loaded.add(id)
    },
    setView(id, view) { views.set(id, view) },
    setAgent(id, selection) { agents.set(id, { model: { current: () => selection } }) },
    failCold(code) { failNext = code },
  }
  return world
}

function makeCtx(deps) {
  const warnings = []
  const disposers = []
  const ctx = {
    logger: { warn(...args) { warnings.push(args.map(String).join(' ')) } },
    get(name) {
      if (name === 'llm') return deps.llm
      if (name === 'agents') return deps.agents
      if (name === 'sessions') return deps.sessions
      if (name === 'sessionProjections') return deps.sessionProjections
      if (name === 'sessionQuery') return deps.sessionQuery
      if (name === 'agentDefaultModel') return deps.agentDefaultModel
      return undefined
    },
    effect(fn) {
      const dispose = fn()
      const run = () => { if (typeof dispose === 'function') dispose() }
      disposers.push(run)
      return run
    },
    disposeAll() {
      while (disposers.length > 0) {
        const run = disposers.pop()
        if (typeof run === 'function') run()
      }
    },
    inject(names, callback) {
      if (!Array.isArray(names) || !names.includes('webServer')) return
      if (deps.webServer === undefined) return
      const scope = Object.create(ctx)
      scope.webServer = deps.webServer
      callback(scope)
    },
    warnings,
  }
  return ctx
}

function makeRes() {
  const out = { status: 0, body: '' }
  const res = {
    headersSent: false,
    writeHead(status) { out.status = status; this.headersSent = true },
    end(text) { out.body = out.body + (text === undefined ? '' : String(text)) },
  }
  return { res, out }
}

async function call(server, method, path, options) {
  const opts = options === undefined ? {} : options
  const handler = server.routes.get(path)
  if (handler === undefined) throw new Error('route not mounted: ' + path)
  const req = Readable.from(opts.body === undefined ? [] : [Buffer.from(opts.body, 'utf8')])
  req.method = method
  req.url = path + (opts.query === undefined ? '' : '?' + opts.query)
  req.headers = opts.headers === undefined ? { host: '127.0.0.1:3115' } : opts.headers
  const { res, out } = makeRes()
  await new Promise((settle) => {
    req.on('end', () => { setTimeout(settle, 0) })
    handler(req, res)
    setTimeout(settle, 120)
  })
  return { status: out.status, payload: out.body === '' ? null : JSON.parse(out.body) }
}

const tempHome = mkdtempSync(join(tmpdir(), 'dsh-session-context-'))
process.env.DSH_HOME = tempHome

console.log('== logic ==')
check('formatTokens', () => {
  assert.equal(formatTokens(200000), '200K')
  assert.equal(formatTokens(1000000), '1M')
  assert.equal(formatTokens(1500000), '1.5M')
  assert.equal(formatTokens(1234), '1234')
  assert.deepEqual([...DEFAULT_TIERS], [200000, 500000, 1000000])
})
check('parseTokens', () => {
  assert.equal(parseTokens('200K'), 200000)
  assert.equal(parseTokens('1m'), 1000000)
  assert.equal(parseTokens('1.5M'), 1500000)
  assert.equal(parseTokens(' 256_000 '), 256000)
  assert.equal(parseTokens('200000'), 200000)
  assert.equal(parseTokens('abc'), null)
  assert.equal(parseTokens('0'), null)
  assert.equal(parseTokens(-5), null)
})
check('normalizeTiers 去重/升序/丢弃非法/回落默认', () => {
  assert.deepEqual(normalizeTiers(['200K', '1M', '256000', '1M', 'nope']).map(t => t.tokens), [200000, 256000, 1000000])
  assert.deepEqual(normalizeTiers([]).map(t => t.tokens), [200000, 500000, 1000000])
  assert.deepEqual(normalizeTiers(null).map(t => t.tokens), [200000, 500000, 1000000])
  assert.deepEqual(normalizeTiers([{ tokens: 4000, label: '小' }]), [{ tokens: 4000, label: '小' }])
  assert.equal(normalizeTiers(['500'])[0].tokens, 200000)
})
check('matchOverride 精确匹配', () => {
  const map = new Map([['S1', { provider: 'p', model: 'm', contextWindow: 500000 }]])
  assert.equal(matchOverride(map, 'S1', 'p', 'm'), 500000)
  assert.equal(matchOverride(map, 'S2', 'p', 'm'), null)
  assert.equal(matchOverride(map, 'S1', 'p', 'm2'), null)
  assert.equal(matchOverride(map, 'S1', 'other', 'm'), null)
  assert.equal(matchOverride(map, undefined, 'p', 'm'), null)
  assert.equal(matchOverride(undefined, 'S1', 'p', 'm'), null)
})
check('normalizeOverrideRecord', () => {
  assert.equal(normalizeOverrideRecord({ provider: 'p', model: 'm', contextWindow: '500K' }).value.contextWindow, 500000)
  assert.equal(normalizeOverrideRecord({ provider: '', model: 'm', contextWindow: 1 }).ok, false)
  assert.equal(normalizeOverrideRecord({ provider: 'p', model: 'm', contextWindow: 0 }).ok, false)
  assert.equal(normalizeOverrideRecord(null).ok, false)
})
check('normalizeRoute / routeOfSelection / isUnpinned', () => {
  assert.deepEqual(normalizeRoute({ provider: ' p ', model: ' m ' }), { provider: 'p', model: 'm' })
  assert.equal(normalizeRoute({ provider: '', model: 'm' }), null)
  assert.equal(normalizeRoute({ provider: 'p', model: '' }), null)
  assert.equal(normalizeRoute(null), null)
  assert.deepEqual(routeOfSelection({ lastUsed: { provider: 'a', model: 'b' }, next: null }), { provider: 'a', model: 'b' })
  assert.deepEqual(routeOfSelection({ lastUsed: null, next: { provider: 'a', model: 'c' } }), { provider: 'a', model: 'c' })
  assert.equal(routeOfSelection({ lastUsed: null, next: null }), null)
  assert.equal(routeOfSelection(undefined), null)
  assert.equal(isUnpinned({ provider: '', model: '' }), true)
  assert.equal(isUnpinned({ provider: 'p', model: '' }), false)
  assert.equal(isUnpinned(null), false)
})
check('matchOverride：未定路由对任意路由命中一次，且不跨会话', () => {
  const map = new Map([['S2', { provider: '', model: '', contextWindow: 300000 }]])
  assert.equal(matchOverride(map, 'S2', 'any', 'route'), 300000)
  assert.equal(matchOverride(map, 'S3', 'any', 'route'), null)
})
check('normalizeOverrideRecord：allowUnpinned 才收空路由', () => {
  const unpinned = normalizeOverrideRecord({ provider: '', model: '', contextWindow: 100000 }, { allowUnpinned: true })
  assert.equal(unpinned.ok, true)
  assert.equal(unpinned.value.provider, '')
  assert.equal(unpinned.value.label, '100K')
  assert.equal(normalizeOverrideRecord({ provider: '', model: '', contextWindow: 100000 }).ok, false)
  assert.equal(normalizeOverrideRecord({ provider: '', model: 'm', contextWindow: 100000 }, { allowUnpinned: true }).ok, false)
})

const llm = new FakeLlm({ p: { m: 600000 }, q: { m: 100000 } })
const agents = makeAgents()
const server = makeServer()
const ctx = makeCtx({ llm: traceableOf(llm), agents, webServer: server })
apply(ctx, { tiers: ['200K', '500K', '1M'] })

console.log('== 补丁安装 ==')
await checkAsync('单点补丁（normalizeModelInfo）已装上，路由已挂', async () => {
  assert.equal(typeof llm.normalizeModelInfo, 'function')
  assert.ok(llm[PATCH] !== undefined, 'marker 缺失')
  assert.equal(server.routes.size, 4)
  assert.ok(server.routes.has('/dsh-session-context/diagnostics'), '自检路由缺失')
  const state = await call(server, 'GET', '/dsh-session-context/state', { query: 'sessionId=S1' })
  assert.equal(state.status, 200)
  assert.equal(state.payload.patchMode, 'normalize')
})
await checkAsync('无发起会话时不覆盖', async () => {
  agents.current = undefined
  const info = await llm.resolveModelInfo('p', 'm')
  assert.equal(info.context.contextWindow, 600000)
})
await checkAsync('POST /session 写入覆盖', async () => {
  const result = await call(server, 'POST', '/dsh-session-context/session', {
    body: JSON.stringify({ sessionId: 'S1', provider: 'p', model: 'm', tokens: 200000 }),
  })
  assert.equal(result.status, 200)
  assert.equal(result.payload.override.contextWindow, 200000)
  assert.equal(result.payload.override.label, '200K')
})
await checkAsync('本会话 + 本模型：resolveModelInfo 与 prepareCall 都被覆写', async () => {
  agents.current = { id: 'S1' }
  const info = await llm.resolveModelInfo('p', 'm')
  assert.equal(info.context.contextWindow, 200000)
  assert.equal(info.name, 'm', '其它字段必须透传')
  const prepared = await llm.prepareCall({ provider: 'p', model: 'm' })
  assert.equal(prepared.context.contextWindow, 200000)
  assert.ok(Object.isFrozen(prepared), 'PreparedLlmCall 必须仍然冻结')
  assert.ok(Object.isFrozen(prepared.context), 'context 必须仍然冻结')
})
await checkAsync('子代理会话（不同 sessionId）不受影响', async () => {
  agents.current = { id: 'subagent-of-S1' }
  const info = await llm.resolveModelInfo('p', 'm')
  assert.equal(info.context.contextWindow, 600000)
  const prepared = await llm.prepareCall({ provider: 'p', model: 'm' })
  assert.equal(prepared.context.contextWindow, 600000)
})
await checkAsync('切到别的模型后旧覆盖失效', async () => {
  agents.current = { id: 'S1' }
  const info = await llm.resolveModelInfo('q', 'm')
  assert.equal(info.context.contextWindow, 100000)
})
await checkAsync('属性访问路径（追踪代理）同样命中', async () => {
  agents.current = { id: 'S1' }
  const viaProxy = traceableOf(llm)
  const info = await viaProxy[ORIGINAL].resolveModelInfo('p', 'm')
  assert.equal(info.context.contextWindow, 200000)
})
await checkAsync('GET /state 记账与适配器真值', async () => {
  // 真实 DSH 里探测跑在 HTTP 处理器上下文中，AsyncLocalStorage 没有 initiator；
  // 这里的假 agents 没有 ALS，所以手动摘掉 initiator 以复刻同一语义。
  const saved = agents.current
  agents.current = undefined
  let state
  try {
    state = await call(server, 'GET', '/dsh-session-context/state', { query: 'sessionId=S1&adapter=1' })
  } finally {
    agents.current = saved
  }
  assert.equal(state.payload.override.provider, 'p')
  assert.equal(state.payload.adapterWindow, 600000, 'adapterWindow 必须是适配器真值')
  assert.ok(state.payload.stats.applied > 0)
  assert.equal(state.payload.stats.lastApplied.sessionId, 'S1')
  assert.deepEqual(state.payload.tiers.map(t => t.label), ['200K', '500K', '1M'])
})
await checkAsync('清除覆盖', async () => {
  agents.current = { id: 'S1' }
  const cleared = await call(server, 'POST', '/dsh-session-context/session', {
    body: JSON.stringify({ sessionId: 'S1', op: 'clear' }),
  })
  assert.equal(cleared.payload.override, null)
  const info = await llm.resolveModelInfo('p', 'm')
  assert.equal(info.context.contextWindow, 600000)
})
await checkAsync('同源校验', async () => {
  const bad = await call(server, 'POST', '/dsh-session-context/session', {
    headers: { host: '127.0.0.1:3115', origin: 'http://evil.example' },
    body: JSON.stringify({ sessionId: 'S1', provider: 'p', model: 'm', tokens: 200000 }),
  })
  assert.equal(bad.status, 403)
  const nullOrigin = await call(server, 'POST', '/dsh-session-context/session', {
    headers: { host: '127.0.0.1:3115', origin: 'null' },
    body: JSON.stringify({ sessionId: 'S1', provider: 'p', model: 'm', tokens: 200000 }),
  })
  assert.equal(nullOrigin.status, 403)
  const good = await call(server, 'POST', '/dsh-session-context/session', {
    headers: { host: '127.0.0.1:3115', origin: 'http://127.0.0.1:3115' },
    body: JSON.stringify({ sessionId: 'S1', provider: 'p', model: 'm', tokens: 200000 }),
  })
  assert.equal(good.status, 200)
})
await checkAsync('非法挡位/非法请求体一律 400 且不落盘', async () => {
  const notJson = await call(server, 'POST', '/dsh-session-context/settings', { body: 'not json' })
  assert.equal(notJson.status, 400)
  const method = await call(server, 'DELETE', '/dsh-session-context/settings')
  assert.equal(method.status, 405)
  const badOverride = await call(server, 'POST', '/dsh-session-context/session', {
    body: JSON.stringify({ sessionId: '', provider: 'p', model: 'm', tokens: 200000 }),
  })
  assert.equal(badOverride.status, 400)
  const badTokens = await call(server, 'POST', '/dsh-session-context/session', {
    body: JSON.stringify({ sessionId: 'S9', provider: 'p', model: 'm', tokens: 5 }),
  })
  assert.equal(badTokens.status, 400)
})
await checkAsync('设置页挡位读写与落盘', async () => {
  const before = await call(server, 'GET', '/dsh-session-context/settings')
  assert.deepEqual(before.payload.tiers.map(t => t.label), ['200K', '500K', '1M'])
  assert.deepEqual(before.payload.bundleTiers.map(t => t.tokens), [200000, 500000, 1000000])
  const saved = await call(server, 'POST', '/dsh-session-context/settings', {
    body: JSON.stringify({ tiers: ['128K', '1M', '256000', 'garbage', '1M'] }),
  })
  assert.equal(saved.status, 200)
  assert.deepEqual(saved.payload.tiers.map(t => t.label), ['128K', '256K', '1M'])
  const file = join(tempHome, 'dsh-session-context', 'settings.json')
  assert.ok(existsSync(file), 'settings.json 未写入')
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).tiers.map(t => t.tokens), [128000, 256000, 1000000])
  const sessionsFile = join(tempHome, 'dsh-session-context', 'sessions.json')
  assert.ok(existsSync(sessionsFile), 'sessions.json 未写入')
  const reset = await call(server, 'POST', '/dsh-session-context/settings', { body: JSON.stringify({ op: 'reset' }) })
  assert.deepEqual(reset.payload.tiers.map(t => t.tokens), [200000, 500000, 1000000])
})
await checkAsync('二次 apply（模拟 HMR）不叠加包装，且新 fiber 接管', async () => {
  const wrappedOnce = llm.normalizeModelInfo
  const agents2 = makeAgents()
  const server2 = makeServer()
  const ctx2 = makeCtx({ llm: traceableOf(llm), agents: agents2, webServer: server2 })
  apply(ctx2, { tiers: ['200K'] })
  assert.equal(llm.normalizeModelInfo, wrappedOnce, 'normalizeModelInfo 被重复包装了')
  agents2.current = { id: 'S1' }
  const state = await call(server2, 'GET', '/dsh-session-context/state', { query: 'sessionId=S1&adapter=1' })
  assert.equal(state.payload.patchMode, 'normalize')
  await call(server2, 'POST', '/dsh-session-context/session', {
    body: JSON.stringify({ sessionId: 'S1', provider: 'p', model: 'm', tokens: 500000 }),
  })
  assert.equal((await llm.resolveModelInfo('p', 'm')).context.contextWindow, 500000)
  ctx2.disposeAll()
  assert.equal((await llm.resolveModelInfo('p', 'm')).context.contextWindow, 600000, '卸载后应回到适配器真值')
  ctx.disposeAll()
})

await checkAsync('旧模块实例的包装器被还原并重装（HMR 换代码后钩子逻辑能更新）', async () => {
  const reloadLlm = new FakeLlm({ p: { m: 600000 } })
  const agentsA = makeAgents()
  const serverA = makeServer()
  const ctxA = makeCtx({ llm: traceableOf(reloadLlm), agents: agentsA, webServer: serverA })
  apply(ctxA, { tiers: ['200K', '500K', '1M'] })
  const firstWrapper = reloadLlm.normalizeModelInfo
  // 伪装成「包装器由另一个模块实例装上的」：清掉 owner 与 codeVersion 证据，再 apply 一次
  reloadLlm[PATCH].owner = {}
  const serverB = makeServer()
  const ctxB = makeCtx({ llm: traceableOf(reloadLlm), agents: agentsA, webServer: serverB })
  apply(ctxB, { tiers: ['200K', '500K', '1M'] })
  assert.notEqual(reloadLlm.normalizeModelInfo, firstWrapper, '仍然沿用旧包装器')
  await call(serverB, 'POST', '/dsh-session-context/session', {
    body: JSON.stringify({ sessionId: 'S1', provider: 'p', model: 'm', tokens: 500000 }),
  })
  agentsA.current = { id: 'S1' }
  assert.equal((await reloadLlm.resolveModelInfo('p', 'm')).context.contextWindow, 500000)
  agentsA.current = { id: 'other' }
  assert.equal((await reloadLlm.resolveModelInfo('p', 'm')).context.contextWindow, 600000)
  ctxB.disposeAll()
  ctxA.disposeAll()
})

console.log('== 回退路径 ==')
await checkAsync('没有 normalizeModelInfo 时退到公共双方法', async () => {
  const plain = {
    async resolveModelInfo(provider, model) {
      return { provider, id: model, name: model, context: { contextWindow: 300000 } }
    },
    async prepareCall(config) {
      return Object.freeze({ config, context: Object.freeze({ contextWindow: 300000 }), stream() { return null } })
    },
  }
  const agents3 = makeAgents()
  const server3 = makeServer()
  const ctx3 = makeCtx({ llm: traceableOf(plain), agents: agents3, webServer: server3 })
  apply(ctx3, { tiers: ['1M'] })
  const state = await call(server3, 'GET', '/dsh-session-context/state', { query: 'sessionId=Z' })
  assert.equal(state.payload.patchMode, 'public')
  await call(server3, 'POST', '/dsh-session-context/session', {
    body: JSON.stringify({ sessionId: 'Z', provider: 'z', model: 'm', tokens: 1000000 }),
  })
  agents3.current = { id: 'Z' }
  assert.equal((await plain.resolveModelInfo('z', 'm')).context.contextWindow, 1000000)
  assert.equal((await plain.prepareCall({ provider: 'z', model: 'm' })).context.contextWindow, 1000000)
  agents3.current = { id: 'other' }
  assert.equal((await plain.resolveModelInfo('z', 'm')).context.contextWindow, 300000)
  ctx3.disposeAll()
})
await checkAsync('llm 缺方法时 mode=none 且不炸', async () => {
  const broken = {}
  const agents4 = makeAgents()
  const ctx4 = makeCtx({ llm: traceableOf(broken), agents: agents4, webServer: makeServer() })
  apply(ctx4, {})
  assert.equal(Object.keys(broken).length, 0, '缺方法时不应往服务上写东西')
  assert.ok(ctx4.warnings.some(line => line.indexOf('不支持') >= 0), '应当留下明确告警')
  ctx4.disposeAll()
})
await checkAsync('重启后从磁盘恢复挡位与会话覆盖', async () => {
  const llm5 = new FakeLlm({ p: { m: 600000 } })
  const agents5 = makeAgents()
  const server5 = makeServer()
  const ctx5 = makeCtx({ llm: traceableOf(llm5), agents: agents5, webServer: server5 })
  apply(ctx5, { tiers: ['200K', '500K', '1M'] })
  const settings = await call(server5, 'GET', '/dsh-session-context/settings')
  assert.deepEqual(settings.payload.tiers.map(t => t.tokens), [200000, 500000, 1000000], 'reset 后的设置应被读回')
  await call(server5, 'POST', '/dsh-session-context/session', {
    body: JSON.stringify({ sessionId: 'S1', provider: 'p', model: 'm', tokens: 200000 }),
  })
  ctx5.disposeAll()
  const llm6 = new FakeLlm({ p: { m: 600000 } })
  const agents6 = makeAgents()
  const ctx6 = makeCtx({ llm: traceableOf(llm6), agents: agents6, webServer: makeServer() })
  apply(ctx6, { tiers: ['200K', '500K', '1M'] })
  agents6.current = { id: 'S1' }
  assert.equal((await llm6.resolveModelInfo('p', 'm')).context.contextWindow, 200000, '覆盖记录未从磁盘恢复')
  ctx6.disposeAll()
})

console.log('== 会话路由解析（「provider 非法」回归）==')
const world = makeWorld()
const llmW = new FakeLlm({ p: { m: 600000 }, q: { m: 100000 } })
const serverW = makeServer()
const ctxW = makeCtx({
  llm: traceableOf(llmW),
  agents: world.agents,
  sessions: world.sessions,
  sessionProjections: world.sessionProjections,
  sessionQuery: world.sessionQuery,
  webServer: serverW,
})
apply(ctxW, { tiers: ['200K', '500K', '1M'] })

await checkAsync('无 provider/model：用实时 Agent 的路由补齐（不再 400）', async () => {
  world.open('W1')
  world.setAgent('W1', { provider: 'p', model: 'm' })
  const posted = await call(serverW, 'POST', '/dsh-session-context/session', {
    body: JSON.stringify({ sessionId: 'W1', tokens: 200000 }),
  })
  assert.equal(posted.status, 200)
  assert.equal(posted.payload.override.provider, 'p')
  assert.equal(posted.payload.override.model, 'm')
  assert.deepEqual(posted.payload.route, { provider: 'p', model: 'm' })
  world.initiator = { id: 'W1' }
  assert.equal((await llmW.resolveModelInfo('p', 'm')).context.contextWindow, 200000)
  world.initiator = undefined
})

await checkAsync('无 provider/model：没有 Agent 时用已载入 Session 的投影补齐', async () => {
  world.open('W2')
  world.setView('W2', { lastUsed: { provider: 'q', model: 'm' }, next: { provider: 'q', model: 'm' } })
  const posted = await call(serverW, 'POST', '/dsh-session-context/session', {
    body: JSON.stringify({ sessionId: 'W2', tokens: 500000 }),
  })
  assert.equal(posted.status, 200)
  assert.deepEqual(posted.payload.route, { provider: 'q', model: 'm' })
  world.initiator = { id: 'W2' }
  assert.equal((await llmW.resolveModelInfo('q', 'm')).context.contextWindow, 500000)
  world.initiator = undefined
})

await checkAsync('无 provider/model：冷会话走 sessionQuery 准备后再解析', async () => {
  world.open('W3', { loaded: false })
  world.setView('W3', { lastUsed: { provider: 'p', model: 'm' }, next: { provider: 'p', model: 'm' } })
  const posted = await call(serverW, 'POST', '/dsh-session-context/session', {
    body: JSON.stringify({ sessionId: 'W3', tokens: 1000000 }),
  })
  assert.equal(posted.status, 200)
  assert.deepEqual(posted.payload.route, { provider: 'p', model: 'm' })
})

await checkAsync('会话根本不存在：404 + 明确文案（不是「provider 非法」）', async () => {
  const missing = await call(serverW, 'POST', '/dsh-session-context/session', {
    body: JSON.stringify({ sessionId: 'W-ghost', tokens: 200000 }),
  })
  assert.equal(missing.status, 404)
  assert.ok(missing.payload.error.indexOf('provider') < 0, '仍然是老文案：' + missing.payload.error)
  assert.ok(missing.payload.error.indexOf('会话') >= 0, '文案应说明是会话问题')
})

await checkAsync('会话读不出来（超时/损坏/IO）不再谎称「已删除」：落未定路由 + 警告', async () => {
  world.open('W4b', { loaded: false })
  world.failCold('SESSION_QUERY_ABORTED')
  const posted = await call(serverW, 'POST', '/dsh-session-context/session', {
    body: JSON.stringify({ sessionId: 'W4b', tokens: 200000 }),
  })
  assert.equal(posted.status, 200, '读不到会话不等于会话不存在，不该 404')
  assert.equal(posted.payload.override.provider, '')
  assert.ok(posted.payload.warning.indexOf('未定路由') >= 0, '要告诉用户记录暂未绑定路由：' + posted.payload.warning)
  assert.ok(posted.payload.warning.indexOf('超时') >= 0, '要带上具体原因')
  const cleared = await call(serverW, 'POST', '/dsh-session-context/session', {
    body: JSON.stringify({ sessionId: 'W4b', op: 'clear' }),
  })
  assert.equal(cleared.payload.override, null)
})

await checkAsync('老客户端仍发 provider:""/model:"" 时按「没给路由」处理（兼容缓存旧 bundle）', async () => {
  const posted = await call(serverW, 'POST', '/dsh-session-context/session', {
    body: JSON.stringify({ sessionId: 'W1', provider: '', model: '', tokens: 500000 }),
  })
  assert.equal(posted.status, 200)
  assert.deepEqual(posted.payload.route, { provider: 'p', model: 'm' })
  const cleared = await call(serverW, 'POST', '/dsh-session-context/session', {
    body: JSON.stringify({ sessionId: 'W1', op: 'clear' }),
  })
  assert.equal(cleared.payload.override, null)
})

await checkAsync('半条路由（只给 provider 或 model）仍然 400，且文案指向缺的那一半', async () => {
  const half = await call(serverW, 'POST', '/dsh-session-context/session', {
    body: JSON.stringify({ sessionId: 'W1', provider: 'p', model: '', tokens: 200000 }),
  })
  assert.equal(half.status, 400)
  assert.equal(half.payload.error, 'model 非法')
})

await checkAsync('会话还没有模型记录：落未定路由，会话自身首个真实调用后钉死', async () => {
  world.open('W4', { loaded: false })
  const fresh = await call(serverW, 'POST', '/dsh-session-context/session', {
    body: JSON.stringify({ sessionId: 'W4', tokens: 300000 }),
  })
  assert.equal(fresh.status, 200)
  assert.equal(fresh.payload.override.provider, '')
  assert.equal(fresh.payload.override.model, '')
  assert.equal(fresh.payload.route, null)
  world.setAgent('W4', { provider: 'q', model: 'm' })
  world.initiator = { id: 'W4' }
  assert.equal((await llmW.resolveModelInfo('q', 'm')).context.contextWindow, 300000, '未定路由应对首个真实调用生效')
  const after = await call(serverW, 'GET', '/dsh-session-context/state', { query: 'sessionId=W4' })
  assert.equal(after.payload.override.provider, 'q', '命中后应钉死到真实路由')
  assert.equal(after.payload.override.model, 'm')
  assert.equal((await llmW.resolveModelInfo('p', 'm')).context.contextWindow, 600000, '钉死后换模型就不再生效')
  const sessionsFile = join(tempHome, 'dsh-session-context', 'sessions.json')
  await new Promise((settle) => setTimeout(settle, 30))
  const stored = JSON.parse(readFileSync(sessionsFile, 'utf8')).overrides.W4
  assert.equal(stored.provider, 'q', '钉死应落盘（异步一拍）')
  world.initiator = undefined
})

await checkAsync('辅助调用（别的模型）既不套用也不钉死', async () => {
  world.open('W6', { loaded: false })
  await call(serverW, 'POST', '/dsh-session-context/session', {
    body: JSON.stringify({ sessionId: 'W6', tokens: 400000 }),
  })
  world.setAgent('W6', { provider: 'q', model: 'm' })
  world.initiator = { id: 'W6' }
  // 标题/翻译类辅助调用用另一个模型：不该被灌入本会话的挡位，也不能抢走钉死权。
  assert.equal((await llmW.resolveModelInfo('p', 'm')).context.contextWindow, 600000, '辅助调用不许套用会话挡位')
  // 临时摘掉 agent，避免 GET /state 的自愈掩盖「辅助调用有没有钉死」这件事。
  world.setAgent('W6', undefined)
  let state = await call(serverW, 'GET', '/dsh-session-context/state', { query: 'sessionId=W6' })
  assert.equal(state.payload.override.provider, '', '辅助调用不该钉死记录')
  world.setAgent('W6', { provider: 'q', model: 'm' })
  // 会话自身的调用才套用并钉死。
  assert.equal((await llmW.resolveModelInfo('q', 'm')).context.contextWindow, 400000)
  state = await call(serverW, 'GET', '/dsh-session-context/state', { query: 'sessionId=W6' })
  assert.equal(state.payload.override.provider, 'q')
  world.initiator = undefined
})

await checkAsync('读不到的三种原因各自给出对应文案', async () => {
  world.open('W7', { loaded: false })
  world.failCold('SESSION_QUERY_CORRUPT_SESSION')
  let res = await call(serverW, 'POST', '/dsh-session-context/session', {
    body: JSON.stringify({ sessionId: 'W7', tokens: 200000 }),
  })
  assert.equal(res.status, 200)
  assert.ok(res.payload.warning.indexOf('损坏') >= 0, '损坏要走「损坏」文案：' + res.payload.warning)
  world.failCold('SESSION_QUERY_PERSISTENCE_FAILED')
  res = await call(serverW, 'POST', '/dsh-session-context/session', {
    body: JSON.stringify({ sessionId: 'W7', tokens: 200000 }),
  })
  assert.ok(res.payload.warning.indexOf('读取失败') >= 0, 'IO 失败要走「读取失败」文案：' + res.payload.warning)
  // 组合里根本没有 sessionQuery：也算「读不出来」，不是「没有这个会话」。
  const bareServer = makeServer()
  const ctxBare = makeCtx({ llm: traceableOf(new FakeLlm({ p: { m: 600000 } })), agents: makeAgents(), webServer: bareServer })
  apply(ctxBare, { tiers: ['200K'] })
  const res2 = await call(bareServer, 'POST', '/dsh-session-context/session', {
    body: JSON.stringify({ sessionId: 'W9', tokens: 200000 }),
  })
  assert.equal(res2.status, 200)
  assert.equal(res2.payload.override.provider, '')
  assert.ok(res2.payload.warning.indexOf('没有会话查询服务') >= 0, '缺服务要单独说：' + res2.payload.warning)
  ctxBare.disposeAll()
  const cleared = await call(serverW, 'POST', '/dsh-session-context/session', {
    body: JSON.stringify({ sessionId: 'W7', op: 'clear' }),
  })
  assert.equal(cleared.payload.override, null)
})

await checkAsync('Agent 存在但读不出路由：wildcard 生效但永不钉死（不留错钉）', async () => {
  world.open('W8')
  world.setAgent('W8', undefined)
  const posted = await call(serverW, 'POST', '/dsh-session-context/session', {
    body: JSON.stringify({ sessionId: 'W8', tokens: 200000 }),
  })
  // agent 存在但 current() 返回 undefined → 宿主解析为「没有路由」，落未定路由
  assert.equal(posted.payload.override.provider, '')
  world.initiator = { id: 'W8' }
  assert.equal((await llmW.resolveModelInfo('q', 'm')).context.contextWindow, 200000, '读不出会话路由时仍按 wildcard 生效')
  const state = await call(serverW, 'GET', '/dsh-session-context/state', { query: 'sessionId=W8' })
  assert.equal(state.payload.override.provider, '', '读不出会话自身路由时不许钉死')
  world.initiator = undefined
})

await checkAsync('钉死只标脏（同步不写盘），fiber 卸载后尾写被取消', async () => {
  const sessionsFile = join(tempHome, 'dsh-session-context', 'sessions.json')
  const world4 = makeWorld()
  world4.open('U1', { loaded: false })
  const llm4 = new FakeLlm({ q: { m: 100000 } })
  const server4 = makeServer()
  const ctx4 = makeCtx({
    llm: traceableOf(llm4),
    agents: world4.agents,
    sessions: world4.sessions,
    sessionProjections: world4.sessionProjections,
    sessionQuery: world4.sessionQuery,
    webServer: server4,
  })
  apply(ctx4, { tiers: ['200K'] })
  await call(server4, 'POST', '/dsh-session-context/session', {
    body: JSON.stringify({ sessionId: 'U1', tokens: 300000 }),
  })
  assert.equal(JSON.parse(readFileSync(sessionsFile, 'utf8')).overrides.U1.provider, '', '前置：磁盘上是未定路由')
  world4.setAgent('U1', { provider: 'q', model: 'm' })
  world4.initiator = { id: 'U1' }
  assert.equal((await llm4.resolveModelInfo('q', 'm')).context.contextWindow, 300000)
  assert.equal(JSON.parse(readFileSync(sessionsFile, 'utf8')).overrides.U1.provider, '', '同步阶段不该写盘')
  ctx4.disposeAll()
  await new Promise((settle) => setTimeout(settle, 60))
  assert.equal(JSON.parse(readFileSync(sessionsFile, 'utf8')).overrides.U1.provider, '', '卸载后尾写必须被取消')
})

await checkAsync('/state 自愈：会话路由已知时把未定路由记录钉死', async () => {
  const sessionsFile = join(tempHome, 'dsh-session-context', 'sessions.json')
  const world5 = makeWorld()
  world5.open('U1')
  world5.setAgent('U1', { provider: 'q', model: 'm' })
  const llm5 = new FakeLlm({ q: { m: 100000 } })
  const server5 = makeServer()
  const ctx5 = makeCtx({
    llm: traceableOf(llm5),
    agents: world5.agents,
    sessions: world5.sessions,
    sessionProjections: world5.sessionProjections,
    sessionQuery: world5.sessionQuery,
    webServer: server5,
  })
  apply(ctx5, { tiers: ['200K'] })
  const state = await call(server5, 'GET', '/dsh-session-context/state', { query: 'sessionId=U1' })
  assert.equal(state.payload.override.provider, 'q', 'GET /state 应顺手钉死')
  await new Promise((settle) => setTimeout(settle, 60))
  assert.equal(JSON.parse(readFileSync(sessionsFile, 'utf8')).overrides.U1.provider, 'q', '自愈结果应落盘')
  ctx5.disposeAll()
})

await checkAsync('命中刷新 at（节流 12h），常用记录不会被 30 天 TTL 清掉', async () => {
  const sessionsFile = join(tempHome, 'dsh-session-context', 'sessions.json')
  const threeDaysAgo = new Date(Date.now() - 3 * 24 * 3600 * 1000).toISOString()
  const doc = JSON.parse(readFileSync(sessionsFile, 'utf8'))
  doc.overrides.T1 = { provider: 'q', model: 'm', contextWindow: 500000, tokens: 500000, label: '500K', at: threeDaysAgo }
  writeFileSync(sessionsFile, JSON.stringify(doc, null, 2))
  const world6 = makeWorld()
  world6.open('T1')
  world6.setAgent('T1', { provider: 'q', model: 'm' })
  const llm6 = new FakeLlm({ q: { m: 100000 } })
  const ctx6 = makeCtx({
    llm: traceableOf(llm6),
    agents: world6.agents,
    sessions: world6.sessions,
    sessionProjections: world6.sessionProjections,
    sessionQuery: world6.sessionQuery,
    webServer: makeServer(),
  })
  apply(ctx6, { tiers: ['200K'] })
  world6.initiator = { id: 'T1' }
  assert.equal((await llm6.resolveModelInfo('q', 'm')).context.contextWindow, 500000)
  await new Promise((settle) => setTimeout(settle, 60))
  const touched = JSON.parse(readFileSync(sessionsFile, 'utf8')).overrides.T1.at
  assert.ok(Date.parse(touched) > Date.parse(threeDaysAgo) + 1000, 'at 应被刷成使用时刻')
  assert.equal((await llm6.resolveModelInfo('q', 'm')).context.contextWindow, 500000)
  await new Promise((settle) => setTimeout(settle, 60))
  assert.equal(JSON.parse(readFileSync(sessionsFile, 'utf8')).overrides.T1.at, touched, '12h 内不该反复写盘')
  ctx6.disposeAll()
})

await checkAsync('GET /state 顺带返回解析出的 route', async () => {
  const state = await call(serverW, 'GET', '/dsh-session-context/state', { query: 'sessionId=W1' })
  assert.deepEqual(state.payload.route, { provider: 'p', model: 'm' })
  const blank = await call(serverW, 'GET', '/dsh-session-context/state', { query: 'sessionId=' })
  assert.equal(blank.status, 200)
  assert.deepEqual(blank.payload.tiers.map(t => t.label), ['200K', '500K', '1M'])
  assert.equal(blank.payload.route, null)
})

await checkAsync('未定路由记录重启后仍能恢复', async () => {
  world.open('W5')
  const fresh = await call(serverW, 'POST', '/dsh-session-context/session', {
    body: JSON.stringify({ sessionId: 'W5', tokens: 500000 }),
  })
  assert.equal(fresh.payload.override.provider, '')
  ctxW.disposeAll()
  const world2 = makeWorld()
  const llmW2 = new FakeLlm({ p: { m: 600000 } })
  const ctxW2 = makeCtx({
    llm: traceableOf(llmW2),
    agents: world2.agents,
    sessions: world2.sessions,
    sessionProjections: world2.sessionProjections,
    sessionQuery: world2.sessionQuery,
    webServer: makeServer(),
  })
  apply(ctxW2, { tiers: ['200K', '500K', '1M'] })
  world2.initiator = { id: 'W5' }
  assert.equal((await llmW2.resolveModelInfo('p', 'm')).context.contextWindow, 500000, '未定路由记录未从磁盘恢复')
  ctxW2.disposeAll()
})

try {
  rmSync(tempHome, { recursive: true, force: true })
} catch {
  /* 清理失败不影响结论 */
}

console.log('')
console.log(String(passed) + ' passed, ' + String(failures.length) + ' failed')
if (failures.length > 0) process.exitCode = 1
