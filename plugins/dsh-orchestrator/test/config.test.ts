import { describe, expect, it } from 'vitest'
import { DEFAULT_TUNING, safeRunId, tuningForCall, tuningFromConfig } from '../src/dsh/config.js'

describe('tuningFromConfig', () => {
  it('keeps defaults for garbage input', () => {
    expect(tuningFromConfig(null)).toEqual(DEFAULT_TUNING)
    expect(tuningFromConfig('nope')).toEqual(DEFAULT_TUNING)
    expect(tuningFromConfig({}).limits).toEqual({})
  })

  it('absorbs valid fields and drops invalid ones', () => {
    const tuning = tuningFromConfig({
      limits: { maxActivations: 12, maxTasks: -3, maxTokens: 'lots' },
      defaults: { timeoutMs: 30_000, verify: true, maxParallel: 99, synthesize: false },
      routing: {
        roles: { coder: { provider: 'p', model: 'm', junk: 1 } },
        rules: [{ name: 'research', match: { role: 'res*' }, route: { reasoningEffort: 'high' } }, { match: {}, route: {} }],
        default: { model: 'def-model' },
      },
    })
    expect(tuning.limits).toEqual({ maxActivations: 12 })
    expect(tuning.defaults.timeoutMs).toBe(30_000)
    expect(tuning.defaults.verify).toBe(true)
    expect(tuning.defaults.maxParallel).toBe(16)
    expect(tuning.defaults.synthesize).toBe(false)
    expect(tuning.routing.roles['coder']).toEqual({ provider: 'p', model: 'm' })
    expect(tuning.routing.rules).toHaveLength(1)
    expect(tuning.routing.rules[0]).toEqual({ name: 'research', match: { role: 'res*' }, route: { reasoningEffort: 'high' } })
    expect(tuning.routing.default).toEqual({ model: 'def-model' })
  })
})

describe('tuningForCall', () => {
  it('only moves the fields the call sets', () => {
    const base = tuningFromConfig({ limits: { maxActivations: 9 }, defaults: { verify: true } })
    const call = tuningForCall({ limits: { maxActivations: 4 }, defaults: { maxParallel: 2 } }, base)
    expect(call.limits).toEqual({ maxActivations: 4 })
    expect(call.defaults.maxParallel).toBe(2)
    expect(call.defaults.verify).toBe(true)
  })
})

describe('maxReplans / maxPlanRepairs normalization (0 is a real value)', () => {
  it('tuningFromConfig keeps explicit 0 instead of falling back to the default 1', () => {
    const tuning = tuningFromConfig({ defaults: { maxReplans: 0, maxPlanRepairs: 0 } })
    expect(tuning.defaults.maxReplans).toBe(0)
    expect(tuning.defaults.maxPlanRepairs).toBe(0)
  })

  it('keeps the boundary 5 and clamps 6 down to 5', () => {
    const tuning = tuningFromConfig({ defaults: { maxReplans: 5, maxPlanRepairs: 5 } })
    expect(tuning.defaults.maxReplans).toBe(5)
    expect(tuning.defaults.maxPlanRepairs).toBe(5)
    const clamped = tuningFromConfig({ defaults: { maxReplans: 6, maxPlanRepairs: 6 } })
    expect(clamped.defaults.maxReplans).toBe(5)
    expect(clamped.defaults.maxPlanRepairs).toBe(5)
  })

  it('falls back to the base value for negatives and non-numbers', () => {
    expect(tuningFromConfig({ defaults: { maxReplans: -1 } }).defaults.maxReplans).toBe(1)
    expect(tuningFromConfig({ defaults: { maxPlanRepairs: 'nope' } }).defaults.maxPlanRepairs).toBe(1)
    const base = tuningFromConfig({ defaults: { maxReplans: 3, maxPlanRepairs: 2 } })
    const call = tuningForCall({ defaults: { maxReplans: -1, maxPlanRepairs: 'nope' } }, base)
    expect(call.defaults.maxReplans).toBe(3)
    expect(call.defaults.maxPlanRepairs).toBe(2)
  })

  it('tuningForCall keeps explicit 0 over a non-zero base', () => {
    const base = tuningFromConfig({ defaults: { maxReplans: 3, maxPlanRepairs: 2 } })
    const call = tuningForCall({ defaults: { maxReplans: 0, maxPlanRepairs: 0 } }, base)
    expect(call.defaults.maxReplans).toBe(0)
    expect(call.defaults.maxPlanRepairs).toBe(0)
    expect(call.defaults.maxParallel).toBe(base.defaults.maxParallel)
  })
})

describe('safeRunId', () => {
  it('sanitizes or falls back', () => {
    expect(safeRunId('Survey 2024!', 'run')).toBe('survey-2024')
    expect(safeRunId('../../etc/passwd', 'run')).toBe('run')
    expect(safeRunId('', 'fallback-9')).toBe('fallback-9')
    expect(safeRunId(undefined, 'fallback-9')).toBe('fallback-9')
  })
})
