import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { SettingsError, SettingsStore } from '../src/dsh/settings-store.js'

const dirs: string[] = []
const makeFile = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'orch-settings-'))
  dirs.push(dir)
  return join(dir, 'settings.json')
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const logCapture = (): { log: (message: string, error?: unknown) => void; messages: string[]; errors: unknown[] } => {
  const messages: string[] = []
  const errors: unknown[] = []
  return {
    messages,
    errors,
    log: (message: string, error?: unknown): void => {
      messages.push(message)
      errors.push(error)
    },
  }
}

/** 一次 patch 必须以 400 + 字段名拒绝，且不改动状态。 */
const expectRejected = (store: SettingsStore, raw: unknown, field: string): void => {
  let caught: SettingsError | undefined
  try {
    store.patch(raw)
  } catch (cause) {
    if (cause instanceof SettingsError) caught = cause
    else throw cause
  }
  if (caught === undefined) throw new Error('patch 应抛 SettingsError：' + field)
  expect(caught.status, field).toBe(400)
  expect(caught.message, field).toContain(field)
}

const readDoc = (file: string): { version?: unknown; settings?: Record<string, unknown> } =>
  JSON.parse(readFileSync(file, 'utf8')) as { version?: unknown; settings?: Record<string, unknown> }

describe('SettingsStore', () => {
  it('starts empty with no load error', () => {
    const store = new SettingsStore(makeFile())
    expect(store.snapshot()).toEqual({})
    expect(store.error).toBeUndefined()
  })

  it('round-trips provider, maxDepth and history', () => {
    const file = makeFile()
    const store = new SettingsStore(file)
    const snap = store.patch({ provider: 'glm', maxDepth: 3, history: 5 })
    expect(snap).toEqual({ provider: 'glm', maxDepth: 3, history: 5 })
    expect(new SettingsStore(file).snapshot()).toEqual(snap)
    expect(store.patch({ maxDepth: 'provider-managed' }).maxDepth).toBe('provider-managed')
    expect(new SettingsStore(file).snapshot().maxDepth).toBe('provider-managed')
  })

  it('round-trips every defaults and limits leaf', () => {
    const file = makeFile()
    const store = new SettingsStore(file)
    const snap = store.patch({
      defaults: {
        timeoutMs: 60_000,
        maxAttempts: 4,
        verify: true,
        maxParallel: 8,
        maxReplans: 0,
        maxPlanRepairs: 5,
        synthesize: false,
        dependencyContextChars: 2_500,
      },
      limits: { maxWallMs: 120_000, maxActivations: 40, maxTasks: 12, maxOutputChars: 200_000, maxTokens: 500_000 },
    })
    expect(snap.defaults).toEqual({
      timeoutMs: 60_000,
      maxAttempts: 4,
      verify: true,
      maxParallel: 8,
      maxReplans: 0,
      maxPlanRepairs: 5,
      synthesize: false,
      dependencyContextChars: 2_500,
    })
    expect(snap.limits).toEqual({ maxWallMs: 120_000, maxActivations: 40, maxTasks: 12, maxOutputChars: 200_000, maxTokens: 500_000 })
    expect(new SettingsStore(file).snapshot()).toEqual(snap)
  })

  it('round-trips a complete routing structure', () => {
    const file = makeFile()
    const store = new SettingsStore(file)
    const snap = store.patch({
      routing: {
        roles: { coder: { provider: 'p1', model: 'm1' }, critic: { reasoningEffort: 'high' } },
        rules: [
          { name: 'by-role', match: { role: 'worker' }, route: { provider: 'rp' } },
          { name: 'by-task', match: { taskId: 't2' }, route: { model: 'rm', maxTokens: 4_096 } },
        ],
        default: { provider: 'def', model: 'defm' },
        fallbacks: [{ provider: 'f1', model: 'fm1' }, { provider: 'f2' }],
      },
    })
    expect(snap.routing?.roles['coder']).toEqual({ provider: 'p1', model: 'm1' })
    expect(snap.routing?.roles['critic']).toEqual({ reasoningEffort: 'high' })
    expect(snap.routing?.rules).toHaveLength(2)
    expect(snap.routing?.rules[0]).toEqual({ name: 'by-role', match: { role: 'worker' }, route: { provider: 'rp' } })
    expect(snap.routing?.rules[1]).toEqual({ name: 'by-task', match: { taskId: 't2' }, route: { model: 'rm', maxTokens: 4_096 } })
    expect(snap.routing?.default).toEqual({ provider: 'def', model: 'defm' })
    expect(snap.routing?.fallbacks).toEqual([{ provider: 'f1', model: 'fm1' }, { provider: 'f2' }])
    expect(new SettingsStore(file).snapshot()).toEqual(snap)
  })

  it('null deletes at three levels: one leaf, a whole group, the top key', () => {
    const file = makeFile()
    const store = new SettingsStore(file)
    store.patch({ provider: 'glm', history: 5, defaults: { maxParallel: 4, timeoutMs: 60_000 }, limits: { maxActivations: 9 } })
    const afterLeaf = store.patch({ defaults: { maxParallel: null } })
    expect(afterLeaf.defaults).toEqual({ timeoutMs: 60_000 })
    expect(afterLeaf.provider).toBe('glm')
    const afterGroup = store.patch({ defaults: null })
    expect(afterGroup.defaults).toBeUndefined()
    expect(afterGroup.provider).toBe('glm')
    expect(afterGroup.limits).toEqual({ maxActivations: 9 })
    const afterTop = store.patch({ provider: null })
    expect(afterTop.provider).toBeUndefined()
    expect(afterTop.history).toBe(5)
    expect(afterTop.defaults).toBeUndefined()
    expect(afterTop.limits).toEqual({ maxActivations: 9 })
    expect(Object.keys(afterTop)).toEqual(['history', 'limits'])
    expect(readDoc(file).settings).toEqual({ history: 5, limits: { maxActivations: 9 } })
  })

  it('deep-merges group patches leaf by leaf', () => {
    const store = new SettingsStore(makeFile())
    store.patch({ defaults: { maxParallel: 4 } })
    store.patch({ defaults: { timeoutMs: 60_000 } })
    expect(store.snapshot().defaults).toEqual({ maxParallel: 4, timeoutMs: 60_000 })
    store.patch({ limits: { maxActivations: 5 } })
    store.patch({ limits: { maxTasks: 6 } })
    expect(store.snapshot().limits).toEqual({ maxActivations: 5, maxTasks: 6 })
  })

  it('rejects invalid leaf values with a 400 that names the field', () => {
    const file = makeFile()
    const store = new SettingsStore(file)
    const cases: Array<{ raw: unknown; field: string }> = [
      { raw: { history: 0 }, field: 'history' },
      { raw: { history: 201 }, field: 'history' },
      { raw: { history: 1.5 }, field: 'history' },
      { raw: { maxDepth: 0 }, field: 'maxDepth' },
      { raw: { maxDepth: 'bad' }, field: 'maxDepth' },
      { raw: { maxDepth: 65 }, field: 'maxDepth' },
      { raw: { defaults: { maxReplans: -1 } }, field: 'maxReplans' },
      { raw: { defaults: { maxReplans: 6 } }, field: 'maxReplans' },
      { raw: { defaults: { maxPlanRepairs: -1 } }, field: 'maxPlanRepairs' },
      { raw: { defaults: { maxPlanRepairs: 6 } }, field: 'maxPlanRepairs' },
      { raw: { defaults: { maxParallel: 0 } }, field: 'maxParallel' },
      { raw: { defaults: { maxParallel: 17 } }, field: 'maxParallel' },
      { raw: { defaults: { timeoutMs: 999 } }, field: 'timeoutMs' },
      { raw: { defaults: { dependencyContextChars: 100 } }, field: 'dependencyContextChars' },
      { raw: { limits: { maxActivations: 0 } }, field: 'maxActivations' },
      { raw: { provider: '' }, field: 'provider' },
      { raw: { provider: 42 }, field: 'provider' },
      { raw: { defaults: { bogus: 1 } }, field: 'bogus' },
      { raw: { limits: { bogus: 1 } }, field: 'bogus' },
      { raw: { bogus: 1 }, field: 'bogus' },
      { raw: 'x', field: 'patch' },
      { raw: 42, field: 'patch' },
      { raw: null, field: 'patch' },
    ]
    for (const { raw, field } of cases) expectRejected(store, raw, field)
    // 全部被拒：内存态未动，而且从未落盘
    expect(store.snapshot()).toEqual({})
    expect(store.error).toBeUndefined()
    expect(existsSync(file)).toBe(false)
  })

  it('rejects malformed routing shapes with a 400', () => {
    const store = new SettingsStore(makeFile())
    const cases: Array<{ raw: unknown; field: string }> = [
      { raw: { routing: { rules: [{ match: { role: 'r' } }] } }, field: 'route' },
      { raw: { routing: { rules: [{ route: { provider: 'p' } }] } }, field: 'match' },
      { raw: { routing: { rules: [{ match: {}, route: { provider: 'p' } }] } }, field: 'match' },
      { raw: { routing: { rules: [{ match: { role: 'r' }, route: {} }] } }, field: 'route' },
      { raw: { routing: { foo: 1 } }, field: 'foo' },
      { raw: { routing: { roles: 'nope' } }, field: 'roles' },
      { raw: { routing: { rules: 'nope' } }, field: 'rules' },
      { raw: { routing: { fallbacks: 'nope' } }, field: 'fallbacks' },
      { raw: { routing: { roles: { '': { provider: 'p' } } } }, field: '角色名' },
      // 红队 F1：wire/手改文件里的 __proto__ 是自有键（JSON.parse 语义），赋值会走原型 setter —— 必须显式 400。
      // 注意不能写成对象字面量 { __proto__: x }——那是设原型，JSON.stringify 根本序列化不出这个键。
      { raw: JSON.parse('{"routing":{"roles":{"__proto__":{"provider":"p","model":"m"}}}}'), field: '__proto__' },
      // 红队 F2：route 内的未知/拼错键不得静默吞掉（与 wantRule/wantLeafGroup 的严格度一致）。
      { raw: { routing: { roles: { coder: { provider: 'p', model: 'm', resoningEffort: 'x' } } } }, field: 'resoningEffort' },
      { raw: { routing: { default: { provider: 'p', bogus: 1 } } }, field: 'bogus' },
    ]
    for (const { raw, field } of cases) expectRejected(store, raw, field)
    expect(store.snapshot()).toEqual({})
  })

  it('a failed patch touches neither disk nor memory', () => {
    const file = makeFile()
    const store = new SettingsStore(file)
    store.patch({ history: 5 })
    expect(() => store.patch({ history: 999 })).toThrow(SettingsError)
    expect(readDoc(file).settings).toEqual({ history: 5 })
    expect(store.snapshot()).toEqual({ history: 5 })
  })

  it('persists { version: 1, settings } with tmp+rename and no leftovers', () => {
    const file = makeFile()
    const store = new SettingsStore(file)
    store.patch({ history: 5 })
    const doc = readDoc(file)
    expect(doc.version).toBe(1)
    expect(doc.settings).toEqual({ history: 5 })
    expect(readdirSync(dirname(file))).toEqual(['settings.json'])
  })

  it('merges external edits before writing (read-before-write reload)', () => {
    const file = makeFile()
    const store = new SettingsStore(file)
    store.patch({ history: 5 })
    // 兄弟进程直接改写文件；下一次 patch 必须先读到它
    writeFileSync(file, JSON.stringify({ version: 1, settings: { history: 5, provider: 'ext' } }, null, 2) + '\n', 'utf8')
    const snap = store.patch({ maxDepth: 2 })
    expect(snap.provider).toBe('ext')
    expect(snap.history).toBe(5)
    expect(snap.maxDepth).toBe(2)
  })

  it('drops hand-edited garbage per field instead of rejecting the file', () => {
    const file = makeFile()
    writeFileSync(file, JSON.stringify({
      version: 1,
      settings: { history: 999, provider: 'ok', defaults: { maxParallel: 99, verify: true } },
    }), 'utf8')
    const store = new SettingsStore(file)
    expect(store.error).toBeUndefined()
    const snap = store.snapshot()
    expect(snap.provider).toBe('ok')
    expect(snap.history).toBeUndefined()
    expect(snap.defaults).toEqual({ verify: true })
  })

  it('drops a hand-edited __proto__ role while keeping the valid roles (red team F1)', () => {
    const file = makeFile()
    const settings: Record<string, unknown> = { routing: { roles: { coder: { provider: 'p', model: 'm' } } } }
    // 模拟手改文件：settings.routing.roles 上出现 __proto__ 自有键（JSON.parse 语义）
    const raw = JSON.parse(JSON.stringify(settings)) as { routing: { roles: Record<string, unknown> } }
    Object.defineProperty(raw.routing.roles, '__proto__', { value: { provider: 'evil', model: 'm' }, enumerable: true })
    writeFileSync(file, JSON.stringify({ version: 1, settings: raw }), 'utf8')
    const store = new SettingsStore(file)
    expect(store.error).toBeUndefined()
    const snap = store.snapshot()
    expect(snap.routing?.roles).toEqual({ coder: { provider: 'p', model: 'm' } })
    expect(Object.keys(snap.routing?.roles ?? {})).toEqual(['coder'])
    // 方括号取 ['__proto__'] 会走原型链拿到 Object.prototype；必须用自有键判定。
    expect(Object.prototype.hasOwnProperty.call(snap.routing?.roles ?? {}, '__proto__')).toBe(false)
  })

  it('serves from memory when the file is corrupt and logs the failure', () => {
    const file = makeFile()
    writeFileSync(file, 'not json at all', 'utf8')
    const sink = logCapture()
    const store = new SettingsStore(file, sink.log)
    expect(store.error).toContain('读取失败')
    expect(store.snapshot()).toEqual({})
    expect(sink.messages).toEqual(['settings.json 读取失败'])
    expect(sink.errors[0]).toBeInstanceOf(Error)
    // 下一次成功 patch 把文件修好
    store.patch({ history: 5 })
    expect(store.error).toBeUndefined()
    expect(readDoc(file)).toEqual({ version: 1, settings: { history: 5 } })
  })

  it('clear() empties both memory and disk', () => {
    const file = makeFile()
    const store = new SettingsStore(file)
    store.patch({ provider: 'glm', history: 5, defaults: { maxParallel: 4 } })
    expect(store.clear()).toEqual({})
    expect(store.snapshot()).toEqual({})
    const doc = readDoc(file)
    expect(doc.version).toBe(1)
    expect(doc.settings).toEqual({})
  })

  it('snapshot() hands out deep copies', () => {
    const store = new SettingsStore(makeFile())
    store.patch({ defaults: { maxParallel: 4 }, routing: { roles: { coder: { provider: 'p', model: 'm' } } } })
    const mutable = store.snapshot() as unknown as {
      defaults?: { maxParallel?: number }
      routing?: { roles?: Record<string, { provider?: string }> }
    }
    mutable.defaults = { maxParallel: 99 }
    const roles = mutable.routing?.roles
    if (roles !== undefined) roles['coder'].provider = 'hacked'
    expect(store.snapshot().defaults).toEqual({ maxParallel: 4 })
    expect(store.snapshot().routing?.roles['coder']).toEqual({ provider: 'p', model: 'm' })
  })

  it('treats empty patches as no-ops', () => {
    const file = makeFile()
    const store = new SettingsStore(file)
    expect(store.patch({})).toEqual({})
    expect(store.patch({ defaults: {} })).toEqual({})
    store.patch({ defaults: { maxParallel: 4 }, history: 5 })
    expect(store.patch({ defaults: {} })).toEqual({ history: 5, defaults: { maxParallel: 4 } })
    expect(store.snapshot()).toEqual({ history: 5, defaults: { maxParallel: 4 } })
  })
})
