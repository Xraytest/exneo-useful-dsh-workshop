/**
 * Offline selftest for the dsh-change-undo host half.
 *
 * Exercises the recording and rollback engine directly against a temporary
 * workspace: captures taken before an edit, plan classification, execution
 * with trashed backups, conflict refusal, forced overwrite, redo, binary and
 * oversized handling, and session-wide aggregation.
 *
 * Run: node selftest/engine-selftest.mjs
 */
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { __test } from '../index.js'

const { SessionRuntime, buildPlan, executePlan, createStore, captureFile, looksBinary, sha256, isInside } = __test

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

const settings = { maxFileBytes: 4096, maxFiles: 500, gitTimeoutMs: 5000, gitHead: false, retentionDays: 1 }

/** A runtime bound to a temporary workspace and store. */
async function makeRuntime(service) {
  const base = await mkdtemp(join(tmpdir(), 'dsh-undo-test-'))
  const workspace = join(base, 'ws')
  await mkdir(workspace, { recursive: true })
  const store = createStore(join(base, 'store'))
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    get(name) { return name === 'workspaceChanges' ? service : undefined },
  }
  const session = { id: 'sess-' + Math.random().toString(36).slice(2, 8), header: { cwd: workspace } }
  const runtime = new SessionRuntime(ctx, settings, store, session)
  return { base, workspace, store, runtime, service }
}

/** Register a turn and announce its change event. */
function openTurn(runtime, turn, seq, summary) {
  runtime.startTurn(turn)
  if (summary !== undefined) {
    const svc = runtime.ctx.get('workspaceChanges')
    if (svc !== undefined) svc.put(runtime.id, seq, summary)
  }
  runtime.noteChanges(seq, turn)
  return runtime.turns.get(turn)
}

/** A stand-in for the Host workspace-changes service. */
function fakeService() {
  const records = new Map()
  return {
    put(sessionId, seq, summary) { records.set(sessionId + ':' + seq, summary) },
    summary(sessionId, seq) { return records.get(sessionId + ':' + seq) },
    diff() { return Promise.resolve(undefined) },
  }
}

console.log('dsh-change-undo engine selftest')

await test('restores an edited file and keeps the overwritten bytes as a backup', async () => {
  const { workspace, runtime } = await makeRuntime()
  const file = join(workspace, 'a.txt')
  await writeFile(file, 'before\n')
  const turn = openTurn(runtime, 1, 10)
  await runtime.capture(turn, file)
  await writeFile(file, 'after\n')
  await runtime.finish(turn)
  const plan = await buildPlan(runtime, 'turn', 10)
  assert.equal(plan.files.length, 1)
  assert.equal(plan.files[0].state, 'ready')
  assert.equal(plan.files[0].action, 'restore')
  const outcome = await executePlan(runtime, plan, { scope: 'turn', seq: 10 })
  assert.equal(outcome.counts.restored, 1)
  assert.equal(await readFile(file, 'utf8'), 'before\n')
  const backup = await readFile(join(outcome.action.trashDir, outcome.action.entries[0].backup), 'utf8')
  assert.equal(backup, 'after\n')
})

await test('deletes a file the turn created', async () => {
  const { workspace, runtime } = await makeRuntime()
  const file = join(workspace, 'new.txt')
  const turn = openTurn(runtime, 1, 11)
  await runtime.capture(turn, file)
  await writeFile(file, 'created\n')
  await runtime.finish(turn)
  const plan = await buildPlan(runtime, 'turn', 11)
  assert.equal(plan.files[0].action, 'delete')
  const outcome = await executePlan(runtime, plan, { scope: 'turn', seq: 11 })
  assert.equal(outcome.counts.deleted, 1)
  await assert.rejects(stat(file))
})

await test('refuses to overwrite content changed after the turn unless forced', async () => {
  const { workspace, runtime } = await makeRuntime()
  const file = join(workspace, 'b.txt')
  await writeFile(file, 'v1\n')
  const turn = openTurn(runtime, 1, 12)
  await runtime.capture(turn, file)
  await writeFile(file, 'v2\n')
  await runtime.finish(turn)
  await writeFile(file, 'typed by the user\n')
  const plan = await buildPlan(runtime, 'turn', 12)
  assert.equal(plan.files[0].state, 'conflict')
  const refused = await executePlan(runtime, plan, { scope: 'turn', seq: 12 })
  assert.equal(refused.counts.skipped, 1)
  assert.equal(await readFile(file, 'utf8'), 'typed by the user\n')
  const forced = await executePlan(runtime, plan, { scope: 'turn', seq: 12, force: true })
  assert.equal(forced.counts.restored, 1)
  assert.equal(await readFile(file, 'utf8'), 'v1\n')
})

await test('redo puts the undone content back', async () => {
  const { workspace, runtime } = await makeRuntime()
  const file = join(workspace, 'c.txt')
  await writeFile(file, 'old\n')
  const turn = openTurn(runtime, 1, 13)
  await runtime.capture(turn, file)
  await writeFile(file, 'new\n')
  await runtime.finish(turn)
  const plan = await buildPlan(runtime, 'turn', 13)
  const outcome = await executePlan(runtime, plan, { scope: 'turn', seq: 13 })
  assert.equal(await readFile(file, 'utf8'), 'old\n')
  const action = runtime.actions.get(outcome.action.id)
  assert.ok(action)
  const buffer = await readFile(join(action.trashDir, action.entries[0].backup))
  await writeFile(file, buffer)
  assert.equal(await readFile(file, 'utf8'), 'new\n')
})

await test('a file larger than the capture bound is reported, not guessed at', async () => {
  const { workspace, store } = await makeRuntime()
  const file = join(workspace, 'big.bin')
  await writeFile(file, Buffer.alloc(8192, 65))
  const capture = await captureFile(file, { store, maxFileBytes: 4096 })
  assert.equal(capture.kind, 'oversized')
})

await test('binary content round-trips byte for byte', async () => {
  const { workspace, store } = await makeRuntime()
  const file = join(workspace, 'blob.bin')
  const original = Buffer.from([0, 1, 2, 255, 254, 0, 65])
  await writeFile(file, original)
  const capture = await captureFile(file, { store, maxFileBytes: 4096 })
  assert.equal(capture.kind, 'file')
  assert.equal(capture.binary, true)
  assert.ok(looksBinary(original))
  const restored = await store.get(capture.sha)
  assert.deepEqual([...restored], [...original])
})

await test('session scope aggregates every recorded turn', async () => {
  const { workspace, runtime } = await makeRuntime()
  const first = join(workspace, 'one.txt')
  const second = join(workspace, 'two.txt')
  await writeFile(first, 'one-before\n')
  const turnOne = openTurn(runtime, 1, 21)
  await runtime.capture(turnOne, first)
  await writeFile(first, 'one-after\n')
  await runtime.finish(turnOne)
  const turnTwo = openTurn(runtime, 2, 22)
  await runtime.capture(turnTwo, second)
  await writeFile(second, 'two-after\n')
  await runtime.finish(turnTwo)
  const plan = await buildPlan(runtime, 'session', 22)
  const displays = plan.files.map((entry) => entry.display).sort()
  assert.deepEqual(displays, ['one.txt', 'two.txt'])
  const outcome = await executePlan(runtime, plan, { scope: 'session', seq: 22 })
  assert.equal(outcome.counts.restored, 1)
  assert.equal(outcome.counts.deleted, 1)
  assert.equal(await readFile(first, 'utf8'), 'one-before\n')
  await assert.rejects(stat(second))
})

await test('the Host change summary supplies the file list and the line counts', async () => {
  const service = fakeService()
  const { workspace, runtime } = await makeRuntime(service)
  const file = join(workspace, 'listed.txt')
  await writeFile(file, 'start\n')
  const turn = openTurn(runtime, 1, 31, {
    turn: 1, cwd: workspace, total: 2, added: 5, deleted: 2,
    files: [
      { path: 'listed.txt', display: 'listed.txt', added: 3, deleted: 1 },
      { path: 'touched-by-shell.txt', display: 'touched-by-shell.txt', added: 2, deleted: 1 },
    ],
  })
  await runtime.capture(turn, file)
  await writeFile(file, 'changed\n')
  await runtime.finish(turn)
  const plan = await buildPlan(runtime, 'turn', 31)
  assert.equal(plan.files.length, 2)
  const listed = plan.files.find((entry) => entry.display === 'listed.txt')
  assert.equal(listed.state, 'ready')
  assert.equal(listed.added, 3)
  const shell = plan.files.find((entry) => entry.display === 'touched-by-shell.txt')
  assert.equal(shell.state, 'unrevertible')
  assert.equal(shell.reason, 'no-before-state')
  const outcome = await executePlan(runtime, plan, { scope: 'turn', seq: 31 })
  assert.equal(outcome.counts.restored, 1)
  assert.equal(outcome.counts.skipped, 1)
})

await test('a file already back at its before-state is a no-op', async () => {
  const { workspace, runtime } = await makeRuntime()
  const file = join(workspace, 'same.txt')
  const turn = openTurn(runtime, 1, 41)
  await runtime.capture(turn, file)
  await runtime.finish(turn)
  const plan = await buildPlan(runtime, 'turn', 41)
  assert.equal(plan.files[0].state, 'noop')
  const outcome = await executePlan(runtime, plan, { scope: 'turn', seq: 41 })
  assert.equal(outcome.counts.noop, 1)
})

await test('path helpers behave', async () => {
  assert.equal(isInside('C:/a', 'C:/a/b'), true)
  assert.equal(isInside('C:/a', 'C:/a'), false)
  assert.equal(isInside('C:/a', 'C:/b'), false)
  assert.equal(sha256('x').length, 64)
})

await test('a recorded comparison reverses back to the turn-start text', async () => {
  const { reconstructBefore } = __test
  const diff = {
    kind: 'text', path: 'x', display: 'x', before: true, after: true, coarse: false,
    hunks: [{ oldStart: 1, oldLines: 3, newStart: 1, newLines: 3, lines: [' line1', '-line2', '+CHANGED', ' line3'] }],
  }
  const rebuilt = reconstructBefore(diff, 'line1\nCHANGED\nline3\n')
  assert.equal(rebuilt.ok, true)
  assert.equal(rebuilt.text, 'line1\nline2\nline3\n')
})

await test('an insertion-only comparison reverses to the shorter text', async () => {
  const { reconstructBefore } = __test
  const diff = {
    kind: 'text', path: 'x', display: 'x', before: true, after: true, coarse: false,
    hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 2, lines: [' a', '+b'] }],
  }
  const rebuilt = reconstructBefore(diff, 'a\nb\n')
  assert.equal(rebuilt.ok, true)
  assert.equal(rebuilt.text, 'a\n')
})

await test('a deleted file reverses to its whole content', async () => {
  const { reconstructBefore } = __test
  const diff = {
    kind: 'text', path: 'x', display: 'x', before: true, after: false, coarse: false,
    hunks: [{ oldStart: 1, oldLines: 2, newStart: 1, newLines: 0, lines: ['-gone', '-lines'] }],
  }
  const rebuilt = reconstructBefore(diff, '')
  assert.equal(rebuilt.ok, true)
  assert.equal(rebuilt.text, 'gone\nlines\n')
})

await test('a moved file refuses to reverse instead of guessing', async () => {
  const { reconstructBefore } = __test
  const diff = {
    kind: 'text', path: 'x', display: 'x', before: true, after: true, coarse: false,
    hunks: [{ oldStart: 1, oldLines: 3, newStart: 1, newLines: 3, lines: [' line1', '-line2', '+CHANGED', ' line3'] }],
  }
  const rebuilt = reconstructBefore(diff, 'line1\nSOMETHING ELSE\nline3\n')
  assert.equal(rebuilt.ok, false)
  assert.equal(rebuilt.reason, 'content-moved')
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
}
