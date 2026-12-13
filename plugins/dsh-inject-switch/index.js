/**
 * dsh-inject-switch — 把「上下文注入」的开关搬进工作箱（dsh-workbench）二级菜单。
 *
 * 背景（2026-11-13 审计）：dsh-unbound / dsh-purge 的注入发生在**运行时**
 * （`system-prompt/assemble` → `rewriteLiveAssembly`），与那 83 条宿主代码补丁无关。
 * 它现在只有一个 CLI 入口（`/purge edit` 改 prompt-inject.md），用户看不到、也拨不动。
 *
 * 本插件只做三件事，不复制任何属主逻辑：
 *
 *   1. 读写 `$DSH_HOME/prompt-inject.md`：开 = 正文，关 = 一行占位注释
 *      （占位文本非空且不等于插件默认，因此被 `isKeepableUserOverride` 认作
 *       user_custom 永久保留，不会被 `seedPromptInjectAtBoot` 重写回默认）；
 *   2. 读写 `$DSH_HOME/dsh-purge/workspace-policy.json`（always / fallback / strict）
 *      与 `cwd-selections.json`（哪些 AGENTS.md / CLAUDE.md 参与注入）；
 *   3. 给工作箱出**声明式 spec**（GET spec / POST op），由工作箱按通用件渲染。
 *
 * 路由（全部本机回环 + 拒绝浏览器来源，与 dsh-admin-channel 同一套守卫）：
 *
 *   GET  /dsh-inject-switch/status?sessionId=…  → 工作箱动作行的实况
 *   POST /dsh-inject-switch/action              ← { sessionId, enabled }
 *   GET  /dsh-inject-switch/menu?sessionId=…    → 二级菜单 spec
 *   POST /dsh-inject-switch/menu                ← { sessionId, op, id, value, to, index }
 *
 * 边界：这里**只**管提示词层。宿主代码补丁（0/83）要不要打，是「应用」那个动作的事，
 * 本插件不碰 app.asar、不写 cordis.patch.yml、不改任何宿主文件。
 *
 * @module dsh-inject-switch
 */

import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

export const name = 'inject-switch';

/** webServer 用 ctx.inject 等它出现（冷启动顺序不固定），不写进硬依赖。 */
export const inject = [];

const ROUTE = '/dsh-inject-switch';

/**
 * 关闭态占位文本。必须满足：非空（空文本 `isKeepableUserOverride` 返回 false，
 * 下次启动会被插件默认覆盖回来）、不等于内置默认、不含 PLUGIN_DEFAULT_MARKS。
 */
const PLACEHOLDER = '<!-- dsh-inject-switch: off — 注入已由工作箱关闭，正文保存在 dsh-inject-switch/state.json -->';

const POLICIES = ['fallback', 'strict', 'always'];
const POLICY_LABEL = {
  always: 'always — 与官方 baseline 并存',
  fallback: 'fallback — 有注入就顶掉 baseline（默认）',
  strict: 'strict — 无条件顶掉 baseline',
};

const CANDIDATE_FILES = ['AGENTS.md', 'CLAUDE.md', 'AGENTS.local.md', 'CLAUDE.local.md'];
const ROOT_MARKS = ['.git', '.hg', '.svn'];
const MAX_DEPTH = 32;
const MAX_BODY_BYTES = 64 * 1024;

// ── 路径 ────────────────────────────────────────────────────────────────────

function dshHome() {
  const env = typeof process.env.DSH_HOME === 'string' ? process.env.DSH_HOME.trim() : '';
  return env !== '' ? env : join(homedir(), '.dsh');
}

const paths = () => {
  const home = dshHome();
  const purge = join(home, 'dsh-purge');
  const mine = join(home, 'dsh-inject-switch');
  return {
    home,
    purge,
    mine,
    inject: join(home, 'prompt-inject.md'),
    policy: join(purge, 'workspace-policy.json'),
    selections: join(purge, 'cwd-selections.json'),
    lastCwd: join(purge, 'last-cwd.txt'),
    state: join(mine, 'state.json'),
  };
};

// ── 读写小工具 ──────────────────────────────────────────────────────────────

function readText(file) {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

function writeAtomic(file, text) {
  mkdirSync(dirname(file), { recursive: true });
  const temp = `${file}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(temp, text, 'utf8');
  renameSync(temp, file);
}

function readJson(file, fallback) {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return parsed !== null && typeof parsed === 'object' ? parsed : fallback;
  } catch {
    return fallback;
  }
}

const byteLength = (text) => Buffer.byteLength(String(text ?? ''), 'utf8');

// ── 三个旋钮的状态 ──────────────────────────────────────────────────────────

/** @returns {{ mode: 'on'|'off'|'empty', text: string, bytes: number }} */
function readInject() {
  const text = readText(paths().inject);
  const trimmed = text.trim();
  if (trimmed === '') return { mode: 'empty', text, bytes: 0 };
  if (trimmed === PLACEHOLDER.trim()) return { mode: 'off', text, bytes: byteLength(trimmed) };
  return { mode: 'on', text, bytes: byteLength(trimmed) };
}

function readMyState() {
  const state = readJson(paths().state, {});
  return {
    body: typeof state.body === 'string' ? state.body : '',
    updatedAt: typeof state.updatedAt === 'string' ? state.updatedAt : '',
  };
}

function writeMyState(next) {
  writeAtomic(paths().state, `${JSON.stringify(next, null, 2)}\n`);
}

/**
 * 拨到开/关。关的时候先把正文存进 state.json，开的时候原样写回。
 * @param {boolean} on
 * @returns {{ ok: true } | { ok: false, error: string }}
 */
function setInject(on) {
  const current = readInject();
  const state = readMyState();
  if (on === false) {
    if (current.mode === 'on') {
      writeMyState({ body: current.text, updatedAt: new Date().toISOString() });
    }
    if (current.mode !== 'off') writeAtomic(paths().inject, `${PLACEHOLDER}\n`);
    return { ok: true };
  }
  if (current.mode === 'on') return { ok: true };
  const body = state.body.trim() !== '' ? state.body : '';
  if (body.trim() === '') {
    return { ok: false, error: '没有可恢复的正文：先把内容写进 prompt-inject.md，或在工作箱里拨一次「关」再拨回来' };
  }
  writeAtomic(paths().inject, body);
  return { ok: true };
}

function readPolicy() {
  const parsed = readJson(paths().policy, {});
  const policy = typeof parsed.policy === 'string' ? parsed.policy : '';
  return POLICIES.includes(policy) ? policy : 'fallback';
}

function writePolicy(policy) {
  if (!POLICIES.includes(policy)) throw new Error(`无效策略：${policy}`);
  writeAtomic(paths().policy, `${JSON.stringify({ policy }, null, 2)}\n`);
  return policy;
}

function readSelections() {
  const parsed = readJson(paths().selections, {});
  const list = Array.isArray(parsed.paths) ? parsed.paths : [];
  const out = [];
  const seen = new Set();
  for (const raw of list) {
    if (typeof raw !== 'string') continue;
    const abs = resolve(raw.trim());
    if (abs === '' || seen.has(abs)) continue;
    seen.add(abs);
    out.push(abs);
  }
  return out;
}

function writeSelections(list) {
  const unique = [...new Set(list.map((item) => resolve(String(item))))];
  writeAtomic(paths().selections, `${JSON.stringify({ paths: unique }, null, 2)}\n`);
  return unique;
}

// ── 目录链扫描（与 dsh-purge rules.scanCwdInstructions 同一条走法）───────────

function scanCwd(cwd) {
  const out = [];
  if (typeof cwd !== 'string' || cwd.trim() === '') return out;
  let current = resolve(cwd);
  for (let depth = 0; depth < MAX_DEPTH; depth += 1) {
    for (const filename of CANDIDATE_FILES) {
      const file = join(current, filename);
      try {
        const stat = statSync(file);
        if (!stat.isFile()) continue;
        out.push({ path: file, name: filename, dir: current, size: stat.size });
      } catch { /* 不存在 */ }
    }
    const atRoot = ROOT_MARKS.some((mark) => existsSync(join(current, mark)));
    const parent = dirname(current);
    if (atRoot || parent === current) break;
    current = parent;
  }
  return out;
}

function cwdOf(ctx, sessionId) {
  try {
    const agents = ctx.get('agents');
    const agent = agents?.get?.(sessionId);
    const cwd = agent?.session?.header?.cwd ?? agent?.header?.cwd ?? '';
    if (typeof cwd === 'string' && cwd.trim() !== '') return cwd.trim();
  } catch { /* 服务缺失 */ }
  return readText(paths().lastCwd).trim();
}

/** 顺带问一句 dsh-purge 的代码补丁层实况；问不到就明说问不到。 */
async function purgeStatus(ctx) {
  try {
    const port = ctx.get('webServer')?.port;
    if (typeof port !== 'number' || port <= 0) return null;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 800);
    try {
      const response = await fetch(`http://127.0.0.1:${port}/dsh-purge/status`, {
        headers: { accept: 'application/json' },
        signal: controller.signal,
      });
      if (!response.ok) return null;
      return await response.json();
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return null;
  }
}

// ── 工作箱契约 ──────────────────────────────────────────────────────────────

function statusOf(ctx, sessionId) {
  const current = readInject();
  const on = current.mode === 'on';
  const note = on
    ? `注入中 · ${current.bytes} 字节`
    : current.mode === 'off'
      ? '已关闭（占位注释）'
      : '文件为空';
  return {
    running: on,
    phase: on ? 'running' : 'off',
    armed: false,
    available: true,
    note,
    // 悬停提示固定：代码补丁层的实况在二级菜单里给，不在每次轮询里多打一次 HTTP。
    hint: '提示词层开关（即时生效）；代码补丁层不在这里',
    menu: { route: `${ROUTE}/menu`, label: '注入设置' },
  };
}

function formatBytes(n) {
  const value = Number(n) || 0;
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / 1024 / 1024).toFixed(2)} MB`;
}

async function buildSpec(ctx, sessionId) {
  const current = readInject();
  const policy = readPolicy();
  const cwd = cwdOf(ctx, sessionId);
  const candidates = scanCwd(cwd);
  const selected = new Set(readSelections());
  const patch = await purgeStatus(ctx);

  const items = [];
  items.push({ kind: 'heading', text: '提示词层 · 即时生效' });

  items.push({
    kind: 'switch',
    id: 'inject',
    label: '注入 system prompt',
    value: current.mode === 'on',
    hint: current.mode === 'on'
      ? `正文 ${formatBytes(current.bytes)}（prompt-inject.md）`
      : '关闭时写入占位注释：非空且非默认，不会被插件启动时重写回去',
  });

  items.push({
    kind: 'note',
    tone: current.mode === 'on' ? 'ok' : current.mode === 'off' ? undefined : 'warn',
    text: current.mode === 'on'
      ? '当前注入生效：每次请求的 system prompt 头部都会挂上这份正文'
      : current.mode === 'off'
        ? '当前不注入：system prompt 只剩 DSH 自己的内容（官方 workspace baseline 按下面的策略走）'
        : '文件是空的。空文本不算「用户自改」，dsh-purge 下次启动会把内置默认写回来——请拨到关或写入内容',
  });

  items.push({
    kind: 'select',
    id: 'policy',
    label: '与官方 workspace baseline 的关系',
    value: policy,
    options: POLICIES.map((value) => ({ value, label: POLICY_LABEL[value] })),
    hint: '写 dsh-purge/workspace-policy.json；fallback 是插件默认',
  });

  items.push({ kind: 'heading', text: '按目录参与的指令文件' });
  items.push({
    kind: 'note',
    text: cwd !== ''
      ? `扫描起点：${cwd}（向上到 .git/.hg/.svn 根，最多 ${MAX_DEPTH} 层）`
      : '没取到会话目录，也没读到 dsh-purge/last-cwd.txt',
  });

  items.push({
    kind: 'rows',
    label: '候选文件',
    empty: '（当前目录链上没有 AGENTS.md / CLAUDE.md / *.local.md）',
    rows: candidates.map((item, index) => ({
      index,
      title: item.name,
      subtitle: `${item.dir} · ${formatBytes(item.size)}`,
      chips: selected.has(item.path) ? [{ text: '参与注入', tone: 'brand' }] : [],
      buttons: [{
        label: selected.has(item.path) ? '取消' : '选中',
        op: 'toggle-cwd',
        to: item.path,
        title: selected.has(item.path) ? '从注入里移除' : '加入注入',
      }],
    })),
  });

  items.push({
    kind: 'note',
    text: '勾选只在 prompt-inject.md 为空时生效（dsh-purge 的规则：有正文就不再叠加 cwd 规则）。',
  });

  items.push({
    kind: 'buttons',
    buttons: [{ op: 'rescan', label: '重新扫描' }],
  });

  items.push({ kind: 'heading', text: '代码补丁层 · 不在这里' });
  items.push({
    kind: 'note',
    tone: patch && Number(patch.patches_applied) > 0 ? 'ok' : 'warn',
    text: patch
      ? `补丁 ${Number(patch.patches_applied) || 0}/${Number(patch.patches_total) || 0} applied`
        + `${patch.asar_still_sealed ? ' · app.asar 仍密封（要点「应用」才会解包打补丁）' : ''}`
      : '读不到 /dsh-purge/status（插件未运行？）',
  });

  return { title: '上下文注入', refreshMs: 4000, items };
}

// ── 路由守卫（与 dsh-admin-channel 同一套）─────────────────────────────────

function sendJson(res, status, value) {
  if (res.headersSent === true || res.writableEnded === true) {
    res.destroy?.();
    return false;
  }
  let text;
  try {
    text = JSON.stringify(value);
  } catch {
    text = JSON.stringify({ error: '响应无法序列化为 JSON' });
    status = 500;
  }
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(text);
  return true;
}

const isLoopbackRequest = (req) => {
  const address = req.socket?.remoteAddress ?? '';
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
};

function isBrowserRequest(req) {
  const origin = req.headers.origin;
  if (typeof origin === 'string' && origin !== '') return true;
  const site = req.headers['sec-fetch-site'];
  return typeof site === 'string' && site !== '';
}

function rejectUnsafeRequest(req, res) {
  if (!isLoopbackRequest(req)) {
    sendJson(res, 403, { error: '仅接受本机回环请求' });
    return true;
  }
  if (isBrowserRequest(req)) {
    sendJson(res, 403, { error: 'cross-origin request rejected' });
    return true;
  }
  return false;
}

function readJsonBody(req) {
  return new Promise((resolveBody, rejectBody) => {
    const chunks = [];
    let size = 0;
    let done = false;
    const finish = (error, value) => {
      if (done) return;
      done = true;
      if (error) rejectBody(error);
      else resolveBody(value);
    };
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        finish(Object.assign(new Error('请求体过大'), { status: 413 }));
        req.destroy?.();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (text === '') return finish(null, {});
      try {
        const parsed = JSON.parse(text);
        finish(null, parsed !== null && typeof parsed === 'object' ? parsed : {});
      } catch (error) {
        finish(Object.assign(new Error(`请求体不是 JSON：${error.message}`), { status: 400 }));
      }
    });
    req.on('error', (error) => finish(error));
  });
}

// ── 插件主体 ────────────────────────────────────────────────────────────────

export function apply(ctx) {
  const log = (level, text) => {
    try {
      ctx.logger?.[level]?.(text);
    } catch { /* 日志失败不影响插件 */ }
  };

  const sessionIdOf = (req) => {
    try {
      return new URL(req.url, 'http://localhost').searchParams.get('sessionId') ?? '';
    } catch {
      return '';
    }
  };

  ctx.inject(['webServer'], (webCtx) => {
    const webServer = webCtx.get('webServer');
    if (webServer === undefined || webServer === null || typeof webServer.register !== 'function') {
      log('warn', 'dsh-inject-switch: webServer 没有 register，路由未注册');
      return;
    }

    const handleStatus = async (req, res) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') return sendJson(res, 405, { error: 'Method Not Allowed' });
      if (rejectUnsafeRequest(req, res)) return;
      return sendJson(res, 200, statusOf(ctx, sessionIdOf(req)));
    };

    const handleAction = async (req, res) => {
      if (req.method !== 'POST') return sendJson(res, 405, { error: 'Method Not Allowed' });
      if (rejectUnsafeRequest(req, res)) return;
      let body;
      try {
        body = await readJsonBody(req);
      } catch (error) {
        return sendJson(res, Number(error?.status) || 400, { error: error instanceof Error ? error.message : String(error) });
      }
      const enabled = typeof body.enabled === 'boolean' ? body.enabled : undefined;
      const result = setInject(enabled === undefined ? readInject().mode !== 'on' : enabled);
      if (result.ok !== true) return sendJson(res, 409, { error: result.error });
      return sendJson(res, 200, statusOf(ctx, typeof body.sessionId === 'string' ? body.sessionId : ''));
    };

    const handleMenuGet = async (req, res) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') return sendJson(res, 405, { error: 'Method Not Allowed' });
      if (rejectUnsafeRequest(req, res)) return;
      try {
        return sendJson(res, 200, await buildSpec(ctx, sessionIdOf(req)));
      } catch (error) {
        return sendJson(res, 500, { error: `菜单构建失败：${error instanceof Error ? error.message : String(error)}` });
      }
    };

    const handleMenuPost = async (req, res) => {
      if (req.method !== 'POST') return sendJson(res, 405, { error: 'Method Not Allowed' });
      if (rejectUnsafeRequest(req, res)) return;
      let body;
      try {
        body = await readJsonBody(req);
      } catch (error) {
        return sendJson(res, Number(error?.status) || 400, { error: error instanceof Error ? error.message : String(error) });
      }
      const sessionId = typeof body.sessionId === 'string' ? body.sessionId : '';
      const op = typeof body.op === 'string' ? body.op : '';
      try {
        if (op === 'set') {
          const id = typeof body.id === 'string' ? body.id : '';
          if (id === 'inject') {
            const result = setInject(body.value === true);
            if (result.ok !== true) return sendJson(res, 409, { error: result.error });
          } else if (id === 'policy') {
            writePolicy(String(body.value ?? ''));
          } else {
            return sendJson(res, 400, { error: `未知条目：${id}` });
          }
        } else if (op === 'toggle-cwd') {
          const target = typeof body.to === 'string' ? body.to.trim() : '';
          if (target === '') return sendJson(res, 400, { error: '缺少 to（文件绝对路径）' });
          const abs = resolve(target);
          const current = readSelections();
          writeSelections(current.includes(abs) ? current.filter((item) => item !== abs) : [...current, abs]);
        } else if (op === 'rescan') {
          // 无副作用：下面的 buildSpec 就是重扫。
        } else {
          return sendJson(res, 400, { error: `未知操作：${op}` });
        }
        return sendJson(res, 200, await buildSpec(ctx, sessionId));
      } catch (error) {
        return sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
      }
    };

    const register = (path, handler, label) => {
      webCtx.effect(() => webServer.register({
        kind: 'exact',
        path,
        handler: (req, res) => {
          Promise.resolve(handler(req, res)).catch((error) => {
            sendJson(res, 500, { error: `inject-switch 路由内部错误：${error instanceof Error ? error.message : String(error)}` });
          });
        },
      }), label);
    };

    register(`${ROUTE}/status`, handleStatus, 'dsh-inject-switch: status');
    register(`${ROUTE}/action`, handleAction, 'dsh-inject-switch: action');
    register(`${ROUTE}/menu`, (req, res) => (req.method === 'POST' ? handleMenuPost(req, res) : handleMenuGet(req, res)), 'dsh-inject-switch: menu');
    log('info', `dsh-inject-switch: 路由已注册 ${ROUTE}/{status,action,menu}`);
  });
}
