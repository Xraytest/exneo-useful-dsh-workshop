/**
 * dsh-session-context —— 纯逻辑层（无宿主依赖，可被 selftest.mjs 直接 import）。
 *
 * 这里只放三件事，且全部是纯函数：挡位归一化、挡位显示名、会话覆盖的路由匹配。
 * 宿主半边（index.js）负责挂 llm 补丁与 HTTP 路由；客户端半边（client.js）只
 * 认这里的显示名规则（同一套格式化在两边重复实现一次，保持零依赖）。
 *
 * @module dsh-session-context/logic
 */

/** 出厂挡位：200K / 500K / 1M。 */
export const DEFAULT_TIERS = Object.freeze([200000, 500000, 1000000])

/** 允许挡位数量的上限（挡位是菜单里的一行按钮，多了放不下）。 */
export const MAX_TIERS = 12

/** 单挡位下限：低于 1K 的「上下文长度」没有意义，只会立刻触发压缩。 */
export const MIN_TOKENS = 1000

/** 单挡位上限：100M。超过它基本是手抖多点了个 0。 */
export const MAX_TOKENS = 100000000

/**
 * 把 token 数格式化成挡位显示名（200000 → '200K'，1000000 → '1M'，1500000 → '1.5M'）。
 * @param {number} tokens - 正整数 token 数。
 * @returns {string} 显示名；无法整除千位时原样输出数字。
 */
export function formatTokens(tokens) {
  const value = Number(tokens)
  if (!Number.isFinite(value) || value <= 0) return String(tokens)
  if (value >= 1000000 && value % 100000 === 0) return `${value / 1000000}M`
  if (value % 1000 === 0) return `${value / 1000}K`
  return String(value)
}

/**
 * 解析用户输入的挡位值。接受 200000、"200000"、"200K"、"1M"、"1.5M"、
 * "1_000_000" 这几种写法（大小写、下划线、空格都不敏感）。
 * @param {unknown} raw - 输入值。
 * @returns {number | null} 解析后的 token 数；无法解析返回 null。
 */
export function parseTokens(raw) {
  if (typeof raw === 'number') return Number.isSafeInteger(raw) && raw > 0 ? raw : null
  if (typeof raw !== 'string') return null
  const text = raw.trim().replace(/[_,\s]/g, '')
  if (text === '') return null
  const match = /^([0-9]+(?:\.[0-9]+)?)([kKmM]?)$/.exec(text)
  if (match === null) return null
  const base = Number(match[1])
  if (!Number.isFinite(base) || base <= 0) return null
  const unit = match[2].toLowerCase()
  const scale = unit === 'm' ? 1000000 : unit === 'k' ? 1000 : 1
  const value = Math.round(base * scale)
  return Number.isSafeInteger(value) && value > 0 ? value : null
}

/**
 * 归一化挡位输入为 [{ tokens, label }]，去重（按 tokens）、升序、截断到上限。
 * 输入项接受：数字、字符串、{ tokens, label }、{ tokens }、{ k } 别名。
 * 非法项被丢弃；一项都不剩时回落到出厂三挡。
 * @param {unknown} input - 任意挡位数组。
 * @returns {{ tokens: number, label: string }[]} 归一化结果（新数组）。
 */
export function normalizeTiers(input) {
  const list = Array.isArray(input) ? input : []
  const seen = new Set()
  const out = []
  for (const item of list) {
    let tokens = null
    let label = ''
    if (item !== null && typeof item === 'object') {
      tokens = parseTokens(item.tokens ?? item.k ?? item.value)
      label = typeof item.label === 'string' ? item.label.trim() : ''
    } else {
      tokens = parseTokens(item)
    }
    if (tokens === null || tokens < MIN_TOKENS || tokens > MAX_TOKENS || seen.has(tokens)) continue
    seen.add(tokens)
    out.push({ tokens, label: label !== '' ? label.slice(0, 24) : formatTokens(tokens) })
  }
  out.sort((a, b) => a.tokens - b.tokens)
  const trimmed = out.slice(0, MAX_TIERS)
  return trimmed.length > 0
    ? trimmed
    : DEFAULT_TIERS.map(tokens => ({ tokens, label: formatTokens(tokens) }))
}

/**
 * 校验并归一化一条模型路由：provider 与 model 都必须是非空字符串且不超长。
 * @param {unknown} value - 形如 { provider, model } 的对象。
 * @returns {{ provider: string, model: string } | null} 归一化路由；不合法返回 null。
 */
export function normalizeRoute(value) {
  if (value === null || typeof value !== 'object') return null
  const provider = typeof value.provider === 'string' ? value.provider.trim() : ''
  const model = typeof value.model === 'string' ? value.model.trim() : ''
  if (provider === '' || provider.length > 200) return null
  if (model === '' || model.length > 400) return null
  return { provider, model }
}

/**
 * 从 modelSelection 投影的客户端视图（{ lastUsed, next }）取当前路由。
 * 视图里的 next 已经是 pending ?? lastUsed，两者都为空说明这个会话还没有任何模型记录。
 * @param {unknown} view - 投影视图。
 * @returns {{ provider: string, model: string } | null} 路由；没有返回 null。
 */
export function routeOfSelection(view) {
  if (view === null || typeof view !== 'object') return null
  const candidate = view.next !== null && view.next !== undefined ? view.next : view.lastUsed
  return normalizeRoute(candidate)
}

/**
 * 记录是否「未定路由」：会话里还没有任何模型记录时允许先落一条 wildcard，
 * 等第一个真实模型调用命中时再钉死 provider/model。
 * @param {{ provider?: string, model?: string } | null | undefined} record - 覆盖记录。
 * @returns {boolean} 是否未定路由。
 */
export function isUnpinned(record) {
  return record !== null && record !== undefined
    && typeof record === 'object'
    && (record.provider === undefined || record.provider === '')
    && (record.model === undefined || record.model === '')
}

/**
 * 会话覆盖是否命中本次调用。这是「只对当前会话的当前模型生效」的唯一判定点：
 *   1. 必须有发起会话（拿不到会话 id 一律不命中，fail-closed）；
 *   2. 会话 id 必须与记录精确相等（子代理会话是另一个 id，因此天然不继承）；
 *   3. provider 与 model 必须与记录精确相等（用户切了模型就失效）；
 *      例外：未定路由的记录（空 provider/model）对本次调用的任何路由都命中一次，
 *      由宿主在命中时钉死真实路由，之后回到第 3 条。
 * @param {Map<string, { provider?: string, model?: string, contextWindow?: number }> | undefined} overrides - 会话覆盖表。
 * @param {string | undefined} sessionId - 发起本次调用的会话 id。
 * @param {string} provider - 本次调用的 provider。
 * @param {string} model - 本次调用的 model id。
 * @returns {number | null} 要覆写的 contextWindow；不命中返回 null。
 */
export function matchOverride(overrides, sessionId, provider, model) {
  if (overrides === undefined || overrides === null) return null
  if (typeof sessionId !== 'string' || sessionId === '') return null
  const record = overrides.get(sessionId)
  if (record === undefined || record === null) return null
  if (isUnpinned(record) !== true && (record.provider !== provider || record.model !== model)) return null
  const window = record.contextWindow
  if (!Number.isSafeInteger(window) || window < MIN_TOKENS || window > MAX_TOKENS) return null
  return window
}

/**
 * 校验一份会话覆盖记录的形状。
 * @param {unknown} record - 待校验记录。
 * @param {{ allowUnpinned?: boolean }} [options] - allowUnpinned：允许 provider/model 同时为空
 *   （会话还没有任何模型记录时先落一条 wildcard，命中时再钉死路由）。
 * @returns {{ ok: true, value: { provider: string, model: string, contextWindow: number, tokens: number, label: string, at: string } } | { ok: false, error: string }} 结果。
 */
export function normalizeOverrideRecord(record, options) {
  if (record === null || typeof record !== 'object') return { ok: false, error: '覆盖记录必须是对象' }
  const allowUnpinned = options !== null && typeof options === 'object' && options.allowUnpinned === true
  const provider = typeof record.provider === 'string' ? record.provider.trim() : ''
  const model = typeof record.model === 'string' ? record.model.trim() : ''
  const unpinned = provider === '' && model === ''
  if (unpinned === false) {
    if (provider === '' || provider.length > 200) return { ok: false, error: 'provider 非法' }
    if (model === '' || model.length > 400) return { ok: false, error: 'model 非法' }
  } else if (allowUnpinned !== true) {
    return { ok: false, error: 'provider 非法' }
  }
  const contextWindow = parseTokens(record.contextWindow ?? record.tokens)
  if (contextWindow === null || contextWindow < MIN_TOKENS || contextWindow > MAX_TOKENS) {
    return { ok: false, error: `contextWindow 必须是 ${MIN_TOKENS}..${MAX_TOKENS} 之间的整数` }
  }
  const label = typeof record.label === 'string' && record.label.trim() !== ''
    ? record.label.trim().slice(0, 24)
    : formatTokens(contextWindow)
  const at = typeof record.at === 'string' && record.at !== '' ? record.at : new Date().toISOString()
  return { ok: true, value: { provider, model, contextWindow, tokens: contextWindow, label, at } }
}
