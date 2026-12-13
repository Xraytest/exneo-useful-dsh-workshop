import { describe, expect, it } from 'vitest'
import { decideGuard, type NativeGuardView } from '../src/dsh/native-guard.js'

const view = (over: Partial<NativeGuardView>): NativeGuardView => ({ enabled: true, ...over })

describe('decideGuard route surfacing', () => {
  it('denies bare subagent with the session route and labels it session-sourced', () => {
    const d = decideGuard(view({ route: { provider: 'strata', model: 'qwen4-35b-a3b-balanced' }, routeSource: 'session' }), 'subagent', { prompt: 'x' }, true)
    expect(d.kind).toBe('deny')
    if (d.kind === 'deny') {
      expect(d.reason).toContain('本会话子代理路由')
      expect(d.reason).toContain('provider=strata')
      expect(d.reason).toContain('model=qwen4-35b-a3b-balanced')
    }
  })

  it('denies bare subagent with the global default and labels it global-sourced', () => {
    const d = decideGuard(view({ route: { provider: 'strata', model: 'qwen4-35b-a3b-balanced' }, routeSource: 'global' }), 'subagent_fork', { prompt: 'x' }, true)
    expect(d.kind).toBe('deny')
    if (d.kind === 'deny') {
      expect(d.reason).toContain('全局子代理路由')
      expect(d.reason).toContain('provider=strata')
      expect(d.reason).toContain('model=qwen4-35b-a3b-balanced')
    }
  })

  it('falls back to the plain deny text when no route is known', () => {
    const d = decideGuard(view({}), 'subagent', { prompt: 'x' }, true)
    expect(d.kind).toBe('deny')
    if (d.kind === 'deny') expect(d.reason).toContain('继承主模型')
  })

  it('allows explicit provider without model as before', () => {
    const d = decideGuard(view({ route: { provider: 'strata', model: 'm' } }), 'subagent', { prompt: 'x', provider: 'trae' }, true)
    expect(d.kind).toBe('allow')
  })
})
