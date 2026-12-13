/**
 * Offline selftest for the dsh-change-undo browser half.
 *
 * Runs the real client bundle against a stub module loader, a stub React with
 * just enough hook machinery to render and re-render the strip, and a stub
 * fetch that answers the three host routes. No browser, no Harness.
 *
 * Run: node selftest/client-selftest.mjs
 */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const clientPath = join(here, '..', 'client.js')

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

/* ------------------------------ stub browser ------------------------------ */

const styleTags = []
globalThis.window = {
  __ModuleLoader__: {
    load(definition) {
      globalThis.window.__loaded = definition
    },
  },
}
globalThis.document = {
  head: { appendChild(tag) { styleTags.push(tag) } },
  createElement() { return { dataset: {}, textContent: '' } },
  querySelectorAll() { return [] },
}

/* -------------------------------- stub React ------------------------------ */

function createHookRuntime() {
  const instances = new Map()
  let slots = []
  let cursor = 0
  let dirty = false
  const React = {
    createElement(type, props, ...children) {
      return { type, props: props || {}, children: children.flat(4) }
    },
    useState(initial) {
      const index = cursor++
      if (slots[index] === undefined) slots[index] = { value: typeof initial === 'function' ? initial() : initial }
      const slot = slots[index]
      const set = (next) => {
        const value = typeof next === 'function' ? next(slot.value) : next
        if (value !== slot.value) {
          slot.value = value
          dirty = true
        }
      }
      return [slot.value, set]
    },
    useEffect(effect, deps) {
      const index = cursor++
      const slot = slots[index] === undefined ? (slots[index] = { deps: undefined, cleanup: undefined }) : slots[index]
      const changed = slot.deps === undefined || !deps || deps.length !== slot.deps.length || deps.some((entry, at) => entry !== slot.deps[at])
      if (!changed) return
      if (typeof slot.cleanup === 'function') slot.cleanup()
      slot.deps = deps
      slot.cleanup = effect()
    },
    useMemo(factory) { return factory() },
    useCallback(memo) { return memo },
    useRef(value) {
      const index = cursor++
      if (slots[index] === undefined) slots[index] = { value: { current: value } }
      return slots[index].value
    },
  }
  const begin = (key) => {
    if (!instances.has(key)) instances.set(key, [])
    slots = instances.get(key)
    cursor = 0
    dirty = false
  }
  return { React, begin, isDirty: () => dirty }
}

const flush = () => new Promise((settle) => setTimeout(settle, 0))

/**
 * Render one component instance to a stable tree, letting resolved promises
 * re-render it. Each key owns its own hook slots, like a mounted component.
 * @param key - the instance key.
 * @param component - function component.
 * @param props - its props.
 */
async function render(key, component, props) {
  let tree = null
  for (let tick = 0; tick < 16; tick += 1) {
    ReactStub.begin(key)
    tree = component(props)
    await flush()
    if (ReactStub.isDirty() !== true) {
      ReactStub.begin(key)
      const again = component(props)
      await flush()
      if (ReactStub.isDirty() !== true) return again
    }
  }
  return tree
}

/* -------------------------------- tree utils ------------------------------ */

function textOf(node) {
  if (node === null || node === undefined || node === false) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (typeof node.type === 'function') return textOf(node.type(node.props))
  return textOf(node.children)
}

function walk(node, visit) {
  if (node === null || node === undefined || typeof node !== 'object') return
  if (Array.isArray(node)) { for (const child of node) walk(child, visit); return }
  visit(node)
  for (const child of node.children) walk(child, visit)
}

function buttons(tree) {
  const found = []
  walk(tree, (node) => { if (node.type === 'button') found.push(node) })
  return found
}

function buttonByText(tree, needle) {
  return buttons(tree).find((button) => textOf(button).includes(needle))
}

function classes(tree) {
  const found = new Set()
  walk(tree, (node) => { if (node.props && typeof node.props.className === 'string') found.add(node.props.className) })
  return found
}

/* --------------------------------- fixtures ------------------------------- */

const summary = {
  ok: true,
  available: true,
  scope: 'turn',
  turn: 3,
  seq: 42,
  cwd: 'D:/work',
  files: [
    { path: 'D:/work/a.js', display: 'a.js', added: 5, deleted: 1, source: 'capture', action: 'restore', state: 'ready', reason: null },
    { path: 'D:/work/b.js', display: 'b.js', added: 2, deleted: 0, source: 'capture', action: 'restore', state: 'ready', reason: null },
  ],
  counts: { files: 2, ready: 2, conflicts: 0, unrevertible: 0, noop: 0 },
  session: { turns: 2 },
  lastUndo: null,
}

function statusWith(files, counts, session) {
  return {
    ok: true, available: true, scope: 'turn', turn: 3, seq: 42, cwd: 'D:/work',
    files, counts, session: session || { turns: 1 }, lastUndo: null,
  }
}

let statusPayload = summary
const posts = []

globalThis.fetch = async (url, options) => {
  const target = String(url)
  const body = options && typeof options.body === 'string' ? JSON.parse(options.body) : null
  if (target.startsWith('/dsh-change-undo/status')) {
    return { ok: true, status: 200, json: async () => statusPayload }
  }
  if (target.startsWith('/dsh-change-undo/undo')) {
    posts.push({ route: 'undo', body })
    return {
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        actionId: 'action-1',
        trashDir: 'C:/store/trash/stamp',
        counts: { restored: 2, deleted: 0, skipped: 0, failed: 0, noop: 0 },
        results: [
          { path: 'D:/work/a.js', display: 'a.js', outcome: 'restored' },
          { path: 'D:/work/b.js', display: 'b.js', outcome: 'restored' },
        ],
      }),
    }
  }
  if (target.startsWith('/dsh-change-undo/redo')) {
    posts.push({ route: 'redo', body })
    return { ok: true, status: 200, json: async () => ({ ok: true, results: [], counts: { restored: 2, deleted: 0, failed: 0 } }) }
  }
  return { ok: false, status: 404, json: async () => ({ ok: false, error: 'not found' }) }
}

/* ---------------------------------- load ---------------------------------- */

await import(pathToFileURL(clientPath).href)
const loaded = globalThis.window.__loaded
const factory = loaded.factory
const ReactStub = createHookRuntime()
const module = factory((name) => {
  if (name === 'react') return ReactStub.React
  throw new Error('unexpected require: ' + name)
})

/* ---------------------------------- tests --------------------------------- */

console.log('dsh-change-undo client selftest')

await test('the bundle registers itself under its plugin id', async () => {
  assert.equal(loaded.id, 'dsh-change-undo')
  assert.equal(module.name, 'dsh-change-undo')
  assert.deepEqual(module.inject, ['slots', 'locale', 'uiConversation'])
  const text = await readFile(clientPath, 'utf8')
  assert.ok(text.includes('window.__ModuleLoader__.load('))
  assert.ok(text.includes('conversation.chat.turnTail'))
})

await test('apply registers styles, dictionaries, turn data, and the tail strip', async () => {
  const registrations = { slots: [], locales: [], definitions: [] }
  const ctx = {
    get(name) {
      if (name === 'slots') {
        return {
          inject(target, factory2) { factory2() },
          register(definition, component) {
            registrations.slots.push({ definition, component })
            return () => {}
          },
        }
      }
      if (name === 'uiConversation') return { events: { register(definition) { registrations.definitions.push(definition) } } }
      return undefined
    },
    effect(effect) { return effect() },
    locale: { register(namespace, dictionaries) { registrations.locales.push({ namespace, dictionaries }) } },
  }
  module.apply(ctx)
  assert.equal(registrations.locales.length, 1)
  assert.equal(registrations.locales[0].namespace, 'dsh-change-undo')
  assert.equal(registrations.definitions.length, 1)
  assert.equal(registrations.slots.length, 1)
  const slot = registrations.slots[0]
  assert.equal(slot.definition.name, 'conversation.chat.turnTail')
  assert.equal(slot.definition.order, 1)
  assert.equal(slot.definition.locale, 'dsh-change-undo')
  assert.equal(typeof slot.component, 'function')
  assert.ok(styleTags.length >= 1, 'a style tag should be installed')
})

await test('decide() hides empty plans and directs clean ones', async () => {
  const { decide, actionable } = module.__test
  assert.equal(decide(undefined), 'hidden')
  assert.equal(decide({ available: false }), 'hidden')
  assert.equal(decide(statusWith([], { files: 0, ready: 0, conflicts: 0, unrevertible: 0, noop: 0 })), 'hidden')
  assert.equal(decide(summary), 'review', 'every undo goes through the list')
  assert.equal(decide({ ...summary, partial: true }), 'review', 'a partial record is still offered')
  assert.equal(decide(statusWith(summary.files, { files: 2, ready: 1, conflicts: 1, unrevertible: 0, noop: 0 })), 'review')
  assert.equal(decide(statusWith(summary.files, { files: 2, ready: 1, conflicts: 0, unrevertible: 1, noop: 0 })), 'review')
  assert.equal(actionable(summary).length, 2)
})

await test('the turn-data definition carries the change sequence', async () => {
  const definition = module.__test.changeUndoDefinition
  const start = definition.start({}, { event: { type: 'turn/start', data: { turn: 4 } }, role: 'start' })
  assert.equal(start.turn, 4)
  assert.equal(start.seq, null)
  assert.equal(definition.buildLocationData({ state: { turn: 4, seq: null } }, 'turn', undefined), null)
  const update = definition.update({ state: start }, { event: { type: 'workspace/changes', seq: 77 }, role: 'update' })
  assert.equal(update.seq, 77)
  const location = definition.buildLocationData({ state: update }, 'turn', undefined)
  assert.deepEqual([location.kind, location.turn, location.key, location.value.seq], ['turn', 4, 'changeUndo', 77])
  const again = definition.buildLocationData({ state: update }, 'turn', location)
  assert.equal(again, location, 'the same announcement must reuse the location')
})

await test('one click expands the list, the confirm undoes, and a way back exists', async () => {
  statusPayload = summary
  posts.length = 0
  const props = {
    sessionId: 'sess-1',
    turn: { turn: 3, data: { get: () => ({ seq: 42 }) } },
    t: (key, params) => key + (params ? '(' + JSON.stringify(params) + ')' : ''),
  }
  const tree = await render('clean-turn', findComponent(), props)
  assert.ok(tree, 'the strip should render')
  assert.ok(classes(tree).has('cu-root'))
  assert.ok(textOf(tree).includes('undo.labelMany'), 'the count label comes from the dictionary')
  assert.equal(classes(tree).has('cu-panel'), false, 'the list stays folded until asked for')
  const opener = buttonByText(tree, 'undo.review')
  assert.ok(opener, 'the strip offers to open the list')
  await opener.props.onClick()
  const opened = await render('clean-turn', findComponent(), props)
  assert.ok(classes(opened).has('cu-panel'), 'one click expands the list')
  const primary = buttons(opened).find((button) => button.props['data-tone'] === 'danger')
  assert.ok(primary, 'the list carries the confirm button')
  assert.equal(primary.props.disabled, false, 'ready files are preselected')
  await primary.props.onClick()
  await flush()
  const posted = posts.find((entry) => entry.route === 'undo')
  assert.ok(posted, 'clicking posts the undo')
  assert.equal(posted.body.sessionId, 'sess-1')
  assert.equal(posted.body.seq, 42)
  assert.equal(posted.body.scope, 'turn')
  assert.equal(posted.body.force, false)
  assert.deepEqual(posted.body.paths.sort(), ['D:/work/a.js', 'D:/work/b.js'])
  const after = await render('clean-turn', findComponent(), props)
  assert.ok(textOf(after).includes('undo.doneRestored'), 'the result summary replaces the label')
  const back = buttonByText(after, 'undo.undone')
  assert.ok(back, 'the undo can be undone')
  await back.props.onClick()
  await flush()
  assert.ok(posts.some((entry) => entry.route === 'redo' && entry.body.actionId === 'action-1'))
})

await test('a conflicting turn opens the review list and forces deliberately', async () => {
  statusPayload = statusWith(
    [{ path: 'D:/work/a.js', display: 'a.js', added: 1, deleted: 0, source: 'capture', action: 'restore', state: 'conflict', reason: 'changed-since-turn' }],
    { files: 1, ready: 0, conflicts: 1, unrevertible: 0, noop: 0 },
  )
  posts.length = 0
  const props = {
    sessionId: 'sess-2',
    turn: { turn: 3, data: { get: () => ({ seq: 43 }) } },
    t: (key, params) => key + (params ? '(' + JSON.stringify(params) + ')' : ''),
  }
  const tree = await render('conflict-turn', findComponent(), props)
  const opener = buttonByText(tree, 'undo.review')
  assert.ok(opener, 'the strip renders folded')
  await opener.props.onClick()
  const opened = await render('conflict-turn', findComponent(), props)
  assert.ok(classes(opened).has('cu-panel'), 'clicking expands it')
  const confirm = buttonByText(opened, 'undo.confirmForce')
  assert.ok(confirm, 'the force action is labelled for what it does')
  await confirm.props.onClick()
  await flush()
  const posted = posts.find((entry) => entry.route === 'undo')
  assert.equal(posted.body.force, true)
})

await test('a turn with nothing undoable shows no strip', async () => {
  statusPayload = statusWith(
    [{ path: 'D:/work/c.txt', display: 'c.txt', added: 0, deleted: 0, source: 'none', action: 'skip', state: 'unrevertible', reason: 'no-before-state' }],
    { files: 1, ready: 0, conflicts: 0, unrevertible: 1, noop: 0 },
  )
  const props = {
    sessionId: 'sess-3',
    turn: { turn: 3, data: { get: () => ({ seq: 44 }) } },
    t: (key, params) => key + (params ? '(' + JSON.stringify(params) + ')' : ''),
  }
  const tree = await render('unrevertible-turn', findComponent(), props)
  assert.equal(tree, null, 'an all-unrevertible turn renders nothing')

  statusPayload = {
    ...statusWith(
      [
        { path: 'D:/work/gone.txt', display: 'gone.txt', added: 1, deleted: 0, source: 'none', action: 'skip', state: 'unrevertible', reason: 'no-before-state' },
        { path: 'D:/work/ok.txt', display: 'ok.txt', added: 1, deleted: 0, source: 'capture', action: 'restore', state: 'ready', reason: null },
      ],
      { files: 2, ready: 1, conflicts: 0, unrevertible: 1, noop: 0 },
    ),
    partial: true,
  }
  const mixedFolded = await render('mixed-turn', findComponent(), props)
  const mixedOpener = buttonByText(mixedFolded, 'undo.review')
  assert.ok(mixedOpener, 'a mixed turn still starts folded')
  await mixedOpener.props.onClick()
  const mixed = await render('mixed-turn', findComponent(), props)
  assert.ok(classes(mixed).has('cu-panel'), 'a mixed turn lists its files when asked')
  assert.ok(textOf(mixed).includes('undo.unrevertible'), 'the refused file is labelled')
  assert.ok(textOf(mixed).includes('undo.partialNote'), 'an incomplete record says so')
})

await test('a session with several turns offers the session-wide undo', async () => {
  statusPayload = statusWith(summary.files, summary.counts, { turns: 3 })
  const props = {
    sessionId: 'sess-4',
    turn: { turn: 3, data: { get: () => ({ seq: 45 }) } },
    t: (key, params) => key + (params ? '(' + JSON.stringify(params) + ')' : ''),
  }
  const tree = await render('session-turn', findComponent(), props)
  const review = buttonByText(tree, 'undo.review')
  assert.ok(review, 'the review button exists')
  await review.props.onClick()
  await flush()
  const next = await render('session-turn', findComponent(), props)
  assert.ok(textOf(next).includes('undo.sessionLabel'), 'the session-wide action appears')
})

await test('both dictionaries carry the same keys', async () => {
  const { STRINGS } = module.__test
  for (const key of Object.keys(STRINGS)) assert.equal(STRINGS[key].length, 2, key)
  const zh = Object.keys(module.__test.STRINGS).length
  assert.ok(zh > 20)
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

/** The component apply() registered, captured on first use. */
function findComponent() {
  if (globalThis.__undoComponent !== undefined) return globalThis.__undoComponent
  const registrations = []
  module.apply({
    get(name) {
      if (name === 'slots') return { inject(_target, factory2) { factory2() }, register(definition, component) { registrations.push(component); return () => {} } }
      if (name === 'uiConversation') return { events: { register() {} } }
      return undefined
    },
    effect(effect) { return effect() },
    locale: { register() {} },
  })
  globalThis.__undoComponent = registrations[0]
  return globalThis.__undoComponent
}
