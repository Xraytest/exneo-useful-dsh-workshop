import { describe, expect, it, vi } from 'vitest'
import { RunRegistry, applyEvent, liveRecord } from '../src/dsh/runs.js'
import type { RunRecord } from '../src/core/types.js'

const record = (id: string, status: RunRecord['status'] = 'running'): RunRecord => ({
  id,
  goal: 'goal ' + id,
  parentSessionId: 'sess',
  status,
  createdAt: 1,
  tasks: {},
  budget: { limits: {}, elapsedMs: 0, activations: 0, tasks: 0, outputChars: 0, usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0 } },
  replans: 0,
  trigger: { kind: 'tool', name: 'orch_run' },
})

const deferred = <T,>(): { promise: Promise<T>; resolve: (value: T) => void } => {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => { resolve = res })
  return { promise, resolve }
}

describe('RunRegistry', () => {
  it('tracks a live run and moves it to history on settle', async () => {
    const registry = new RunRegistry()
    const rec = record('r1')
    const cancel = vi.fn()
    const done = deferred<RunRecord>()
    const live = registry.register(rec, done.promise, cancel)
    expect(registry.get('r1')).toBe(live)
    expect(registry.running()).toHaveLength(1)
    expect(registry.listing()[0]).toContain('[running] r1')
    live.cancel('stop')
    expect(cancel).toHaveBeenCalledWith('stop')
    done.resolve({ ...rec, status: 'succeeded' })
    await new Promise((r) => setTimeout(r, 5))
    expect(registry.get('r1')).toBeUndefined()
    expect(registry.history()).toHaveLength(1)
    const described = registry.describe('r1')
    expect(described?.live).toBe(false)
    expect(described?.record.status).toBe('succeeded')
    expect(described?.report).toContain('# Orchestration')
    expect(registry.listing()[0]).toContain('r1')
  })

  it('folds engine events into the live snapshot', () => {
    const rec = liveRecord('live-1', 'goal live', { kind: 'tool', name: 'orch_run' }, 5)
    applyEvent(rec, { type: 'run/plan', runId: 'live-1', plan: {
      goal: 'goal live',
      tasks: [
        { id: 'a', title: 'A', role: 'worker', prompt: 'x', dependsOn: [], acceptance: [], critical: true, verify: false },
        { id: 'b', title: 'B', role: 'worker', prompt: 'y', dependsOn: ['a'], acceptance: [], critical: true, verify: false },
      ],
      synthesis: { enabled: true },
    }, replan: false })
    applyEvent(rec, { type: 'task/started', runId: 'live-1', taskId: 'a', attempt: 1 })
    applyEvent(rec, { type: 'task/ended', runId: 'live-1', taskId: 'a', status: 'succeeded' })
    applyEvent(rec, { type: 'run/budget', runId: 'live-1', reason: 'maxActivations=4 reached' })
    expect(rec.tasks['a']?.status).toBe('succeeded')
    expect(rec.tasks['b']?.status).toBe('pending')
    expect(rec.plan?.tasks).toHaveLength(2)
    expect(rec.budget.exhausted).toBe('maxActivations=4 reached')
    const registry = new RunRegistry(4)
    const done = deferred<RunRecord>()
    const live = registry.register(rec, done.promise, () => {})
    expect(live.summary()).toContain('[running] live-1')
    expect(live.summary()).toContain('1/2 tasks')
    done.resolve({ ...rec, status: 'succeeded' })
  })

  it('bounds the finished history and ignores unknown ids', () => {
    const registry = new RunRegistry(2)
    for (const id of ['a', 'b', 'c']) {
      const done = deferred<RunRecord>()
      registry.register(record(id), done.promise, () => {})
      done.resolve({ ...record(id), status: 'failed' })
    }
    return new Promise<void>((resolve) => setTimeout(resolve, 10)).then(() => {
      expect(registry.history().map((r) => r.id)).toEqual(['c', 'b'])
      expect(registry.describe('missing')).toBeUndefined()
    })
  })

  it('setHistoryLimit trims the finished tail immediately and clamps into 1..200', async () => {
    const registry = new RunRegistry()
    for (const id of ['r1', 'r2', 'r3', 'r4', 'r5']) {
      const done = deferred<RunRecord>()
      registry.register(record(id), done.promise, () => {})
      done.resolve({ ...record(id), status: 'succeeded' })
    }
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(registry.history().map((r) => r.id)).toEqual(['r5', 'r4', 'r3', 'r2', 'r1'])
    registry.setHistoryLimit(3)
    expect(registry.history().map((r) => r.id)).toEqual(['r5', 'r4', 'r3'])
    registry.setHistoryLimit(2.7)
    expect(registry.history().map((r) => r.id)).toEqual(['r5', 'r4'])
    registry.setHistoryLimit(0)
    expect(registry.history().map((r) => r.id)).toEqual(['r5'])
    registry.setHistoryLimit(-5)
    expect(registry.history().map((r) => r.id)).toEqual(['r5'])
  })

  it('clamps the constructor limit into 1..200', async () => {
    const tiny = new RunRegistry(0)
    for (const id of ['a', 'b', 'c']) {
      const done = deferred<RunRecord>()
      tiny.register(record(id), done.promise, () => {})
      done.resolve({ ...record(id), status: 'failed' })
    }
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(tiny.history(10).map((r) => r.id)).toEqual(['c'])

    const capped = new RunRegistry(999)
    for (let i = 0; i < 205; i += 1) {
      const id = 'r' + String(i)
      const done = deferred<RunRecord>()
      capped.register(record(id), done.promise, () => {})
      done.resolve({ ...record(id), status: 'succeeded' })
    }
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(capped.history(300)).toHaveLength(200)
    expect(capped.history(300)[0]?.id).toBe('r204')
    expect(capped.history(300)[199]?.id).toBe('r5')
  })

  it('setHistoryLimit(500) also clamps to 200 so later settles cap the tail', async () => {
    const registry = new RunRegistry(999)
    for (let i = 0; i < 205; i += 1) {
      const id = 'r' + String(i)
      const done = deferred<RunRecord>()
      registry.register(record(id), done.promise, () => {})
      done.resolve({ ...record(id), status: 'succeeded' })
    }
    await new Promise((resolve) => setTimeout(resolve, 20))
    registry.setHistoryLimit(500)
    for (let i = 205; i < 215; i += 1) {
      const id = 'r' + String(i)
      const done = deferred<RunRecord>()
      registry.register(record(id), done.promise, () => {})
      done.resolve({ ...record(id), status: 'succeeded' })
    }
    await new Promise((resolve) => setTimeout(resolve, 20))
    // 若 500 未被钳成 200，这里会是 210
    expect(registry.history(300)).toHaveLength(200)
    expect(registry.history(300)[0]?.id).toBe('r214')
    expect(registry.history(300)[199]?.id).toBe('r15')
  })
})