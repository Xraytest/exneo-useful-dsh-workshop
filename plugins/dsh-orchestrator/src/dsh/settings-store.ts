/**
 * Global orchestrator settings overrides for the browser Settings page.
 *
 * Explicit user choices live at $DSH_HOME/dsh-orchestrator/settings.json and
 * layer over the bundle (cordis.patch.yml / profile) config: absent keys
 * inherit the bundle value, `null` inside a patch deletes exactly one
 * override, and clear() drops everything back to bundle defaults. Writes are
 * atomic tmp+rename with a read-before-write reload — the same discipline as
 * sessions.json.
 *
 * Validation is strict on the way in (bad values throw SettingsError and
 * leave state untouched) and tolerant on the way out (hand-edited garbage is
 * dropped per field at load; the sane remainder of the file still applies).
 * @module dsh-orchestrator/dsh/settings-store
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { Route, RouteRule, RoutingConfig } from '../core/types.js'

/**
 * The explicit overrides kept in settings.json. Mirrors the plugin Config
 * minus dataDir/triggers (those stay bundle-only); every field is optional
 * and omitted means "inherit the bundle value".
 */
export interface StoredSettings {
  readonly provider?: string
  readonly maxDepth?: number | 'provider-managed'
  readonly history?: number
  readonly defaults?: {
    readonly timeoutMs?: number
    readonly maxAttempts?: number
    readonly verify?: boolean
    readonly maxParallel?: number
    readonly maxReplans?: number
    readonly maxPlanRepairs?: number
    readonly synthesize?: boolean
    readonly dependencyContextChars?: number
  }
  readonly limits?: {
    readonly maxWallMs?: number
    readonly maxActivations?: number
    readonly maxTasks?: number
    readonly maxOutputChars?: number
    readonly maxTokens?: number
  }
  readonly routing?: RoutingConfig
}

/** Mutable mirror of {@link StoredSettings} used inside the store. */
interface StoredEntry {
  provider?: string
  maxDepth?: number | 'provider-managed'
  history?: number
  defaults?: {
    timeoutMs?: number
    maxAttempts?: number
    verify?: boolean
    maxParallel?: number
    maxReplans?: number
    maxPlanRepairs?: number
    synthesize?: boolean
    dependencyContextChars?: number
  }
  limits?: {
    maxWallMs?: number
    maxActivations?: number
    maxTasks?: number
    maxOutputChars?: number
    maxTokens?: number
  }
  routing?: RoutingConfig
}

/** A validation failure the HTTP route maps onto its status code. */
export class SettingsError extends Error {
  readonly status: number

  constructor(message: string, status = 400) {
    super(message)
    this.name = 'SettingsError'
    this.status = status
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const wantString = (value: unknown, label: string): string => {
  if (typeof value !== 'string' || value.trim() === '') throw new SettingsError(label + ' 必须是非空字符串')
  return value.trim()
}

const wantInt = (value: unknown, label: string, min: number, max?: number): number => {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || (max !== undefined && value > max)) {
    const range = max === undefined ? '不小于 ' + String(min) : String(min) + '..' + String(max)
    throw new SettingsError(label + ' 必须是 ' + range + ' 的整数')
  }
  return value
}

const wantBool = (value: unknown, label: string): boolean => {
  if (typeof value !== 'boolean') throw new SettingsError(label + ' 必须是布尔值')
  return value
}

const ROUTE_FIELDS = ['provider', 'model', 'reasoningEffort'] as const

const wantRoute = (value: unknown, label: string): Route => {
  if (!isRecord(value)) throw new SettingsError(label + ' 必须是对象')
  for (const key of Object.keys(value)) {
    if (key !== 'provider' && key !== 'model' && key !== 'reasoningEffort' && key !== 'maxTokens') {
      throw new SettingsError(label + ' 不认识的键：' + key)
    }
  }
  const route: Record<string, unknown> = {}
  for (const field of ROUTE_FIELDS) {
    if (value[field] === undefined) continue
    route[field] = wantString(value[field], label + '.' + field)
  }
  if (value['maxTokens'] !== undefined) route['maxTokens'] = wantInt(value['maxTokens'], label + '.maxTokens', 1)
  if (Object.keys(route).length === 0) {
    throw new SettingsError(label + ' 至少需要 provider / model / reasoningEffort / maxTokens 之一')
  }
  return route as Route
}

const wantRule = (value: unknown, label: string): RouteRule => {
  if (!isRecord(value)) throw new SettingsError(label + ' 必须是对象')
  for (const key of Object.keys(value)) {
    if (key !== 'name' && key !== 'match' && key !== 'route') throw new SettingsError(label + ' 不认识的键：' + key)
  }
  if (value['route'] === undefined) throw new SettingsError(label + '.route 必填')
  const route = wantRoute(value['route'], label + '.route')
  if (value['match'] === undefined) throw new SettingsError(label + '.match 必填')
  if (!isRecord(value['match'])) throw new SettingsError(label + '.match 必须是对象')
  const rawMatch = value['match'] as Record<string, unknown>
  const match: { role?: string; taskId?: string; titleIncludes?: string } = {}
  for (const key of Object.keys(rawMatch)) {
    if (key !== 'role' && key !== 'taskId' && key !== 'titleIncludes') {
      throw new SettingsError(label + '.match 不认识的键：' + key)
    }
    const field = key as 'role' | 'taskId' | 'titleIncludes'
    match[field] = wantString(rawMatch[key], label + '.match.' + key)
  }
  if (Object.keys(match).length === 0) {
    throw new SettingsError(label + '.match 至少需要 role / taskId / titleIncludes 之一')
  }
  return {
    ...(value['name'] !== undefined ? { name: wantString(value['name'], label + '.name') } : {}),
    match,
    route,
  }
}

const wantRouting = (value: unknown, label: string): RoutingConfig => {
  if (!isRecord(value)) throw new SettingsError(label + ' 必须是对象')
  for (const key of Object.keys(value)) {
    if (key !== 'roles' && key !== 'rules' && key !== 'default' && key !== 'fallbacks') {
      throw new SettingsError(label + ' 不认识的键：' + key)
    }
  }
  const roles: Record<string, Route> = {}
  if (value['roles'] !== undefined) {
    if (!isRecord(value['roles'])) throw new SettingsError(label + '.roles 必须是对象')
    for (const [role, entry] of Object.entries(value['roles'])) {
      if (role === '__proto__') throw new SettingsError(label + '.roles 的角色名不能是 __proto__')
      if (role.trim() === '') throw new SettingsError(label + '.roles 的角色名不能为空')
      roles[role] = wantRoute(entry, label + '.roles.' + role)
    }
  }
  const rules: RouteRule[] = []
  if (value['rules'] !== undefined) {
    if (!Array.isArray(value['rules'])) throw new SettingsError(label + '.rules 必须是数组')
    value['rules'].forEach((entry: unknown, index: number) => {
      rules.push(wantRule(entry, label + '.rules[' + String(index) + ']'))
    })
  }
  const out: { roles: Record<string, Route>; rules: RouteRule[]; default?: Route; fallbacks?: Route[] } = { roles, rules }
  if (value['default'] !== undefined) out.default = wantRoute(value['default'], label + '.default')
  if (value['fallbacks'] !== undefined) {
    if (!Array.isArray(value['fallbacks'])) throw new SettingsError(label + '.fallbacks 必须是数组')
    const fallbacks = value['fallbacks'].map((entry: unknown, index: number) =>
      wantRoute(entry, label + '.fallbacks[' + String(index) + ']'))
    if (fallbacks.length > 0) out.fallbacks = fallbacks
  }
  return out
}

/** One scalar settings leaf: the key plus how to validate a value for it. */
interface LeafSpec {
  readonly key: string
  readonly run: (value: unknown, label: string) => unknown
}

/** defaults.* leaves with the Config schema ranges. */
const DEFAULTS_SPEC: readonly LeafSpec[] = [
  { key: 'timeoutMs', run: (value, label) => wantInt(value, label, 1000, 86_400_000) },
  { key: 'maxAttempts', run: (value, label) => wantInt(value, label, 1, 8) },
  { key: 'verify', run: (value, label) => wantBool(value, label) },
  { key: 'maxParallel', run: (value, label) => wantInt(value, label, 1, 16) },
  { key: 'maxReplans', run: (value, label) => wantInt(value, label, 0, 5) },
  { key: 'maxPlanRepairs', run: (value, label) => wantInt(value, label, 0, 5) },
  { key: 'synthesize', run: (value, label) => wantBool(value, label) },
  { key: 'dependencyContextChars', run: (value, label) => wantInt(value, label, 200, 100_000) },
]

/** limits.* leaves with the Config schema ranges. */
const LIMITS_SPEC: readonly LeafSpec[] = [
  { key: 'maxWallMs', run: (value, label) => wantInt(value, label, 1000) },
  { key: 'maxActivations', run: (value, label) => wantInt(value, label, 1) },
  { key: 'maxTasks', run: (value, label) => wantInt(value, label, 1) },
  { key: 'maxOutputChars', run: (value, label) => wantInt(value, label, 1000) },
  { key: 'maxTokens', run: (value, label) => wantInt(value, label, 1000) },
]

/**
 * Validate one defaults/limits group patch: unknown keys reject, `null`
 * deletes one leaf, valid values overwrite the given base copy.
 */
const wantLeafGroup = (
  raw: unknown,
  label: string,
  spec: readonly LeafSpec[],
  base: Record<string, unknown>,
): Record<string, unknown> => {
  if (!isRecord(raw)) throw new SettingsError(label + ' 必须是对象')
  const known = new Set(spec.map((leaf) => leaf.key))
  for (const key of Object.keys(raw)) {
    if (!known.has(key)) throw new SettingsError(label + ' 不认识的键：' + key)
  }
  const out: Record<string, unknown> = { ...base }
  for (const leaf of spec) {
    const value = raw[leaf.key]
    if (value === undefined) continue
    if (value === null) delete out[leaf.key]
    else out[leaf.key] = leaf.run(value, label + '.' + leaf.key)
  }
  return out
}

/** Drop invalid leaves instead of throwing (used for hand-edited files). */
const sanitizeLeafGroup = (raw: unknown, spec: readonly LeafSpec[]): Record<string, unknown> => {
  if (!isRecord(raw)) return {}
  const out: Record<string, unknown> = {}
  for (const leaf of spec) {
    const value = raw[leaf.key]
    if (value === undefined || value === null) continue
    try {
      out[leaf.key] = leaf.run(value, leaf.key)
    } catch { /* 手改坏值：丢弃该字段 */ }
  }
  return out
}

/** Tolerant routing load: keep the parts that validate, drop the rest. */
const sanitizeRouting = (raw: unknown): RoutingConfig | undefined => {
  if (!isRecord(raw)) return undefined
  const out: { roles: Record<string, Route>; rules: RouteRule[]; default?: Route; fallbacks?: Route[] } = { roles: {}, rules: [] }
  if (isRecord(raw['roles'])) {
    for (const [role, entry] of Object.entries(raw['roles'])) {
      if (role === '__proto__' || role.trim() === '') continue
      try {
        out.roles[role] = wantRoute(entry, 'routing.roles.' + role)
      } catch { /* 丢弃该角色 */ }
    }
  }
  if (Array.isArray(raw['rules'])) {
    for (const entry of raw['rules']) {
      try {
        out.rules.push(wantRule(entry, 'routing.rules'))
      } catch { /* 丢弃该规则 */ }
    }
  }
  if (raw['default'] !== undefined && isRecord(raw['default'])) {
    try {
      out.default = wantRoute(raw['default'], 'routing.default')
    } catch { /* 丢弃 */ }
  }
  if (Array.isArray(raw['fallbacks'])) {
    for (const entry of raw['fallbacks']) {
      try {
        const route = wantRoute(entry, 'routing.fallbacks')
        out.fallbacks = [...(out.fallbacks ?? []), route]
      } catch { /* 丢弃该备选 */ }
    }
  }
  return out
}

/** Tolerant whole-file load: keep only what proves out valid. */
const sanitizeStored = (raw: unknown): StoredEntry => {
  if (!isRecord(raw)) return {}
  const out: StoredEntry = {}
  if (typeof raw['provider'] === 'string' && raw['provider'].trim() !== '') out.provider = raw['provider'].trim()
  if (raw['maxDepth'] === 'provider-managed') {
    out.maxDepth = 'provider-managed'
  } else if (
    typeof raw['maxDepth'] === 'number' && Number.isInteger(raw['maxDepth']) &&
    (raw['maxDepth'] as number) >= 1 && (raw['maxDepth'] as number) <= 64
  ) {
    out.maxDepth = raw['maxDepth']
  }
  if (typeof raw['history'] === 'number' && Number.isInteger(raw['history']) &&
    (raw['history'] as number) >= 1 && (raw['history'] as number) <= 200) {
    out.history = raw['history']
  }
  const defaults = sanitizeLeafGroup(raw['defaults'], DEFAULTS_SPEC)
  if (Object.keys(defaults).length > 0) out.defaults = defaults as NonNullable<StoredEntry['defaults']>
  const limits = sanitizeLeafGroup(raw['limits'], LIMITS_SPEC)
  if (Object.keys(limits).length > 0) out.limits = limits as NonNullable<StoredEntry['limits']>
  const routing = sanitizeRouting(raw['routing'])
  if (routing !== undefined &&
    (Object.keys(routing.roles).length > 0 || routing.rules.length > 0 ||
      routing.default !== undefined || routing.fallbacks !== undefined)) {
    out.routing = routing
  }
  return out
}

export class SettingsStore {
  private doc: { version: number; settings: StoredEntry } = { version: 1, settings: {} };
  private loadError: string | undefined;

  constructor(private readonly file: string, private readonly log?: (message: string, error?: unknown) => void) {
    this.reload()
  }

  private reload(): void {
    try {
      if (!existsSync(this.file)) return
      const parsed: unknown = JSON.parse(readFileSync(this.file, 'utf8'))
      if (!isRecord(parsed)) throw new Error('not an object')
      this.doc = { version: 1, settings: sanitizeStored(parsed['settings']) }
      this.loadError = undefined
    } catch (cause) {
      this.loadError = `读取失败（${String((cause as Error).message)}），内存态照常`
      this.log?.('settings.json 读取失败', cause)
    }
  }

  private persist(): void {
    // Windows 下 renameSync 的目标若被兄弟进程/杀软索引器短暂持有会抛 EPERM。
    // 立刻重试一次（同步上下文、换新 tmp 名）即可覆盖瞬态锁，避免红队演示的
    // 「该次 patch 静默降级内存态 + .dead 文件无限堆积」。
    for (let attempt = 1; ; attempt += 1) {
      const tmp = `${this.file}.tmp-${process.pid}-${Date.now()}-${attempt}`
      try {
        mkdirSync(dirname(this.file), { recursive: true })
        writeFileSync(tmp, `${JSON.stringify({ version: 1, settings: this.doc.settings }, null, 2)}
`, { mode: 0o600 })
        renameSync(tmp, this.file)
        this.loadError = undefined
        return
      } catch (cause) {
        try {
          if (existsSync(tmp)) renameSync(tmp, `${tmp}.dead`)
        } catch { /* 尽力 */ }
        if (attempt === 1) continue // 瞬态锁：换新 tmp 名立刻重试一次
        this.loadError = `写入失败（${String((cause as Error).message)}），设置只在内存`
        this.log?.('settings.json 写入失败', cause)
        return
      }
    }
  }

  /** A validated deep copy of the explicit overrides (in-memory view). */
  snapshot(): StoredSettings {
    return JSON.parse(JSON.stringify(this.doc.settings)) as StoredSettings
  }

  get error(): string | undefined {
    return this.loadError
  }

  /**
   * Merge one patch over the stored overrides. `null` deletes a key; invalid
   * values throw SettingsError without touching state. Reloads the file
   * first so sibling processes keep their edits (read-before-write merge).
   */
  patch(raw: unknown): StoredSettings {
    if (!isRecord(raw)) throw new SettingsError('patch 需要一个 JSON 对象')
    this.reload()
    const next: StoredEntry = JSON.parse(JSON.stringify(this.doc.settings)) as StoredEntry
    for (const [key, value] of Object.entries(raw)) {
      switch (key) {
        case 'provider':
          if (value === null) delete next.provider
          else next.provider = wantString(value, 'provider')
          break
        case 'maxDepth':
          if (value === null) delete next.maxDepth
          else if (value === 'provider-managed') next.maxDepth = 'provider-managed'
          else next.maxDepth = wantInt(value, 'maxDepth', 1, 64)
          break
        case 'history':
          if (value === null) delete next.history
          else next.history = wantInt(value, 'history', 1, 200)
          break
        case 'defaults': {
          if (value === null) {
            delete next.defaults
            break
          }
          const merged = wantLeafGroup(value, 'defaults', DEFAULTS_SPEC, { ...(next.defaults ?? {}) })
          if (Object.keys(merged).length === 0) delete next.defaults
          else next.defaults = merged as NonNullable<StoredEntry['defaults']>
          break
        }
        case 'limits': {
          if (value === null) {
            delete next.limits
            break
          }
          const merged = wantLeafGroup(value, 'limits', LIMITS_SPEC, { ...(next.limits ?? {}) })
          if (Object.keys(merged).length === 0) delete next.limits
          else next.limits = merged as NonNullable<StoredEntry['limits']>
          break
        }
        case 'routing': {
          if (value === null) {
            delete next.routing
            break
          }
          next.routing = wantRouting(value, 'routing')
          break
        }
        default:
          throw new SettingsError('不认识的设置键：' + key)
      }
    }
    this.doc.settings = next
    this.persist()
    return this.snapshot()
  }

  /** Drop every override; the bundle config takes over again. */
  clear(): StoredSettings {
    this.reload()
    this.doc.settings = {}
    this.persist()
    return this.snapshot()
  }
}
