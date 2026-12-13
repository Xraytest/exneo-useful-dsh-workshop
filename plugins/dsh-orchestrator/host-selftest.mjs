/**
 * host 半边冒烟自测：fake ctx 走完整 apply → 断言工作箱契约路由（status/action/menu）
 * 与浏览器 Settings 页三条路由（settings/sessions/runs）真的挂上并能应答。
 * 2026-11-21 修复的回归防线：此前 apply 时刻 webServer 未就绪导致路由静默不挂
 * （UI 灰、/dsh-orchestrator/* 404），而单测只覆盖纯函数、从未验证挂载链路。
 *
 * 运行：node host-selftest.mjs   （在 dsh-orchestrator 目录，需先 npm run build）
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const home = mkdtempSync(join(tmpdir(), 'orch-smoke-'))
process.env.DSH_HOME = home

const plugin = await import('./lib/index.js')

const routes = new Map()
const tools = new Map()
const logs = []
const events = []
const ctx = {
  logger: { info(){}, warn(){}, error(){} },
  effect(fn) { const d = fn(); return typeof d === 'function' ? d : () => {} },
  on(name) { events.push(String(name)); return () => {} },
  get(key) { return key === 'sessions' ? { get: () => undefined } : undefined },
  webServer: {
    register(route) { routes.set(route.path, route.handler); return () => routes.delete(route.path) },
  },
  tools: {
    register(def, opts) { tools.set(def.name, { def, opts }); return () => tools.delete(def.name) },
  },
}

await plugin.apply(ctx, { dataDir: join(home, 'runs') })

const failures = []
const check = (label, cond) => { console.log((cond ? 'ok   ' : 'FAIL ') + label); if (!cond) failures.push(label) }

// ── 工具注册 ──
// cordis unwrapExports：有 default 导出时具名 inject/Config 会被丢弃（灰行事故根因）
check('模块无 default 导出（loader unwrap 陷阱）', plugin.default === undefined)

// ── system-prompt/assemble 注入（会话级开关门控的委派纪律提示）──
check('assemble 监听器已注册（waterfall 事件）', events.includes('system-prompt/assemble'))
check('注入文本常量导出且包含关键片段', typeof plugin.ORCHESTRATOR_MODE_PROMPT === 'string'
  && plugin.ORCHESTRATOR_MODE_PROMPT.includes('Orchestrator mode 已开启')
  && plugin.ORCHESTRATOR_MODE_PROMPT.includes('orch_run 委派')
  && plugin.ORCHESTRATOR_MODE_PROMPT.includes('wait=background 后用 orch_status 轮询'))
check('注入 section 名常量导出', plugin.ORCHESTRATOR_MODE_SECTION === 'dsh-orchestrator:orchestrator-mode')
check('inject 声明含 webServer', JSON.stringify(plugin.inject).includes('webServer'))
// cordis 属性访问卫兵：subagents/agents 未声明时 orch_run 首调即抛（2026-11-21 报障根因）
check('inject 声明含 subagents', JSON.stringify(plugin.inject).includes('subagents'))
check('inject 声明含 agents', JSON.stringify(plugin.inject).includes('agents'))
check('orch_run 已注册', tools.has('orch_run'))
check('orch_status 已注册', tools.has('orch_status'))
check('orch_cancel 已注册', tools.has('orch_cancel'))
check('orch_run 带 when 门控', typeof tools.get('orch_run')?.opts?.when === 'function')

// ── 路由挂载（本次修复的核心断言）──
check('status 路由已挂载', routes.has('/dsh-orchestrator/status'))
check('action 路由已挂载', routes.has('/dsh-orchestrator/action'))
check('menu 路由已挂载', routes.has('/dsh-orchestrator/menu'))

const call = async (path, method = 'GET', body = null, headers = {}) => {
  const [routePath] = path.split('?')
  const handler = routes.get(routePath)
  if (handler === undefined) throw new Error('no route ' + routePath)
  const req = {
    method,
    url: path,
    headers: { origin: 'http://127.0.0.1:8173', host: '127.0.0.1:8173', ...headers },
    on(event, cb) {
      if (body === null) return
      const text = JSON.stringify(body)
      if (event === 'data') setImmediate(() => cb(Buffer.from(text)))
      if (event === 'end') setImmediate(() => cb())
    },
    destroy() {},
    // readBody 超限路径（红队 F3 修复）需要这两个 IncomingMessage 方法
    removeAllListeners() {},
    resume() {},
  }
  let status = null
  let payload = null
  let ended = false
  const res = {
    headersSent: false,
    writeHead(code) { this.headersSent = true; status = code },
    end(text) { payload = text; ended = true },
  }
  await handler(req, res)
  // 路由 wrapper 是 fire-and-forget：异步 handler 的写出在微任务/setImmediate 之后
  for (let i = 0; i < 100 && !ended; i++) await new Promise((settle) => setTimeout(settle, 2))
  if (!ended) throw new Error('handler did not settle within 200ms: ' + path)
  return { status, payload: payload === null ? null : JSON.parse(payload) }
}

// ── workbench 属主契约：GET /status ──
const st = await call('/dsh-orchestrator/status?sessionId=s1')
check('status 200', st.status === 200)
check('status.running=false（0.2.0 新会话默认关闭）', st.payload?.running === false)
check('status 带 menu 声明', st.payload?.menu?.route === '/dsh-orchestrator/menu')
check('status 带 phase', typeof st.payload?.phase === 'string')

// ── POST /action：拨开（存 true，按会话记住）──
const on = await call('/dsh-orchestrator/action', 'POST', { sessionId: 's1', enabled: true })
check('action 开 200', on.status === 200 && on.payload?.running === true)
const st2 = await call('/dsh-orchestrator/status?sessionId=s1')
check('开后 status.running=true', st2.payload?.running === true)

// ── 再拨关（双向持久化）──
const off = await call('/dsh-orchestrator/action', 'POST', { sessionId: 's1', enabled: false })
check('action 关 200', off.status === 200 && off.payload?.running === false)
const st3 = await call('/dsh-orchestrator/status?sessionId=s1')
check('关后 status.running=false', st3.payload?.running === false)

// ── 新会话仍是默认关 ──
const fresh = await call('/dsh-orchestrator/status?sessionId=brand-new')
check('新会话默认 running=false', fresh.payload?.running === false)

// ── 跨域拒绝 ──
const cross = await call('/dsh-orchestrator/action', 'POST', { sessionId: 's1', enabled: true }, { origin: 'http://evil.example' })
check('跨域 POST 403', cross.status === 403)
// action 端点要求显式布尔：空 body 不再被解读成「开」
const noBool = await call('/dsh-orchestrator/action', 'POST', { sessionId: 's1' })
check('action 缺 enabled 400', noBool.status === 400)

// ── GET /menu：声明式 spec ──
const menu = await call('/dsh-orchestrator/menu?sessionId=s1')
check('menu 200', menu.status === 200)
check('menu 通用件齐全', Array.isArray(menu.payload?.items) && menu.payload.items.length >= 12)
check('menu phase=off（本会话当前关）', menu.payload?.phase === 'off')
// v2：并发 / 等待 / 备选链
const mp = await call('/dsh-orchestrator/menu', 'POST', { sessionId: 's1', op: 'set', id: 'maxParallel', value: '4' })
check('set maxParallel=4 200', mp.status === 200)
const wm = await call('/dsh-orchestrator/menu', 'POST', { sessionId: 's1', op: 'set', id: 'waitMode', value: 'background' })
check('set waitMode=background 200', wm.status === 200)
const badMp = await call('/dsh-orchestrator/menu', 'POST', { sessionId: 's1', op: 'set', id: 'maxParallel', value: '9' })
check('maxParallel 越界 400', badMp.status === 400)
const badRoute = await call('/dsh-orchestrator/menu', 'POST', { sessionId: 's1', op: 'fb-add', fields: { route: 'not-a-route' } })
check('fb-add 非法值 400', badRoute.status === 400)
const badOp = await call('/dsh-orchestrator/menu', 'POST', { sessionId: 's1', op: 'nope' })
check('未知 op 400', badOp.status === 400)

// ── Settings 页三条新路由：挂载 ──
check('settings 路由已挂载', routes.has('/dsh-orchestrator/settings'))
check('sessions 路由已挂载', routes.has('/dsh-orchestrator/sessions'))
check('runs 路由已挂载', routes.has('/dsh-orchestrator/runs'))

// ── GET /settings：effective / stored / bundle / backends ──
const cfg = await call('/dsh-orchestrator/settings')
check('settings GET 200', cfg.status === 200)
check('settings effective.provider=spawn', cfg.payload?.effective?.provider === 'spawn')
check('settings 初始 stored 无键', cfg.payload && Object.keys(cfg.payload.stored ?? {}).length === 0)
check('settings bundle.history=20', cfg.payload?.bundle?.history === 20)
check('settings backends 是数组', Array.isArray(cfg.payload?.backends))
// selftest 直接调 apply({ dataDir })，绕过 schemastery：effective.defaults 来自 DEFAULT_TUNING（3），不是 cordis.patch.yml 的 1
check('settings effective.defaults.maxParallel=3', cfg.payload?.effective?.defaults?.maxParallel === 3)

// ── POST /settings：patch 生效 + 回显 ──
const patched = await call('/dsh-orchestrator/settings', 'POST', { op: 'patch', patch: { history: 5, defaults: { maxParallel: 4 } } })
check('settings patch 200', patched.status === 200 && patched.payload?.ok === true)
check('settings patch stored.history=5', patched.payload?.stored?.history === 5)
check('settings patch stored.defaults.maxParallel=4', patched.payload?.stored?.defaults?.maxParallel === 4)
check('settings patch effective.defaults.maxParallel=4', patched.payload?.effective?.defaults?.maxParallel === 4)
const cfgAfter = await call('/dsh-orchestrator/settings')
check('settings 回读 effective.history=5', cfgAfter.payload?.effective?.history === 5)

// ── POST /settings：非法/未知键拒绝且不落盘 ──
const badPatch = await call('/dsh-orchestrator/settings', 'POST', { op: 'patch', patch: { history: 999 } })
check('settings 非法 patch 400', badPatch.status === 400)
const cfgStill = await call('/dsh-orchestrator/settings')
check('settings 非法后 effective.history 仍 5（未落盘）', cfgStill.payload?.effective?.history === 5)
const unknownKey = await call('/dsh-orchestrator/settings', 'POST', { op: 'patch', patch: { bogus: 1 } })
check('settings 未知键 patch 400', unknownKey.status === 400)

// ── POST /settings：refresh / 未知 op / 跨域 ──
const refreshed = await call('/dsh-orchestrator/settings', 'POST', { op: 'refresh' })
check('settings refresh 200', refreshed.status === 200 && refreshed.payload?.ok === true)
const badSettingsOp = await call('/dsh-orchestrator/settings', 'POST', { op: 'nope' })
check('settings 未知 op 400', badSettingsOp.status === 400)
const crossSettings = await call('/dsh-orchestrator/settings', 'POST', { op: 'refresh' }, { origin: 'http://evil.example' })
check('settings 跨域 POST 403', crossSettings.status === 403)

// ── POST /settings：clear 回到 bundle 默认 ──
const cleared = await call('/dsh-orchestrator/settings', 'POST', { op: 'clear' })
check('settings clear 200', cleared.status === 200 && cleared.payload?.ok === true)
check('settings clear 后 stored 为空对象', cleared.payload && Object.keys(cleared.payload.stored ?? {}).length === 0)
check('settings clear 后 effective.history=20', cleared.payload?.effective?.history === 20)

// 加分项：settings.json 已按 v1 原子落盘
const settingsFile = JSON.parse(readFileSync(join(home, 'dsh-orchestrator', 'settings.json'), 'utf8'))
check('settings.json 落盘 version=1', settingsFile?.version === 1)

// ── GET /sessions：带覆盖的会话列表 ──
const sessionsList = await call('/dsh-orchestrator/sessions')
check('sessions GET 200', sessionsList.status === 200)
const s1Entry = (sessionsList.payload?.sessions ?? []).find((entry) => entry.sessionId === 's1')
check('sessions 列表含 s1 且 enabled=false', !!s1Entry && s1Entry.enabled === false)
check('sessions s1 hasOverride=true', !!s1Entry && s1Entry.hasOverride === true)

// ── POST /sessions：set 多字段 + 回显 ──
const sxSet = await call('/dsh-orchestrator/sessions', 'POST', { sessionId: 'sx', op: 'set', enabled: true, maxParallel: 4, waitMode: 'background' })
check('sessions set 200', sxSet.status === 200 && sxSet.payload?.ok === true)
check('sessions set session.enabled=true', sxSet.payload?.session?.enabled === true)
check('sessions set session.maxParallel=4', sxSet.payload?.session?.maxParallel === 4)
check('sessions set session.waitMode=background', sxSet.payload?.session?.waitMode === 'background')
const sessionsAfterSx = await call('/dsh-orchestrator/sessions')
check('sessions 列表含 sx', (sessionsAfterSx.payload?.sessions ?? []).some((entry) => entry.sessionId === 'sx'))

// ── POST /sessions：换 route 未带 effort → 联动清档位（防 UNSUPPORTED_REASONING_EFFORT）──
const sxEffort = await call('/dsh-orchestrator/sessions', 'POST', { sessionId: 'sx', op: 'set', effort: 'high' })
check('sessions set effort=high 200', sxEffort.status === 200)
const sxRoute = await call('/dsh-orchestrator/sessions', 'POST', { sessionId: 'sx', op: 'set', route: { provider: 'p1', model: 'm1' } })
check('sessions 换 route 200', sxRoute.status === 200 && sxRoute.payload?.ok === true)
check('sessions 换 route 后 reasoningEffort 已清', sxRoute.payload?.session !== undefined && !('reasoningEffort' in sxRoute.payload.session))

// ── POST /sessions：clear ──
const sxClear = await call('/dsh-orchestrator/sessions', 'POST', { sessionId: 'sx', op: 'clear' })
check('sessions clear 200', sxClear.status === 200 && sxClear.payload?.ok === true)
const sessionsNoSx = await call('/dsh-orchestrator/sessions')
check('sessions clear 后列表无 sx', !(sessionsNoSx.payload?.sessions ?? []).some((entry) => entry.sessionId === 'sx'))

// ── POST /sessions：校验拒绝 ──
const badWait = await call('/dsh-orchestrator/sessions', 'POST', { sessionId: 'sx', op: 'set', waitMode: 'nope' })
check('sessions 非法 waitMode 400', badWait.status === 400)
const noSession = await call('/dsh-orchestrator/sessions', 'POST', { op: 'set', enabled: true })
check('sessions 缺 sessionId 400', noSession.status === 400)
const badSessionOp = await call('/dsh-orchestrator/sessions', 'POST', { sessionId: 'sx', op: 'bogus' })
check('sessions 未知 op 400', badSessionOp.status === 400)

// ── GET /runs：live / finished / journal / dataDir / historyLimit ──
const runsList = await call('/dsh-orchestrator/runs')
check('runs GET 200', runsList.status === 200)
check('runs live/finished/journal 均数组', Array.isArray(runsList.payload?.live)
  && Array.isArray(runsList.payload?.finished) && Array.isArray(runsList.payload?.journal))
check('runs dataDir 是字符串', typeof runsList.payload?.dataDir === 'string')
check('runs historyLimit=20', runsList.payload?.historyLimit === 20)

const runsNope = await call('/dsh-orchestrator/runs?runId=nope')
check('runs 未知 runId 404', runsNope.status === 404)

// ── POST /runs：取消（本环境无 live run）──
const cancelAll = await call('/dsh-orchestrator/runs', 'POST', { runId: 'all' })
check('runs cancel all 200', cancelAll.status === 200 && cancelAll.payload?.ok === true)
check('runs cancel all cancelled 为空数组', Array.isArray(cancelAll.payload?.cancelled) && cancelAll.payload.cancelled.length === 0)
const cancelNope = await call('/dsh-orchestrator/runs', 'POST', { runId: 'nope' })
check('runs cancel 未知 runId 404', cancelNope.status === 404)
const cancelMissing = await call('/dsh-orchestrator/runs', 'POST', {})
check('runs 缺 runId 400', cancelMissing.status === 400)

// ── 红队 F1–F4 回归防线 ──
// F1：routing.roles 的 __proto__ 自有键（wire/JSON.parse 语义）必须 400，不得静默走 setter。
// 对象字面量 { __proto__: x } 是设原型，JSON.stringify 序列化不出这个键——必须 JSON.parse 构造。
const protoPatch = JSON.parse('{"routing":{"roles":{"__proto__":{"provider":"p","model":"m"}}}}')
const protoRole = await call('/dsh-orchestrator/settings', 'POST', { op: 'patch', patch: protoPatch })
check('routing.roles.__proto__ 400', protoRole.status === 400 && String(protoRole.payload?.error ?? '').includes('__proto__'))

// F2：route 内未知/拼错键必须 400。
const typoRoute = await call('/dsh-orchestrator/settings', 'POST', { op: 'patch', patch: { routing: { roles: { coder: { provider: 'p', model: 'm', resoningEffort: 'x' } } } } })
check('route 拼错键 400', typoRoute.status === 400)

// F3：超限 body 必须回干净的 400「请求体过大」，而不是 destroy 掉连接。
const huge = await call('/dsh-orchestrator/settings', 'POST', { op: 'patch', patch: { history: 5 }, pad: 'x'.repeat(2 << 20) })
check('超限 body 400 请求体过大', huge.status === 400 && String(huge.payload?.error ?? '').includes('请求体过大'))

// F4：sessions 的 route 子对象未知键必须 400。
const bogusRouteField = await call('/dsh-orchestrator/sessions', 'POST', { sessionId: 'sx', op: 'set', route: { provider: 'p', model: 'm', bogus: 1 } })
check('sessions route 未知键 400', bogusRouteField.status === 400)

// 保留名 sessionId（__proto__ 会打在 doc.sessions 的原型 setter 上）必须 400。
const protoSession = await call('/dsh-orchestrator/sessions', 'POST', { sessionId: '__proto__', op: 'set', enabled: true })
check('sessions 保留名 sessionId 400', protoSession.status === 400)
const ctorSession = await call('/dsh-orchestrator/sessions', 'POST', { sessionId: 'constructor', op: 'set', enabled: true })
check('sessions constructor 400', ctorSession.status === 400)

rmSync(home, { recursive: true, force: true })
console.log(logs.length ? logs.join('\n') : '')
console.log(failures.length === 0 ? 'SELFTEST PASS' : 'SELFTEST FAIL (' + failures.length + ')')
process.exit(failures.length === 0 ? 0 : 1)