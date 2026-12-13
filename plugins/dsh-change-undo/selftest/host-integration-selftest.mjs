/**
 * Integration selftest for the dsh-change-undo host half.
 *
 * Drives the real plugin through the seams the Harness uses — session events,
 * tools/pre-execute, the three fs intent waterfalls, and the registered HTTP
 * routes — against a temporary workspace. No Cordis, no Harness, no port.
 *
 * Run: node selftest/host-integration-selftest.mjs
 */
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let passed = 0
let failed = 0
const failures = []

async function test(title, body) {
  try {
    await body()
    passed += 1
    console.log('  ok   ' + title)
  } catch (cause) {
    failed += 1
    failures.push({ title, cause })
    console.log('  FAIL ' + title + '\n       ' + (cause && cause.message ? cause.message : String(cause)))
  }
}

/** One host context the plugin can be installed into. */
function createHarness() {
  const routes = new Map()
  const listeners = new Map()
  const sessions = new Map()
  const records = new Map()
  const diffs = new Map()
  const service = {
    put(sessionId, seq, summary) { records.set(sessionId + ':' + seq, summary) },
    summary(sessionId, seq) { return records.get(sessionId + ':' + seq) },
    putDiff(sessionId, seq, index, diff) { diffs.set(sessionId + ':' + seq + ':' + index, diff) },
    diff(sessionId, seq, index) { return Promise.resolve(diffs.get(sessionId + ':' + seq + ':' + index)) },
  }
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    on(type, handler) {
      const list = listeners.get(type) ?? []
      list.push(handler)
      listeners.set(type, list)
    },
    effect(effect) { return effect() },
    get(name) { return name === 'workspaceChanges' ? service : undefined },
    fs: { processPath(target) { return target.path } },
    sessions: { get(id) { return sessions.get(id) } },
    webServer: {
      register(route) {
        if (routes.has(route.path)) throw new Error('duplicate route ' + route.path)
        routes.set(route.path, route)
        return () => { routes.delete(route.path) }
      },
    },
  }
  return {
    ctx, routes, service, sessions,
    async emit(type, ...args) {
      for (const handler of listeners.get(type) ?? []) await handler(...args)
    },
  }
}

/** A minimal IncomingMessage/ServerResponse pair. */
function callRoute(routes, method, url, options) {
  const settings = options ?? {}
  const path = url.split('?')[0]
  const route = routes.get(path)
  if (route === undefined) return Promise.resolve({ status: 404, payload: null })
  const body = settings.body === undefined ? '' : JSON.stringify(settings.body)
  const handlers = new Map()
  const req = {
    method, url,
    headers: { host: '127.0.0.1:3115', ...(settings.headers ?? {}) },
    on(event, callback) {
      const list = handlers.get(event) ?? []
      list.push(callback)
      handlers.set(event, list)
      return req
    },
    resume() {},
  }
  return new Promise((settle) => {
    let status = 0
    let payload = null
    const res = {
      headersSent: false,
      writeHead(code) { status = code; res.headersSent = true },
      end(text) { try { payload = JSON.parse(text) } catch { payload = text } ; settle({ status, payload }) },
    }
    const run = route.handler(req, res)
    // Feed the body on the next turn, after the handler attached its listeners.
    setTimeout(() => {
      for (const callback of handlers.get('data') ?? []) callback(Buffer.from(body))
      for (const callback of handlers.get('end') ?? []) callback()
    }, 0)
    Promise.resolve(run).catch((cause) => settle({ status: 0, payload: String(cause) }))
  })
}

const storeRoot = await mkdtemp(join(tmpdir(), 'dsh-undo-int-'))
process.env.DSH_HOME = storeRoot
const module = await import('../index.js')

/** Install a fresh plugin instance and a workspace. */
async function install() {
  const harness = createHarness()
  const workspace = await mkdtemp(join(storeRoot, 'ws-'))
  const session = { id: 'sess-' + Math.random().toString(36).slice(2, 8), header: { cwd: workspace } }
  harness.sessions.set(session.id, session)
  module.apply(harness.ctx, { gitHead: false, retentionDays: 1 })
  const exec = { agent: { session } }
  return { harness, workspace, session, exec }
}

const tick = () => new Promise((settle) => setTimeout(settle, 5))

console.log('dsh-change-undo host integration selftest')

await test('a recorded turn restores its file through the HTTP route', async () => {
  const { harness, workspace, session, exec } = await install()
  const file = join(workspace, 'a.txt')
  await writeFile(file, 'v1\n')

  await harness.emit('session/event', session, { type: 'turn/start', data: { turn: 1 } })
  await harness.emit('tools/pre-execute', exec, async () => 'continue')
  await harness.emit('fs/write-intent', { path: file }, exec, async () => ({ kind: 'write' }))
  await writeFile(file, 'v2\n')
  harness.service.put(session.id, 7, {
    turn: 1, cwd: workspace, total: 1, added: 1, deleted: 1,
    files: [{ path: 'a.txt', display: 'a.txt', added: 1, deleted: 1 }],
  })
  await harness.emit('session/event', session, { type: 'workspace/changes', seq: 7, data: { turn: 1 } })
  await harness.emit('session/event', session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  await tick()

  const health = await callRoute(harness.routes, 'GET', '/dsh-change-undo/health')
  assert.equal(health.status, 200)
  assert.equal(health.payload.ok, true)

  const status = await callRoute(harness.routes, 'GET', '/dsh-change-undo/status?sessionId=' + session.id + '&seq=7')
  assert.equal(status.status, 200)
  assert.equal(status.payload.available, true)
  assert.equal(status.payload.counts.ready, 1)
  assert.equal(status.payload.files[0].display, 'a.txt')

  const undo = await callRoute(harness.routes, 'POST', '/dsh-change-undo/undo', { body: { sessionId: session.id, seq: 7 } })
  assert.equal(undo.status, 200)
  assert.equal(undo.payload.counts.restored, 1)
  assert.equal(await readFile(file, 'utf8'), 'v1\n')
  const backup = join(undo.payload.trashDir, undo.payload.results[0].display)
  assert.ok(undo.payload.trashDir.length > 0)

  const redo = await callRoute(harness.routes, 'POST', '/dsh-change-undo/redo', { body: { sessionId: session.id, actionId: undo.payload.actionId } })
  assert.equal(redo.status, 200)
  assert.equal(redo.payload.counts.restored, 1)
  assert.equal(await readFile(file, 'utf8'), 'v2\n')
})

await test('a turn whose start was missed is still recorded and undoable', async () => {
  const { harness, workspace, session, exec } = await install()
  const file = join(workspace, 'b.txt')
  await writeFile(file, 'x1\n')
  // No turn/start: the plugin loaded while this turn was already running.
  await harness.emit('tools/pre-execute', exec, async () => 'continue')
  await harness.emit('fs/edit-intent', { path: file }, exec, async () => ({ kind: 'edit' }))
  await writeFile(file, 'x2\n')
  harness.service.put(session.id, 9, {
    turn: 5, cwd: workspace, total: 1, added: 1, deleted: 1,
    files: [{ path: 'b.txt', display: 'b.txt', added: 1, deleted: 1 }],
  })
  await harness.emit('session/event', session, { type: 'workspace/changes', seq: 9, data: { turn: 5 } })
  await harness.emit('session/event', session, { type: 'turn/end', data: { turn: 5, reason: { kind: 'completed' } } })
  await tick()

  const status = await callRoute(harness.routes, 'GET', '/dsh-change-undo/status?sessionId=' + session.id + '&seq=9')
  assert.equal(status.payload.available, true)
  assert.equal(status.payload.counts.ready, 1, 'the mid-turn capture must be adopted')
  assert.equal(status.payload.partial, true, 'a turn seen from the middle is flagged partial')
  const undo = await callRoute(harness.routes, 'POST', '/dsh-change-undo/undo', { body: { sessionId: session.id, seq: 9 } })
  assert.equal(undo.payload.counts.restored, 1)
  assert.equal(await readFile(file, 'utf8'), 'x1\n')
})

await test('a later edit is a conflict that only force overrides', async () => {
  const { harness, workspace, session, exec } = await install()
  const file = join(workspace, 'c.txt')
  await writeFile(file, 'c1\n')
  await harness.emit('session/event', session, { type: 'turn/start', data: { turn: 2 } })
  await harness.emit('tools/pre-execute', exec, async () => 'continue')
  await harness.emit('fs/write-intent', { path: file }, exec, async () => ({ kind: 'write' }))
  await writeFile(file, 'c2\n')
  harness.service.put(session.id, 11, {
    turn: 2, cwd: workspace, total: 1, added: 1, deleted: 1,
    files: [{ path: 'c.txt', display: 'c.txt', added: 1, deleted: 1 }],
  })
  await harness.emit('session/event', session, { type: 'workspace/changes', seq: 11, data: { turn: 2 } })
  await harness.emit('session/event', session, { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } })
  await tick()
  await writeFile(file, 'typed by hand\n')

  const status = await callRoute(harness.routes, 'GET', '/dsh-change-undo/status?sessionId=' + session.id + '&seq=11')
  assert.equal(status.payload.counts.conflicts, 1)
  const refused = await callRoute(harness.routes, 'POST', '/dsh-change-undo/undo', { body: { sessionId: session.id, seq: 11 } })
  assert.equal(refused.payload.counts.skipped, 1)
  assert.equal(await readFile(file, 'utf8'), 'typed by hand\n')
  const forced = await callRoute(harness.routes, 'POST', '/dsh-change-undo/undo', { body: { sessionId: session.id, seq: 11, force: true } })
  assert.equal(forced.payload.counts.restored, 1)
  assert.equal(await readFile(file, 'utf8'), 'c1\n')
})

await test('a reported file with no before-state is refused, not guessed at', async () => {
  const { harness, workspace, session } = await install()
  const file = join(workspace, 'shell-only.txt')
  await writeFile(file, 'made by a shell command\n')
  await harness.emit('session/event', session, { type: 'turn/start', data: { turn: 3 } })
  harness.service.put(session.id, 12, {
    turn: 3, cwd: workspace, total: 1, added: 1, deleted: 0,
    files: [{ path: 'shell-only.txt', display: 'shell-only.txt', added: 1, deleted: 0 }],
  })
  await harness.emit('session/event', session, { type: 'workspace/changes', seq: 12, data: { turn: 3 } })
  await harness.emit('session/event', session, { type: 'turn/end', data: { turn: 3, reason: { kind: 'completed' } } })
  await tick()
  const status = await callRoute(harness.routes, 'GET', '/dsh-change-undo/status?sessionId=' + session.id + '&seq=12')
  assert.equal(status.payload.counts.unrevertible, 1)
  const undo = await callRoute(harness.routes, 'POST', '/dsh-change-undo/undo', { body: { sessionId: session.id, seq: 12 } })
  assert.equal(undo.payload.counts.skipped, 1)
  assert.equal(await readFile(file, 'utf8'), 'made by a shell command\n')
})

await test('the session scope restores every recorded turn', async () => {
  const { harness, workspace, session, exec } = await install()
  const one = join(workspace, 'one.txt')
  const two = join(workspace, 'two.txt')
  await writeFile(one, '1-before\n')
  await harness.emit('session/event', session, { type: 'turn/start', data: { turn: 1 } })
  await harness.emit('tools/pre-execute', exec, async () => 'continue')
  await harness.emit('fs/write-intent', { path: one }, exec, async () => ({}))
  await writeFile(one, '1-after\n')
  harness.service.put(session.id, 21, { turn: 1, cwd: workspace, total: 1, added: 1, deleted: 1, files: [{ path: 'one.txt', display: 'one.txt', added: 1, deleted: 1 }] })
  await harness.emit('session/event', session, { type: 'workspace/changes', seq: 21, data: { turn: 1 } })
  await harness.emit('session/event', session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })

  await harness.emit('session/event', session, { type: 'turn/start', data: { turn: 2 } })
  await harness.emit('tools/pre-execute', exec, async () => 'continue')
  await harness.emit('fs/write-intent', { path: two }, exec, async () => ({}))
  await writeFile(two, '2-new\n')
  harness.service.put(session.id, 22, { turn: 2, cwd: workspace, total: 1, added: 1, deleted: 0, files: [{ path: 'two.txt', display: 'two.txt', added: 1, deleted: 0 }] })
  await harness.emit('session/event', session, { type: 'workspace/changes', seq: 22, data: { turn: 2 } })
  await harness.emit('session/event', session, { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } })
  await tick()

  const status = await callRoute(harness.routes, 'GET', '/dsh-change-undo/status?sessionId=' + session.id + '&seq=22&scope=session')
  assert.equal(status.payload.files.length, 2)
  const undo = await callRoute(harness.routes, 'POST', '/dsh-change-undo/undo', { body: { sessionId: session.id, seq: 22, scope: 'session' } })
  assert.equal(undo.payload.counts.restored, 1)
  assert.equal(undo.payload.counts.deleted, 1)
  assert.equal(await readFile(one, 'utf8'), '1-before\n')
  await assert.rejects(stat(two))
})

await test('cross-origin writes are refused and unknown sessions are 404', async () => {
  const { harness, session } = await install()
  const hostile = await callRoute(harness.routes, 'POST', '/dsh-change-undo/undo', {
    body: { sessionId: session.id, seq: 1 },
    headers: { origin: 'http://evil.example', host: '127.0.0.1:3115' },
  })
  assert.equal(hostile.status, 403)
  const missing = await callRoute(harness.routes, 'POST', '/dsh-change-undo/undo', { body: { sessionId: 'nope', seq: 1 } })
  assert.equal(missing.status, 404)
  const method = await callRoute(harness.routes, 'GET', '/dsh-change-undo/undo')
  assert.equal(method.status, 405)
})

await test('a finished turn stays undoable after the Host restarts', async () => {
  const { harness, workspace, session, exec } = await install()
  const file = join(workspace, 'persist.txt')
  await writeFile(file, 'before\n')
  await harness.emit('session/event', session, { type: 'turn/start', data: { turn: 4 } })
  await harness.emit('tools/pre-execute', exec, async () => 'continue')
  await harness.emit('fs/write-intent', { path: file }, exec, async () => ({}))
  await writeFile(file, 'after\n')
  harness.service.put(session.id, 31, {
    turn: 4, cwd: workspace, total: 1, added: 1, deleted: 1,
    files: [{ path: 'persist.txt', display: 'persist.txt', added: 1, deleted: 1 }],
  })
  await harness.emit('session/event', session, { type: 'workspace/changes', seq: 31, data: { turn: 4 } })
  await harness.emit('session/event', session, { type: 'turn/end', data: { turn: 4, reason: { kind: 'completed' } } })
  await tick()

  // A brand-new Host process: fresh context and a service that knows nothing.
  const second = createHarness()
  second.sessions.set(session.id, session)
  module.apply(second.ctx, { gitHead: false, retentionDays: 1 })
  const status = await callRoute(second.routes, 'GET', '/dsh-change-undo/status?sessionId=' + session.id + '&seq=31')
  assert.equal(status.payload.available, true, 'the new instance must hydrate the record')
  assert.equal(status.payload.counts.ready, 1, 'the before-copy must come back from disk')
  assert.equal(status.payload.files[0].display, 'persist.txt')
  const undo = await callRoute(second.routes, 'POST', '/dsh-change-undo/undo', { body: { sessionId: session.id, seq: 31 } })
  assert.equal(undo.payload.counts.restored, 1)
  assert.equal(await readFile(file, 'utf8'), 'before\n')
})

await test('a turn the plugin never recorded is undone from the Host comparison', async () => {
  const { harness, workspace, session } = await install()
  const file = join(workspace, 'legacy.txt')
  await writeFile(file, 'line1\nCHANGED\nline3\n')
  harness.service.put(session.id, 55, {
    turn: 9, cwd: workspace, total: 1, added: 1, deleted: 1,
    files: [{ path: 'legacy.txt', display: 'legacy.txt', added: 1, deleted: 1 }],
  })
  harness.service.putDiff(session.id, 55, 0, {
    kind: 'text', path: 'legacy.txt', display: 'legacy.txt', before: true, after: true, coarse: false,
    hunks: [{ oldStart: 1, oldLines: 3, newStart: 1, newLines: 3, lines: [' line1', '-line2', '+CHANGED', ' line3'] }],
  })

  const status = await callRoute(harness.routes, 'GET', '/dsh-change-undo/status?sessionId=' + session.id + '&seq=55')
  assert.equal(status.payload.available, true, 'the comparison makes the turn undoable')
  assert.equal(status.payload.derived, 'diff')
  assert.equal(status.payload.counts.ready, 1)

  const undo = await callRoute(harness.routes, 'POST', '/dsh-change-undo/undo', { body: { sessionId: session.id, seq: 55 } })
  assert.equal(undo.payload.counts.restored, 1)
  assert.equal(await readFile(file, 'utf8'), 'line1\nline2\nline3\n')
})

await test('a comparison that no longer matches the file refuses to write', async () => {
  const { harness, workspace, session } = await install()
  const file = join(workspace, 'moved.txt')
  await writeFile(file, 'line1\nEDITED BY HAND\nline3\n')
  harness.service.put(session.id, 56, {
    turn: 10, cwd: workspace, total: 1, added: 1, deleted: 1,
    files: [{ path: 'moved.txt', display: 'moved.txt', added: 1, deleted: 1 }],
  })
  harness.service.putDiff(session.id, 56, 0, {
    kind: 'text', path: 'moved.txt', display: 'moved.txt', before: true, after: true, coarse: false,
    hunks: [{ oldStart: 1, oldLines: 3, newStart: 1, newLines: 3, lines: [' line1', '-line2', '+CHANGED', ' line3'] }],
  })
  const undo = await callRoute(harness.routes, 'POST', '/dsh-change-undo/undo', { body: { sessionId: session.id, seq: 56 } })
  assert.equal(undo.payload.counts.failed, 1)
  assert.match(String(undo.payload.results[0].reason), /comparison-mismatch/)
  assert.equal(await readFile(file, 'utf8'), 'line1\nEDITED BY HAND\nline3\n')
})

console.log('')
console.log('passed ' + passed + ', failed ' + failed)
if (failed > 0) {
  for (const failure of failures) {
    console.log('')
    console.log(failure.title)
    console.log(failure.cause && failure.cause.stack ? failure.cause.stack : String(failure.cause))
  }
  process.exitCode = 1
} else {
  await rm(storeRoot, { recursive: true, force: true }).catch(() => {})
}
