import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))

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

// ── 最小 React 垫片 ───────────────────────────────────────────────────
let hookCursor = 0
let slotValues = []
let pendingEffects = []
let pendingCleanup = []
let dirty = false

const React = {
  Fragment: 'fragment',
  createElement(type, props, ...children) {
    const merged = { ...(props === null || props === undefined ? {} : props) }
    if (children.length === 1) merged.children = children[0]
    else if (children.length > 1) merged.children = children
    return { type, props: merged }
  },
  useState(initial) {
    const index = hookCursor
    hookCursor += 1
    if (!(index in slotValues)) slotValues[index] = typeof initial === 'function' ? initial() : initial
    const set = (next) => {
      slotValues[index] = typeof next === 'function' ? next(slotValues[index]) : next
      dirty = true
    }
    return [slotValues[index], set]
  },
  useEffect(fn) { pendingEffects.push(fn) },
  useMemo(fn) { return fn() },
  useCallback(fn) { return fn },
}

function mount(element) {
  if (element === null || element === undefined || typeof element === 'boolean') return null
  if (typeof element === 'string' || typeof element === 'number') return String(element)
  if (Array.isArray(element)) return element.map(mount).filter((child) => child !== null)
  const type = element.type
  const props = element.props
  if (typeof type === 'function') return mount(type(props))
  const name = typeof type === 'string' ? type : String(type)
  return { type: name, props: { ...props, children: mount(props.children) } }
}

function beginMount() {
  hookCursor = 0
  slotValues = []
  pendingEffects = []
  for (const cleanup of pendingCleanup.splice(0)) { if (typeof cleanup === 'function') cleanup() }
}

function renderOnce(Component, props) {
  hookCursor = 0
  pendingEffects = []
  return { tree: mount(Component(props)), effects: pendingEffects.slice() }
}

const wait = () => new Promise((settle) => setTimeout(settle, 25))
const flush = async (limit) => {
  let guard = 0
  while (dirty && guard < 12) {
    dirty = false
    guard += 1
    await wait()
  }
}

async function mountTree(Component, props) {
  beginMount()
  const first = renderOnce(Component, props)
  for (const effect of first.effects) {
    const cleanup = effect()
    if (typeof cleanup === 'function') pendingCleanup.push(cleanup)
  }
  await wait()
  await flush()
  return renderOnce(Component, props).tree
}

async function rerenderTree(Component, props) {
  const next = renderOnce(Component, props).tree
  await wait()
  await flush()
  return renderOnce(Component, props).tree
}

function textOf(node) {
  if (node === null || node === undefined) return ''
  if (typeof node === 'string') return node
  if (Array.isArray(node)) return node.map(textOf).join('')
  return textOf(node.props.children)
}
function findAll(node, predicate, out) {
  const bucket = out === undefined ? [] : out
  if (node === null || node === undefined || typeof node === 'string') return bucket
  if (Array.isArray(node)) {
    for (const child of node) findAll(child, predicate, bucket)
    return bucket
  }
  if (predicate(node)) bucket.push(node)
  findAll(node.props.children, predicate, bucket)
  return bucket
}
const byClass = (tree, name) => findAll(tree, (node) => typeof node.props.className === 'string' && node.props.className.split(' ').indexOf(name) >= 0)
function one(tree, name) {
  const hits = byClass(tree, name)
  if (hits.length !== 1) throw new Error('class=' + name + ' 命中 ' + String(hits.length) + ' 个元素')
  return hits[0]
}

// ── 假 DOM / 假宿主 ───────────────────────────────────────────────────
function makeEl(tagName, className) {
  const el = {
    tagName: String(tagName).toUpperCase(),
    className: className === undefined ? '' : className,
    children: [],
    parentNode: null,
    textContent: '',
    style: {},
    attributes: {},
    setAttribute(key, value) { this.attributes[key] = value },
    getAttribute(key) { return this.attributes[key] === undefined ? null : this.attributes[key] },
    appendChild(child) {
      // 与 DOM 规范一致：已有父节点的子节点是「移动」，不是复制
      if (child.parentNode !== null && typeof child.remove === 'function') child.remove()
      child.parentNode = this
      this.children.push(child)
      return child
    },
    insertBefore(child, reference) {
      if (child !== reference && child.parentNode !== null && typeof child.remove === 'function') child.remove()
      const at = reference === null || reference === undefined ? -1 : this.children.indexOf(reference)
      child.parentNode = this
      if (at < 0) this.children.push(child)
      else this.children.splice(at, 0, child)
      return child
    },
    remove() {
      const parent = this.parentNode
      if (parent === null) return
      const at = parent.children.indexOf(this)
      if (at >= 0) parent.children.splice(at, 1)
      this.parentNode = null
    },
  }
  return el
}

const triggerLabelSpan = makeEl('span', '_probe_triggerLabel')
const triggerEffortSpan = makeEl('span', '_probe_triggerEffort')
const triggerButton = makeEl('button', '_probe_trigger')
triggerButton.appendChild(triggerLabelSpan)
triggerButton.appendChild(triggerEffortSpan)
const modelSlotHost = makeEl('div', '')
modelSlotHost.appendChild(triggerButton)

const styles = []
globalThis.document = {
  createElement(tagName) { return makeEl(tagName, '') },
  querySelector(selector) {
    if (selector === '[data-slot="conversation.input.model"] button') return triggerButton
    if (selector === '[data-slot="conversation.input.model"]') return modelSlotHost
    return null
  },
  querySelectorAll() { return [] },
  head: { appendChild(node) { styles.push(node) } },
  body: {},
  documentElement: {},
}

const calls = []
const host = {
  tiers: [
    { tokens: 200000, label: '200K' },
    { tokens: 500000, label: '500K' },
    { tokens: 1000000, label: '1M' },
  ],
  override: null,
  adapterWindow: 400000,
  route: { provider: 'deepseek', model: 'deepseek-v4' },
  failMatch: null,
}

const stateOf = (sessionId) => ({
  ok: true,
  sessionId,
  tiers: host.tiers,
  override: host.override,
  route: host.route,
  warning: host.warning ?? '',
  adapterWindow: host.adapterWindow,
  patchMode: 'normalize',
  stats: { applied: 0, lastApplied: null, lastMiss: null, hits: [] },
  dataDir: '/tmp/fake',
})

const labelFor = (tokens) => (tokens === null ? null : (host.tiers.find((tier) => tier.tokens === tokens)?.label ?? String(tokens)))

async function fakeFetch(url, init) {
  const method = init !== undefined && init.method !== undefined ? init.method : 'GET'
  const body = init !== undefined && init.body !== undefined ? JSON.parse(init.body) : null
  calls.push({ url, method, body })
  if (host.failMatch !== null && (method + ' ' + url).indexOf(host.failMatch) === 0) {
    host.failMatch = null
    return { ok: false, status: 500, json: async () => ({ ok: false, error: '宿主炸了' }) }
  }
  const ok = (payload) => ({ ok: true, status: 200, json: async () => payload })
  if (url.indexOf('/dsh-session-context/state') === 0) {
    const asked = url.indexOf('sessionId=') >= 0 ? decodeURIComponent(url.split('sessionId=')[1].split('&')[0]) : ''
    return ok(stateOf(asked))
  }
  if (url === '/dsh-session-context/diagnostics') return ok({ ok: true, count: 1 })
  if (url === '/dsh-session-context/session') {
    // 复刻宿主行为：请求体没带 provider/model 时由宿主从会话状态解析（解析不到就留空 = 未定路由）。
    const resolved = body.provider === undefined && body.model === undefined
      ? (host.route === null ? { provider: '', model: '' } : { provider: host.route.provider, model: host.route.model })
      : { provider: body.provider, model: body.model }
    host.override = body.tokens === null
      ? null
      : { provider: resolved.provider, model: resolved.model, contextWindow: body.tokens, label: labelFor(body.tokens), at: new Date().toISOString() }
    return ok(stateOf(body.sessionId))
  }
  if (url === '/dsh-session-context/settings') {
    if (method === 'GET') return ok({ ok: true, tiers: host.tiers, bundleTiers: host.tiers, defaults: host.tiers, path: '/tmp/settings.json' })
    host.tiers = body.op === 'reset'
      ? [{ tokens: 200000, label: '200K' }, { tokens: 500000, label: '500K' }, { tokens: 1000000, label: '1M' }]
      : body.tiers.map((line, index) => ({ tokens: (index + 1) * 128000, label: line }))
    return ok({ ok: true, tiers: host.tiers, path: '/tmp/settings.json' })
  }
  return { ok: false, status: 404, json: async () => ({ ok: false, error: 'no route' }) }
}

// ── 装载 bundle ───────────────────────────────────────────────────────
const registrations = []
const fakeWindow = { __ModuleLoader__: { load(definition) { fakeWindow.__loaded = definition } } }
const source = readFileSync(join(here, 'client.js'), 'utf8')
new Function('window', 'fetch', 'console', source)(fakeWindow, fakeFetch, console)
const definition = fakeWindow.__loaded

console.log('== bundle 契约 ==')
check('__ModuleLoader__ 契约与 id', () => {
  assert.ok(definition !== undefined, '没有调用 __ModuleLoader__.load')
  assert.equal(definition.id, 'dsh-session-context')
})
const requireSeen = []
const moduleExports = definition.factory((spec) => {
  requireSeen.push(spec)
  if (spec === 'react') return React
  throw new Error('unexpected require: ' + spec)
})
check('只 require react', () => { assert.deepEqual(requireSeen, ['react']) })

const fakeSlots = {
  inject(name, setup) { setup() },
  register(options, Component) {
    registrations.push({ options, Component })
    return () => {}
  },
}
const realSetTimeout = globalThis.setTimeout
const effectDisposers = []
globalThis.setTimeout = () => 0
moduleExports.apply({
  slots: fakeSlots,
  get: () => undefined,
  effect(body) {
    const dispose = body()
    const disposer = () => { if (typeof dispose === 'function') dispose() }
    effectDisposers.push(disposer)
    return disposer
  },
})
globalThis.setTimeout = realSetTimeout

const menuEntry = registrations.find((entry) => entry.options.name === 'conversation.input.model.options')
const settingsEntry = registrations.find((entry) => entry.options.name === 'settings.section')
const mirrorEntry = registrations.find((entry) => entry.options.name === 'conversation.input.right')
check('三处注册：菜单格 / 触发按钮镜像 / 设置页', () => {
  assert.equal(registrations.length, 3)
  assert.equal(menuEntry.options.id, 'session-context')
  assert.equal(mirrorEntry.options.id, 'session-context')
  assert.equal(settingsEntry.options.order, 49)
  assert.equal(settingsEntry.options.label(), '会话上下文')
})
check('只注入焦点环样式表（外观全靠内联）', () => {
  assert.equal(styles.length, 1)
  assert.equal(styles[0].attributes['data-plugin'], 'dsh-session-context')
  assert.equal(styles[0].attributes['data-rev'], '10')
  assert.ok(styles[0].textContent.indexOf('focus-visible') >= 0)
  assert.ok(styles[0].textContent.indexOf('font-size') < 0, '样式表不应再承担尺寸')
  assert.ok(styles[0].textContent.indexOf('dsc-chip') < 0, '胶囊样式应已移除')
})

// ── 菜单格 ────────────────────────────────────────────────────────────
const route = { provider: 'deepseek', model: 'deepseek-v4' }
const reports = []
const baseProps = {
  sessionId: 'session-1',
  useProjection: () => ({ lastUsed: { ...route }, next: null }),
  useSession: () => undefined,
  locked: false,
  dismiss: () => {},
  reportFailure: (message) => { reports.push(message) },
}

console.log('')
console.log('== 菜单格（推理强度下面一格）==')
let cell = await mountTree(menuEntry.Component, baseProps)
const cellStyle = one(cell, 'dsc-cell').props.style
check('收起态：一格，尺寸全部内联且与核心 .cell 一致', () => {
  const node = one(cell, 'dsc-cell')
  assert.equal(node.props.role, 'menuitem')
  assert.equal(node.props['aria-expanded'], 'false')
  assert.equal(textOf(one(cell, 'dsc-cell-label')), '会话上下文')
  assert.equal(textOf(one(cell, 'dsc-cell-value')), '跟随模型')
  assert.equal(cellStyle.height, 34)
  assert.equal(cellStyle.padding, '0 8px')
  assert.equal(cellStyle.fontSize, '13px')
  assert.equal(cellStyle.lineHeight, '20px')
  assert.equal(cellStyle.gap, 6)
  assert.equal(cellStyle.borderRadius, 'var(--dsw-radius-md)')
  assert.equal(byClass(cell, 'dsc-option').length, 0, '收起态不应出现挡位行')
})
one(cell, 'dsc-cell').props.onClick()
cell = await rerenderTree(menuEntry.Component, baseProps)
const rows = byClass(cell, 'dsc-option')
check('点一下就地展开，行用核心 .option 语汇', () => {
  assert.equal(one(cell, 'dsc-cell').props['aria-expanded'], 'true')
  assert.deepEqual(rows.map(textOf), ['跟随模型', '200K', '500K', '1M'])
  assert.equal(rows[0].props.role, 'menuitemradio')
  assert.equal(rows[0].props['aria-checked'], 'true')
  assert.equal(rows[2].props['aria-checked'], 'false')
  const style = rows[1].props.style
  assert.equal(style.minHeight, 34)
  assert.equal(style.padding, '5px 7px')
  assert.equal(style.font, undefined, '不要用 font 简写覆盖字号（核心行是 UA 默认 13.3333px）')
  assert.equal(style.fontFamily, 'inherit', '字族跟随应用')
  assert.equal(style.border, 'none')
})
const brush = byClass(cell, 'dsc-option').find((node) => textOf(node) === '500K')
await brush.props.onClick()
await wait()
cell = await rerenderTree(menuEntry.Component, baseProps)
check('选 500K：请求体正确、收起、回填', () => {
  const posted = calls.filter((c) => c.url === '/dsh-session-context/session').pop()
  assert.deepEqual(posted.body, { sessionId: 'session-1', provider: 'deepseek', model: 'deepseek-v4', tokens: 500000 })
  assert.equal(one(cell, 'dsc-cell').props['aria-expanded'], 'false')
  assert.equal(textOf(one(cell, 'dsc-cell-value')), '500K')
  assert.equal(reports.length, 0)
})
route.model = 'deepseek-v4-mini'
const stale = await mountTree(menuEntry.Component, baseProps)
check('换模型后格子里写明覆盖已失效', () => {
  assert.equal(textOf(one(stale, 'dsc-cell-value')), '模型已切换')
})
route.model = 'deepseek-v4'

// ── 路由未知（新会话 / 冷会话 / 页面刚打开）：provider 非法回归 ──────────
console.log('')
console.log('== 路由未知：不再发空 provider ==')
host.override = null
host.route = { provider: 'deepseek', model: 'deepseek-v4' }
const unknownRouteProps = {
  ...baseProps,
  sessionId: 'session-cold-1',
  useProjection: () => ({ lastUsed: null, next: null }),
}
const unknownCell = await mountTree(menuEntry.Component, unknownRouteProps)
check('投影还没有模型记录时，格子显示「跟随模型」', () => {
  assert.equal(textOf(one(unknownCell, 'dsc-cell-value')), '跟随模型')
})
one(unknownCell, 'dsc-cell').props.onClick()
const unknownOpen = await rerenderTree(menuEntry.Component, unknownRouteProps)
const reportsBefore = reports.length
await byClass(unknownOpen, 'dsc-option').find((node) => textOf(node) === '1M').props.onClick()
await wait()
const postedUnknown = calls.filter((c) => c.url === '/dsh-session-context/session').pop()
check('路由未知时不发 provider/model（交给宿主解析），也不报错', () => {
  assert.deepEqual(postedUnknown.body, { sessionId: 'session-cold-1', tokens: 1000000 })
  assert.equal(reports.length, reportsBefore, '不应该出现失败提示')
})
const afterUnknown = await rerenderTree(menuEntry.Component, unknownRouteProps)
check('宿主解析出的 route 让覆盖立刻算「生效」', () => {
  assert.equal(textOf(one(afterUnknown, 'dsc-cell-value')), '1M')
})

// 宿主也解析不出路由（真新会话）：记录落在「未定路由」，界面照常显示。
host.override = null
host.route = null
const unpinnedProps = { ...baseProps, sessionId: 'session-cold-2', useProjection: () => ({ lastUsed: null, next: null }) }
const unpinnedCell = await mountTree(menuEntry.Component, unpinnedProps)
one(unpinnedCell, 'dsc-cell').props.onClick()
const unpinnedOpen = await rerenderTree(menuEntry.Component, unpinnedProps)
await byClass(unpinnedOpen, 'dsc-option').find((node) => textOf(node) === '500K').props.onClick()
await wait()
const unpinnedTree = await rerenderTree(menuEntry.Component, unpinnedProps)
check('未定路由的记录照常显示，并在 tooltip 标注「未定路由」', () => {
  assert.equal(host.override.provider, '')
  assert.equal(host.override.model, '')
  assert.equal(textOf(one(unpinnedTree, 'dsc-cell-value')), '500K')
  assert.ok(one(unpinnedTree, 'dsc-cell').props.title.indexOf('未定路由') >= 0, 'tooltip 应说明路由未定')
})
host.override = null
host.route = { provider: 'deepseek', model: 'deepseek-v4' }
host.warning = ''

// 新会话（blank）：没有 session id，挡位置灰但列表照常显示。
const noSessionProps = { ...baseProps, sessionId: undefined }
const noSessionCell = await mountTree(menuEntry.Component, noSessionProps)
one(noSessionCell, 'dsc-cell').props.onClick()
const noSessionOpen = await rerenderTree(menuEntry.Component, noSessionProps)
check('新会话（无 session id）挡位置灰、列表照常，并写明原因', () => {
  const options = byClass(noSessionOpen, 'dsc-option')
  assert.deepEqual(options.map(textOf), ['跟随模型', '200K', '500K', '1M'])
  assert.ok(options.every((node) => node.props.disabled === true))
  assert.ok(options[1].props.title.indexOf('先在这个会话里发一条消息') >= 0)
})

// ── 触发按钮后缀（Max 右边那一段） ───────────────────────────────────
console.log('')
console.log('== 触发按钮后缀（只在选挡后出现） ==')
const sleep = (ms) => new Promise((settle) => setTimeout(settle, ms))
const suffixNodes = () => triggerButton.children.filter((el) => el.getAttribute('data-dsc-context') !== null)
const paintMirror = async () => {
  await mountTree(mirrorEntry.Component, baseProps)
  await sleep(220)
  await rerenderTree(mirrorEntry.Component, baseProps)
  await sleep(220)
}
const chooseTier = async (label) => {
  const tree = await mountTree(menuEntry.Component, baseProps)
  one(tree, 'dsc-cell').props.onClick()
  const open = await rerenderTree(menuEntry.Component, baseProps)
  await byClass(open, 'dsc-option').find((node) => textOf(node) === label).props.onClick()
  await wait()
}
const mirrorTree = await mountTree(mirrorEntry.Component, baseProps)
check('镜像组件本身不渲染任何元素', () => {
  assert.equal(mirrorTree, null)
})

await chooseTier('跟随模型')
await paintMirror()
check('「跟随模型」时不显示', () => {
  assert.equal(host.override, null)
  assert.equal(suffixNodes().length, 0)
})

await chooseTier('500K')
await paintMirror()
check('限定数值时显示该值，class / 位置与 Max 同源', () => {
  const nodes = suffixNodes()
  assert.equal(nodes.length, 1)
  const node = nodes[0]
  assert.equal(node.textContent, '500K')
  assert.equal(node.className, triggerEffortSpan.className)
  assert.equal(triggerButton.children.indexOf(node), triggerButton.children.indexOf(triggerEffortSpan) + 1)
  assert.equal(node.parentNode, triggerButton)
})
check('点击穿透（pointer-events: none）', () => {
  assert.equal(suffixNodes()[0].style.pointerEvents, 'none')
})

await chooseTier('跟随模型')
await paintMirror()
check('选回「跟随模型」后立刻消失', () => {
  assert.equal(host.override, null)
  assert.equal(suffixNodes().length, 0)
  assert.equal(triggerButton.children.length, 2, '只剩 label + effort')
})
check('重复渲染不堆叠后缀', () => {
  assert.equal(suffixNodes().length, 0)
})

// ── 已钉死 + 路由未知：别把「不知道」说成「已切换」 ──────────────────
console.log('')
console.log('== 路由未知但记录仍在（冷会话 / 页面刚打开）==')
host.override = { provider: 'deepseek', model: 'deepseek-v4', contextWindow: 1000000, label: '1M', at: new Date().toISOString() }
host.route = null
const staleProps = { ...baseProps, sessionId: 'session-cold-3', useProjection: () => ({ lastUsed: null, next: null }) }
const staleCell = await mountTree(menuEntry.Component, staleProps)
check('格子显示记录值，不误报「模型已切换」', () => {
  assert.equal(textOf(one(staleCell, 'dsc-cell-value')), '1M')
  const title = one(staleCell, 'dsc-cell').props.title
  assert.ok(title.indexOf('模型已切换') < 0)
  assert.ok(title.indexOf('拿不到这个会话的模型路由') >= 0, 'tooltip 应说明路由暂不可知：' + title)
})
await mountTree(mirrorEntry.Component, staleProps)
await sleep(240)
check('同一态下输入栏后缀仍在（不替用户抹掉）', () => {
  assert.equal(suffixNodes().length, 1)
  assert.equal(suffixNodes()[0].textContent, '1M')
})

// 路由已知但对不上：这才是真的「模型已切换」，后缀必须消失。
host.route = { provider: 'deepseek', model: 'deepseek-v4' }
const trulyStaleProps = {
  ...baseProps,
  sessionId: 'session-cold-4',
  useProjection: () => ({ lastUsed: { provider: 'deepseek', model: 'deepseek-v4-mini' }, next: { provider: 'deepseek', model: 'deepseek-v4-mini' } }),
}
const trulyStale = await mountTree(menuEntry.Component, trulyStaleProps)
check('路由已知且对不上时仍然写「模型已切换」', () => {
  assert.equal(textOf(one(trulyStale, 'dsc-cell-value')), '模型已切换')
})
await mountTree(mirrorEntry.Component, { ...trulyStaleProps, sessionId: 'session-cold-5' })
await sleep(240)
check('真失效时输入栏后缀消失', () => {
  assert.equal(suffixNodes().length, 0)
})

// 未定路由 + 路由已知：仍然算生效（wildcard 的语义），随后被宿主钉死。
host.override = { provider: '', model: '', contextWindow: 200000, label: '200K', at: new Date().toISOString() }
host.route = { provider: 'deepseek', model: 'deepseek-v4' }
const wildcardCell = await mountTree(menuEntry.Component, { ...baseProps, sessionId: 'session-cold-6' })
check('未定路由记录在路由已知时也算生效（wildcard）', () => {
  assert.equal(textOf(one(wildcardCell, 'dsc-cell-value')), '200K')
})

// 保存后宿主回 warning（未定路由 / 读不出来）：菜单不收起，原因写在挡位下面。
host.override = null
host.warning = '这个会话还没有模型记录：已按「未定路由」保存，会话第一次调用模型时钉死到那条路由。'
const noticeProps = { ...baseProps, sessionId: 'session-cold-7' }
const noticeCell = await mountTree(menuEntry.Component, noticeProps)
one(noticeCell, 'dsc-cell').props.onClick()
const noticeOpen = await rerenderTree(menuEntry.Component, noticeProps)
await byClass(noticeOpen, 'dsc-option').find((node) => textOf(node) === '1M').props.onClick()
await wait()
const noticeTree = await rerenderTree(menuEntry.Component, noticeProps)
check('带 warning 的保存不静默：菜单保持展开并在挡位下面写明原因', () => {
  assert.equal(one(noticeTree, 'dsc-cell').props['aria-expanded'], 'true')
  const notes = byClass(noticeTree, 'dsc-note')
  assert.equal(notes.length, 1, '应有一行提示')
  assert.ok(textOf(notes[0]).indexOf('未定路由') >= 0, '提示要说明还没绑定路由')
  assert.ok(one(noticeTree, 'dsc-cell').props.title.indexOf('未定路由') >= 0, 'tooltip 也要留住这句')
})
host.warning = ''
host.override = null
host.route = { provider: 'deepseek', model: 'deepseek-v4' }

// ── 失败路径与锁定 ────────────────────────────────────────────────────
console.log('')
console.log('== 失败路径 / 锁定 ==')
const setFromMenu = await mountTree(menuEntry.Component, baseProps)
one(setFromMenu, 'dsc-cell').props.onClick()
const setExpanded = await rerenderTree(menuEntry.Component, baseProps)
await byClass(setExpanded, 'dsc-option').find((node) => textOf(node) === '500K').props.onClick()
await wait()
host.failMatch = 'POST /dsh-session-context/session'
const failTree = await mountTree(menuEntry.Component, baseProps)
one(failTree, 'dsc-cell').props.onClick()
const failExpanded = await rerenderTree(menuEntry.Component, baseProps)
await byClass(failExpanded, 'dsc-option').find((node) => textOf(node) === '1M').props.onClick()
await wait()
check('失败走 reportFailure 且不改状态', () => {
  assert.equal(reports.length, 1)
  assert.ok(reports[0].indexOf('宿主炸了') >= 0)
  assert.equal(host.override.label, '500K')
})
host.override = null
const lockedCell = await mountTree(menuEntry.Component, { ...baseProps, locked: true })
check('locked 时格子禁用', () => {
  assert.equal(one(lockedCell, 'dsc-cell').props.disabled, true)
})

// ── 设置页 ────────────────────────────────────────────────────────────
console.log('')
console.log('== 设置页 ==')
host.tiers = [{ tokens: 200000, label: '200K' }, { tokens: 500000, label: '500K' }, { tokens: 1000000, label: '1M' }]
const page = await mountTree(settingsEntry.Component, { close: () => {} })
const textarea = findAll(page, (node) => node.type === 'textarea')[0]
check('读出挡位并填进文本框', () => {
  assert.ok(textarea !== undefined, '没有 textarea')
  assert.equal(textarea.props.value, '200K\n500K\n1M')
  assert.ok(textOf(page).indexOf('档位') >= 0 || textOf(page).indexOf('挡位') >= 0)
})
textarea.props.onChange({ target: { value: '128K\n\n 1M \n256000' } })
const typed = await rerenderTree(settingsEntry.Component, { close: () => {} })
const saveButton = byClass(typed, 'dsc-btn').find((node) => textOf(node) === '保存')
await saveButton.props.onClick()
await wait()
check('保存按行切分、去空、去空格', () => {
  const posted = calls.filter((c) => c.url === '/dsh-session-context/settings' && c.method === 'POST').pop()
  assert.deepEqual(posted.body, { tiers: ['128K', '1M', '256000'] })
})
const resetPage = await mountTree(settingsEntry.Component, { close: () => {} })
const resetButton = byClass(resetPage, 'dsc-btn').find((node) => textOf(node) === '恢复默认（200K / 500K / 1M）')
await resetButton.props.onClick()
await wait()
check('恢复默认发 op=reset', () => {
  const posted = calls.filter((c) => c.url === '/dsh-session-context/settings' && c.method === 'POST').pop()
  assert.deepEqual(posted.body, { op: 'reset' })
})
host.failMatch = 'GET /dsh-session-context/settings'
const failPage = await mountTree(settingsEntry.Component, { close: () => {} })
check('读取失败给出重试', () => {
  assert.ok(textOf(failPage).indexOf('读取失败') >= 0)
  assert.ok(byClass(failPage, 'dsc-btn').map(textOf).indexOf('重试') >= 0)
})

for (const disposer of effectDisposers) {
  try { disposer() } catch (cause) { console.log('  cleanup failed: ' + String(cause && cause.message)) }
}

console.log('')
console.log(String(passed) + ' passed, ' + String(failures.length) + ' failed')
process.exit(failures.length > 0 ? 1 : 0)
