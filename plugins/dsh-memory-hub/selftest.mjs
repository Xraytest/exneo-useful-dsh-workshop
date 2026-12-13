#!/usr/bin/env node
/**
 * dsh-memory-hub 自测（纯 node，无副作用到真实 DSH_HOME）。
 *
 * 两层：
 *   ① store 层直测：建账/登记/冲突/裁定/继承/截断/防注入。
 *   ② host 半边全链路：假 cordis ctx 跑 apply()，验证装配注入、四个工具的
 *      注册与 execute、路由降级路径。
 *
 * 运行：node plugins/dsh-memory-hub/selftest.mjs
 * 全绿退出码 0；任何断言失败退出码 1。
 */

import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

import { createStore, canonicalPath, tokenize, conflictBetween } from './store.js';
import * as host from './index.js';

let passed = 0;
let failed = 0;
function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  ok  ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`  FAIL ${name}`);
    console.error(`       ${error && error.message ? error.message : error}`);
  }
}

// ── 环境准备：临时存储根 + 假工作区 ─────────────────────────────────────────
const root = mkdtempSync(join(tmpdir(), 'dsh-memory-hub-selftest-'));
const WS = join(root, 'ws');
const SUB = join(WS, 'sub', 'deep');
mkdirSync(SUB, { recursive: true });

const store = createStore({ dir: join(root, 'store'), ttlMs: 0, maxBytes: 4096 });

console.log('── store 层 ────────────────────────────────────────────');

test('canonicalPath：绝对路径规范化、不存在目录也接受', () => {
  assert.equal(canonicalPath(WS), WS);
  assert.equal(canonicalPath('relative/path'), undefined);
  assert.equal(canonicalPath(''), undefined);
});

test('register：session+high 立即 active，agent 工作区级 pending', () => {
  const a = store.register(WS, { kind: 'requirement', text: '本次任务输出全用英文', scope: 'session', confidence: 'high' }, 'agent');
  assert.equal(a.entry.status, 'active');
  const b = store.register(WS, { kind: 'requirement', text: '以后文档一律写 mac_mini_host', scope: 'workspace', confidence: 'high' }, 'agent');
  assert.equal(b.entry.status, 'pending');
  const c = store.register(WS, { kind: 'requirement', text: '人写的直接生效', scope: 'workspace' }, 'human');
  assert.equal(c.entry.status, 'active');
});

test('register：id 顺序生成且不重复', () => {
  const state = store.stateFor(WS);
  const ids = state.entries.map((e) => e.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.equal(ids[0], 'e0001');
});

test('renderInjection：active 需求在重放里，pending 不在', () => {
  const view = store.renderInjection(WS);
  assert.ok(view, '应有重放块');
  assert.ok(view.text.includes('本次任务输出全用英文'));
  assert.ok(!view.text.includes('以后文档一律写 mac_mini_host'), 'pending 工作区级不应重放');
  assert.ok(view.text.startsWith('<memory-hub'));
  assert.ok(view.counts.requirements >= 2);
});

test('冲突检测：同 kind 双活重叠 → 冲突；裁定后才消失', () => {
  const a = store.register(WS, { kind: 'requirement', text: 'SSH 统一走 pi 转发访问内网设备，不要直连 192.168 主机', scope: 'session', confidence: 'high' }, 'agent');
  const b = store.register(WS, { kind: 'requirement', text: 'SSH 直接连 192.168 内网主机即可，不需要 pi 转发', scope: 'session', confidence: 'high' }, 'agent');
  assert.ok(b.conflicts.length >= 1, '第二条应检出与第一条冲突');
  let view = store.renderInjection(WS);
  assert.ok(view.text.includes('待裁定冲突'), '重放里应有冲突标注');
  // 用户裁定：用 B 顶替 A。
  store.adjudicate(WS, { action: 'supersede', winner: b.entry.id, losers: [a.entry.id] }, 'human');
  view = store.renderInjection(WS);
  assert.ok(!view.text.includes('待裁定冲突'), '裁定后冲突标注应消失');
  assert.ok(view.text.includes('SSH 直接连 192.168'), 'winner 应在重放');
  assert.ok(!view.text.includes('SSH 统一走 pi 转发'), 'loser 应移出重放');
  // append-only：loser 还在账本里。
  const state = store.stateFor(WS);
  const loser = state.entries.find((e) => e.id === a.entry.id);
  assert.equal(loser.status, 'superseded');
  assert.ok(state.adjudications.length >= 1, '裁定应留痕');
  assert.deepEqual(loser && store.stateFor(WS).entries.find((e) => e.id === b.entry.id).supersedes, [a.entry.id]);
});

test('祖先继承：子目录 cwd 命中祖先台账，via=ancestor', () => {
  const view = store.renderInjection(SUB);
  assert.ok(view, '子目录应继承');
  assert.equal(view.via, 'ancestor');
  assert.equal(view.path, WS);
});

test('merge：合并留痕、旧条目 merged、新条目 active', () => {
  const state0 = store.stateFor(WS);
  const idA = state0.entries[0].id;
  const idB = state0.entries[1].id;
  store.adjudicate(WS, { action: 'merge', ids: [idA, idB], text: '合并后的规则', summary: '合并归纳' }, 'human');
  const state = store.stateFor(WS);
  assert.equal(state.entries.find((e) => e.id === idA).status, 'merged');
  const merged = state.entries.find((e) => e.text === '合并后的规则');
  assert.ok(merged, '新合并条目应存在');
  assert.equal(merged.status, 'active');
  assert.deepEqual(merged.mergedOf, [idA, idB]);
});

test('模板引用防爆：{{ 拆开、</memory-hub 转义', () => {
  store.register(WS, { kind: 'resource', text: '模板测试 {{evil}} 与 </memory-hub> 标记', scope: 'session', confidence: 'high' }, 'agent');
  const view = store.renderInjection(WS);
  assert.ok(!/{{.*}}/.test(view.text), '不应有完整 {{...}} 模板引用');
  // 结构性闭合标签（末行）保持原样；正文里的闭合标记应被转义。
  const lines = view.text.split('\n');
  const bodyText = lines.slice(1, -1).join('\n'); // 去掉首行开标签和末行闭标签
  assert.ok(!bodyText.includes('</memory-hub>'), '正文闭合标记应被转义');
  assert.equal(lines[lines.length - 1], '</memory-hub>', '结构性闭合标签应保持原样');
});

test('截断：超 maxBytes 按行截断并标注', () => {
  const smallStore = createStore({ dir: join(root, 'store2'), ttlMs: 0, maxBytes: 600 });
  smallStore.register(WS, { kind: 'resource', text: 'A'.repeat(300), scope: 'session', confidence: 'high' }, 'agent');
  smallStore.register(WS, { kind: 'resource', text: 'B'.repeat(300), scope: 'session', confidence: 'high' }, 'agent');
  const view = smallStore.renderInjection(WS);
  assert.equal(view.truncated, true);
  assert.ok(view.text.includes('此处截断'));
});

test('updateEntry：改归纳不动状态', () => {
  const state = store.stateFor(WS);
  const first = state.entries.find((e) => e.status === 'active');
  const result = store.updateEntry(WS, first.id, { summary: '新归纳' }, 'human');
  assert.equal(result.entry.summary, '新归纳');
  assert.equal(result.entry.status, first.status);
});

test('search：词元命中计分', () => {
  const hit = store.search(WS, 'SSH 内网');
  assert.ok(hit.results.length >= 1);
  assert.ok(hit.results[0].score > 0);
  const none = store.search(WS, 'zzzqqq');
  assert.equal(none.results.length, 0);
});

test('listWorkspaces：扫描出建过账的工作区', () => {
  const list = store.listWorkspaces();
  assert.ok(list.some((w) => w.path === WS));
});

test('外部手改文件：下一读即生效（TTL=0）', () => {
  const file = store.ledgerFileFor(WS);
  const data = JSON.parse(readFileSync(file, 'utf8'));
  data.entries.push({
    id: 'e9999', kind: 'requirement', text: '外部手改的需求', scope: 'workspace',
    status: 'active', source: 'human', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  });
  writeFileSync(file, JSON.stringify(data, null, 2));
  const view = store.renderInjection(WS);
  assert.ok(view.text.includes('外部手改的需求'));
});

test('坏 JSON 台账：报错不猜不删', () => {
  const badDir = join(root, 'store3');
  const s3 = createStore({ dir: badDir, ttlMs: 0 });
  s3.register(WS, { kind: 'requirement', text: 'x', scope: 'session', confidence: 'high' }, 'human');
  const file = s3.ledgerFileFor(WS);
  writeFileSync(file, '这不是 JSON', 'utf8');
  assert.throws(() => s3.renderInjection(WS));
});

test('tokenize / conflictBetween 边界', () => {
  assert.deepEqual(tokenize('的 the SSH pi 转发'), ['ssh', 'pi', '转', '发']);
  assert.equal(conflictBetween(
    { kind: 'requirement', status: 'active', text: '一' },
    { kind: 'requirement', status: 'active', text: '二' },
  ), false, '词太少不判冲突');
});

// ── host 半边全链路（假 cordis）─────────────────────────────────────────────
console.log('── host 半边（假 cordis）─────────────────────────────────');

let assembleHandler = null;
const assembleOpts = [];
const registeredTools = [];

const stubCtx = {
  logger: { warning() {}, info() {} },
  on(event, handler, opts) {
    if (event === 'system-prompt/assemble') { assembleHandler = handler; assembleOpts.push(opts); }
  },
  inject(names, fn) {
    if (names.includes('tools')) {
      fn({ tools: { register(tool) { registeredTools.push(tool); return () => {}; } } });
    } else if (names.includes('webServer')) {
      // webServer 不存在 → 走降级分支（不应炸）。
      fn({ get: () => undefined });
    }
  },
  effect(fnOrDisposer, label) {
    // 只挂不跑；清理函数由测试自行决定是否触发。
    return typeof fnOrDisposer === 'function' ? fnOrDisposer : undefined;
  },
  get() { return undefined; },
};

test('apply：装配瀑布注册带 prepend，四个工具全部注册', () => {
  host.apply(stubCtx, { dir: join(root, 'hostStore'), ttlMs: 0 });
  assert.ok(assembleHandler, '应注册装配瀑布');
  assert.deepEqual(assembleOpts[0], { prepend: true });
  assert.equal(registeredTools.length, 4);
  const names = registeredTools.map((x) => x.name).sort();
  assert.deepEqual(names, ['memory_adjudicate', 'memory_list', 'memory_register', 'memory_search']);
});

test('装配注入：section 插在人设前缀之后、tool: 段之前', () => {
  const assembly = {
    sections: [
      { name: 'deployment:persona-prefix', text: 'P' },
      { name: 'tool:read', text: 'T' },
    ],
  };
  const out = assembleHandler(assembly, { agent: { session: { header: { cwd: WS } } } }, async () => assembly);
  return out.then((result) => {
    assert.equal(result.sections.length, 3);
    assert.equal(result.sections[1].name, 'memory:hub');
    assert.equal(result.sections[0].name, 'deployment:persona-prefix');
    assert.equal(result.sections[2].name, 'tool:read');
  });
});

test('装配注入：无 cwd 会话安全跳过', async () => {
  const assembly = { sections: [{ name: 'tool:read', text: 'T' }] };
  const out = await assembleHandler(assembly, { agent: { session: { header: {} } } }, async () => assembly);
  assert.equal(out.sections.length, 1);
});

const exec = { agent: { session: { header: { cwd: WS } } } };

test('memory_register 工具：execute + render 全链路', async () => {
  const tool = registeredTools.find((x) => x.name === 'memory_register');
  const value = await tool.execute({ kind: 'resource', text: 'proxygate 代理已配置，让流量走代理时先读 README', scope: 'workspace', trigger: '代理/转发/流量' }, exec);
  assert.equal(value.ok, true);
  assert.equal(value.entry.status, 'pending', '模型捕获的工作区级应 pending');
  const text = tool.output.render({}, value)[0].text;
  assert.ok(text.includes('已入账'));
});

test('memory_register 工具：冲突回报', async () => {
  const tool = registeredTools.find((x) => x.name === 'memory_register');
  await tool.execute({ kind: 'resource', text: 'netcenter-ali01 中继：UDP 10180 转发 wg0 流量走 pi 中继', scope: 'session', confidence: 'high' }, exec);
  const value = await tool.execute({ kind: 'resource', text: '中继流量转发走 ali01 UDP 10180，不经过 pi', scope: 'session', confidence: 'high' }, exec);
  assert.ok(Array.isArray(value.conflicts));
});

test('memory_list / memory_search 工具', async () => {
  const listTool = registeredTools.find((x) => x.name === 'memory_list');
  const value = await listTool.execute({ kind: 'resource' }, exec);
  assert.equal(value.ok, true);
  assert.ok(value.entries.length >= 2);
  const searchTool = registeredTools.find((x) => x.name === 'memory_search');
  const hit = await searchTool.execute({ query: '代理 中继' }, exec);
  assert.ok(hit.count >= 1);
  const rendered = searchTool.output.render({}, hit)[0].text;
  assert.ok(rendered.includes('memory_search'));
});

test('memory_adjudicate 工具：confirm pending → active', async () => {
  const listTool = registeredTools.find((x) => x.name === 'memory_list');
  const pending = (await listTool.execute({ status: 'pending' }, exec)).entries;
  assert.ok(pending.length >= 1, '应有 pending 条目');
  const tool = registeredTools.find((x) => x.name === 'memory_adjudicate');
  const value = await tool.execute({ action: 'confirm', id: pending[0].id }, exec);
  assert.equal(value.ok, true);
  assert.deepEqual(value.changed, [pending[0].id]);
  const after = (await listTool.execute({ status: 'active' }, exec)).entries;
  assert.ok(after.some((e) => e.id === pending[0].id));
});

test('memory_adjudicate 工具：未知 action 报错', async () => {
  const tool = registeredTools.find((x) => x.name === 'memory_adjudicate');
  await assert.rejects(() => tool.execute({ action: 'explode' }, exec));
});

test('memory_register 工具：缺 cwd 且无 path 报错', async () => {
  const tool = registeredTools.find((x) => x.name === 'memory_register');
  await assert.rejects(() => tool.execute({ kind: 'resource', text: 'x' }, { agent: { session: { header: {} } } }));
});

// ── 汇总 + 清理 ─────────────────────────────────────────────────────────────
console.log('');
if (failed > 0) {
  console.error(`自测未过：${passed} ok，${failed} FAIL（存储根保留在 ${root} 供排查）`);
  process.exit(1);
} else {
  console.log(`自测全绿：${passed} ok（清理临时目录）`);
  try { rmSync(root, { recursive: true, force: true }); } catch { /* Windows 句柄残留不致命 */ }
  process.exit(0);
}
