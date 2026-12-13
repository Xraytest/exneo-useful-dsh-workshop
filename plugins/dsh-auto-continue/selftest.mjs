/**
 * dsh-auto-continue 离线自测：只依赖本包导出的纯逻辑，不依赖 Cordis/宿主。
 * 运行：node selftest.mjs（退出码 0 = 全部通过）。
 */
import {
  DEFAULTS,
  clampInt,
  normalizeConfig,
  normalizeState,
  effectiveEnabled,
  decideAuto,
  lastTurnEndOf,
} from './index.js';

let passed = 0;
let failed = 0;

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = canonical(value[key]);
    return out;
  }
  return value;
}

function check(label, actual, expected) {
  const a = JSON.stringify(canonical(actual));
  const b = JSON.stringify(canonical(expected));
  if (a === b) {
    passed += 1;
  } else {
    failed += 1;
    console.error('FAIL ' + label + '\n  actual:   ' + a + '\n  expected: ' + b);
  }
}

// ── clampInt ────────────────────────────────────────────────────────────────
check('clampInt 默认', clampInt(undefined, 1, 32, 8), 8);
check('clampInt 下限', clampInt(-5, 0, 5000, 400), 0);
check('clampInt 上限', clampInt(999, 1, 32, 8), 32);
check('clampInt NaN', clampInt('abc', 1, 32, 8), 8);
check('clampInt 正常', clampInt('16', 1, 32, 8), 16);

// ── normalizeConfig ─────────────────────────────────────────────────────────
check('config 空对象 → 默认', normalizeConfig({}), DEFAULTS);
check('config null → 默认', normalizeConfig(null), DEFAULTS);
check('config 越界夹取', normalizeConfig({ maxContinues: 99, injectDelayMs: -1, promptText: '   ' }), {
  ...DEFAULTS,
  maxContinues: 32,
  injectDelayMs: 0,
});
check('config 合法覆盖', normalizeConfig({ defaultEnabled: true, promptText: '接着写', maxContinues: 4, includeSubagents: true, injectDelayMs: 1000 }), {
  ...DEFAULTS,
  defaultEnabled: true,
  promptText: '接着写',
  maxContinues: 4,
  includeSubagents: true,
  injectDelayMs: 1000,
});

// ── normalizeState ───────────────────────────────────────────────────────────
const options = normalizeConfig({});
check('state 版本不符 → 丢弃 sessions、全局回退 options', normalizeState({ version: 99, sessions: { x: { autoCount: 5 } }, defaultEnabled: true }, options), {
  version: 1,
  defaultEnabled: true, // 全局键仍然接受（版本不符只丢 sessions）
  promptText: options.promptText,
  maxContinues: options.maxContinues,
  includeSubagents: options.includeSubagents,
  injectDelayMs: options.injectDelayMs,
  sessions: {},
});
const goodState = normalizeState({
  version: 1,
  promptText: '继续写',
  maxContinues: 16,
  sessions: {
    s1: { enabled: true, autoCount: 3, lastInjectedTurn: 7, lastInjectedAt: '2026-11-21T10:00:00.000Z', touched: 123 },
    bad: { autoCount: 'x' },
    s2: { enabled: false, autoCount: 0 },
  },
}, options);
check('state sessions 消毒：坏计数回 0', goodState.sessions.bad, { autoCount: 0, touched: goodState.sessions.bad.touched });
check('state 保留合法条目', goodState.sessions.s1, {
  enabled: true,
  autoCount: 3,
  lastInjectedTurn: 7,
  lastInjectedAt: '2026-11-21T10:00:00.000Z',
  touched: 123,
});
check('state 全局键文件优先', [goodState.promptText, goodState.maxContinues], ['继续写', 16]);

// ── effectiveEnabled ─────────────────────────────────────────────────────────
check('override true 压过默认 false', effectiveEnabled({ enabled: true }, false), true);
check('override false 压过默认 true', effectiveEnabled({ enabled: false }, true), false);
check('无 override 跟默认', effectiveEnabled(undefined, true), true);
check('无 override 跟默认(false)', effectiveEnabled({ autoCount: 2 }, false), false);

// ── decideAuto（七条判据逐一） ───────────────────────────────────────────────
const base = { enabled: true, isSubagent: false, includeSubagents: false, wakingKind: 'user', autoCount: 0, maxContinues: 8, turn: 5, lastInjectedTurn: undefined, hasPending: false };
check('判据1 未启用', decideAuto({ ...base, enabled: false }), { action: 'skip', reason: 'disabled' });
check('判据2 子代理默认跳过', decideAuto({ ...base, isSubagent: true }), { action: 'skip', reason: 'subagent' });
check('判据2 子代理开关放行', decideAuto({ ...base, isSubagent: true, includeSubagents: true }), { action: 'inject' });
check('判据3 goal 轮跳过', decideAuto({ ...base, wakingKind: 'goal' }), { action: 'skip', reason: 'goal-round' });
check('判据3 schedule 轮不跳过', decideAuto({ ...base, wakingKind: 'schedule' }), { action: 'inject' });
check('判据4 队列有输入跳过', decideAuto({ ...base, hasPending: true }), { action: 'skip', reason: 'pending-input' });
check('判据5 同轮已注入跳过', decideAuto({ ...base, turn: 5, lastInjectedTurn: 5 }), { action: 'skip', reason: 'already-injected' });
check('判据5 不同轮放行', decideAuto({ ...base, turn: 6, lastInjectedTurn: 5 }), { action: 'inject' });
check('判据6 预算耗尽跳过', decideAuto({ ...base, autoCount: 8, maxContinues: 8 }), { action: 'skip', reason: 'budget' });
check('判据6 预算未满放行', decideAuto({ ...base, autoCount: 7, maxContinues: 8 }), { action: 'inject' });
check('判据顺序：未启用优先于一切', decideAuto({ enabled: false, isSubagent: true, wakingKind: 'goal', hasPending: true, autoCount: 99, maxContinues: 1 }), { action: 'skip', reason: 'disabled' });
check('判据顺序：goal 优先于预算', decideAuto({ ...base, wakingKind: 'goal', autoCount: 99, maxContinues: 1 }), { action: 'skip', reason: 'goal-round' });
check('空入参安全', decideAuto(undefined), { action: 'skip', reason: 'disabled' });

// ── lastTurnEndOf ───────────────────────────────────────────────────────────
const events = [
  { type: 'turn/start', data: { turn: 1 } },
  { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  { type: 'turn/start', data: { turn: 2 } },
  { type: 'user/message', data: { source: { kind: 'user' } } },
  { type: 'turn/end', data: { turn: 2, reason: { kind: 'max-tokens' } } },
];
check('找最后一个 turn/end', lastTurnEndOf(events)?.data?.turn, 2);
check('max-tokens 判据读取', lastTurnEndOf(events)?.data?.reason?.kind, 'max-tokens');
check('非数组安全', lastTurnEndOf(undefined), undefined);
check('无 turn/end', lastTurnEndOf([{ type: 'user/message' }]), undefined);

console.log('selftest: ' + passed + ' passed, ' + failed + ' failed');
process.exit(failed > 0 ? 1 : 0);
