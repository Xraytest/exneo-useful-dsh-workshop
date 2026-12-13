/**
 * dsh-change-undo — host half.
 *
 * One-click undo for the changed-files card the Harness shows at the end of a
 * turn. This half records, for every top-level turn, enough state to put the
 * files back the way they were before the turn ran:
 *
 *   · whole-file copies taken immediately before every file-tool mutation
 *     (fs/write-intent, fs/edit-intent, fs/delete-intent), keyed by turn;
 *   · the turn-end content hash of every file the turn reported, used to
 *     refuse to overwrite something the user changed after the turn;
 *   · in a git repository whose tracked files were clean at turn start, the
 *     HEAD side of any reported file the file tools never touched, so shell
 *     commands stay undoable too.
 *
 * Nothing here is model-visible: the package appends no Session events and
 * registers no tools. The browser half reads /dsh-change-undo/* and renders a
 * strip under the changed-files card.
 *
 * Safety rules, in order:
 *   1. every restore is preceded by a copy of the current content into
 *      <store>/trash/<stamp>/ so the undo itself can be undone;
 *   2. a file whose current content differs from the recorded turn-end content
 *      is a conflict and is skipped unless the caller asks to force it;
 *   3. a path with no recorded before-state is never guessed at and never
 *      deleted.
 *
 * @module dsh-change-undo
 */
import { createHash, randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { chmod, lstat, mkdir, readdir, readFile, rm, rename, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

/** Stable Loader identity. */
export const name = 'change-undo'

/** Services this half needs. */
export const inject = ['fs', 'sessions', 'webServer']

/** Version reported by /dsh-change-undo/health. */
export const VERSION = '0.1.0'

const ROUTE_BASE = '/dsh-change-undo'
const PATH_STATUS = ROUTE_BASE + '/status'
const PATH_UNDO = ROUTE_BASE + '/undo'
const PATH_REDO = ROUTE_BASE + '/redo'
const PATH_DEBUG = ROUTE_BASE + '/debug'
const PATH_HEALTH = ROUTE_BASE + '/health'
const PATH_CLIENT_REPORT = ROUTE_BASE + '/client-report'
const PATH_INSPECT = ROUTE_BASE + '/inspect'

const DEFAULT_CONFIG = {
  /** Bytes a file may hold to be copied before an edit. */
  maxFileBytes: 2 * 1024 * 1024,
  /** Files one undo may touch. */
  maxFiles: 500,
  /** Milliseconds one git command may run. */
  gitTimeoutMs: 15000,
  /** Read the HEAD side of reported files in a clean repository. */
  gitHead: true,
  /** Days a finished Session store is kept before pruning. */
  retentionDays: 14,
}

/* ----------------------------- small utilities ---------------------------- */

/** Convert separators to forward slashes. */
const toPosix = (value) => value.split(sep).join('/')

/** Slug a Session id for use as a directory name. */
const slug = (value) => String(value).replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 120)

/** Message of an unknown thrown value. */
const messageOf = (value) => (value && value.message ? String(value.message) : String(value))

/** True when the buffer looks binary (a NUL in the first 8 KiB). */
function looksBinary(buffer) {
  const end = Math.min(buffer.length, 8192)
  for (let index = 0; index < end; index += 1) if (buffer[index] === 0) return true
  return false
}

/** Hash of a buffer or a string. */
const sha256 = (value) => createHash('sha256').update(value).digest('hex')

/** The Harness home directory, without importing the harness package. */
function dshHome() {
  const configured = process.env.DSH_HOME
  if (typeof configured === 'string' && configured !== '') return configured
  return join(homedir(), '.dsh')
}

/** Run one command, collecting buffers, with a hard timeout. */
function runCommand(argv, options) {
  const settings = options || {}
  const cwd = settings.cwd
  const timeoutMs = settings.timeoutMs || 15000
  const maxBytes = settings.maxBytes || 8 * 1024 * 1024
  return new Promise((settle) => {
    let child
    try {
      child = spawn(argv[0], argv.slice(1), { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (cause) {
      settle({ ok: false, code: null, stdout: Buffer.alloc(0), stderr: Buffer.from(messageOf(cause)) })
      return
    }
    const stdout = []
    const stderr = []
    let size = 0
    let done = false
    const finish = (value) => { if (!done) { done = true; settle(value) } }
    const timer = setTimeout(() => {
      try { child.kill() } catch { /* already gone */ }
      finish({ ok: false, code: null, stdout: Buffer.concat(stdout), stderr: Buffer.from('timeout') })
    }, Math.max(1000, timeoutMs))
    child.stdout.on('data', (chunk) => {
      size += chunk.length
      if (size <= maxBytes) stdout.push(chunk)
    })
    child.stderr.on('data', (chunk) => { if (chunk.length < 65536) stderr.push(chunk) })
    child.on('error', (cause) => { clearTimeout(timer); finish({ ok: false, code: null, stdout: Buffer.alloc(0), stderr: Buffer.from(messageOf(cause)) }) })
    child.on('close', (code) => { clearTimeout(timer); finish({ ok: code === 0, code, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr) }) })
  })
}

/** Read a file's bytes, or null when it does not exist. */
async function readMaybe(path) {
  try {
    return await readFile(path)
  } catch (cause) {
    if (cause && (cause.code === 'ENOENT' || cause.code === 'ENOTDIR')) return null
    throw cause
  }
}

/** Stat a path, or null when it does not exist. */
async function statMaybe(path) {
  try {
    return await lstat(path)
  } catch (cause) {
    if (cause && (cause.code === 'ENOENT' || cause.code === 'ENOTDIR')) return null
    throw cause
  }
}

/** chmod that tolerates platforms without POSIX modes. */
async function chmodSafe(path, mode) {
  try { await chmod(path, mode & 0o777) } catch { /* best effort */ }
}

/** Write bytes atomically (temp file in the same directory, then rename). */
async function writeAtomic(path, buffer, mode) {
  await mkdir(dirname(path), { recursive: true })
  const temp = join(dirname(path), '.' + Date.now().toString(36) + '-' + randomUUID().slice(0, 8) + '.dsh-undo.tmp')
  await writeFile(temp, buffer)
  try {
    if (typeof mode === 'number') await chmodSafe(temp, mode)
    await rename(temp, path)
  } catch (cause) {
    await rm(temp, { force: true }).catch(() => {})
    throw cause
  }
}

/** True when child sits inside parent. */
function isInside(parent, child) {
  const rel = relative(parent, child)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

/** True when a path is a plain relative name without traversal. */
function isSafeRelative(value) {
  return typeof value === 'string' && value !== '' && !value.startsWith('..') && !isAbsolute(value)
}

/* ---------------------------- comparison reversal -------------------------- */

/**
 * Split text into content lines the way the Harness comparator does: the last
 * line compares by content alone, and empty text is zero lines.
 * @param text - file text.
 * @returns its content lines.
 */
function splitContent(text) {
  const terminated = text === '' || text.endsWith('\n') ? text : text + '\n'
  return terminated === '' ? [] : terminated.slice(0, -1).split('\n')
}

/**
 * Rebuild the turn-start text from the turn-end text and the recorded hunks.
 *
 * The comparison carries every changed region with three lines of context, so
 * the unchanged regions are identical on both sides and the old text is fully
 * determined — as long as the current text still matches the hunk's new side.
 * That match is checked line by line; a mismatch refuses the reversal rather
 * than guessing.
 * @param diff - the recorded comparison of one file.
 * @param currentText - the file's text right now, empty when it is absent.
 * @returns the reconstructed text, or a reason it could not be reconstructed.
 */
function reconstructBefore(diff, currentText) {
  const afterLines = splitContent(currentText)
  const beforeLines = []
  let cursor = 0
  for (const hunk of diff.hunks) {
    const start = hunk.newStart - 1
    if (!Number.isSafeInteger(start) || start < cursor || start > afterLines.length) {
      return { ok: false, reason: 'hunk-out-of-range' }
    }
    for (let index = cursor; index < start; index += 1) beforeLines.push(afterLines[index])
    const newSide = []
    const oldSide = []
    for (const line of hunk.lines) {
      const marker = line.slice(0, 1)
      const body = line.slice(1)
      if (marker === ' ') { newSide.push(body); oldSide.push(body) }
      else if (marker === '+') newSide.push(body)
      else if (marker === '-') oldSide.push(body)
    }
    if (newSide.length !== hunk.newLines || oldSide.length !== hunk.oldLines) {
      return { ok: false, reason: 'hunk-shape' }
    }
    for (let offset = 0; offset < newSide.length; offset += 1) {
      if (afterLines[start + offset] !== newSide[offset]) return { ok: false, reason: 'content-moved' }
    }
    for (const line of oldSide) beforeLines.push(line)
    cursor = start + newSide.length
  }
  for (let index = cursor; index < afterLines.length; index += 1) beforeLines.push(afterLines[index])
  return { ok: true, text: beforeLines.length === 0 ? '' : beforeLines.join('\n') + '\n' }
}

/* ------------------------------- blob store ------------------------------- */

/**
 * Content-addressed copies plus the trash kept for one Session.
 * @param root - directory owned by this plugin.
 */
function createStore(root) {
  const blobs = join(root, 'blobs')
  return {
    root,
    blobs,
    trash: join(root, 'trash'),
    /** Store bytes and return their digest. */
    async put(buffer) {
      const sha = sha256(buffer)
      const target = join(blobs, sha.slice(0, 2), sha)
      await mkdir(dirname(target), { recursive: true })
      await writeFile(target, buffer).catch((cause) => {
        if (cause && cause.code === 'EEXIST') return
        throw cause
      })
      return { sha, size: buffer.length }
    },
    /** Read bytes by digest. */
    async get(sha) {
      return readFile(join(blobs, sha.slice(0, 2), sha))
    },
  }
}

/* ------------------------------ capture logic ----------------------------- */

/** Capture the content of one path before it is mutated. */
async function captureFile(path, options) {
  const info = await statMaybe(path)
  if (info === null) return { kind: 'absent' }
  if (!info.isFile()) return { kind: 'absent', oddity: 'not-a-regular-file' }
  if (info.size > options.maxFileBytes) return { kind: 'oversized', size: info.size }
  const buffer = await readFile(path)
  const stored = await options.store.put(buffer)
  return { kind: 'file', sha: stored.sha, size: stored.size, mode: info.mode & 0o777, binary: looksBinary(buffer) }
}

/* -------------------------------- per session ----------------------------- */

/**
 * Everything recorded for one live Session: its turns, its change
 * announcements, its store, and the serial queue that keeps a capture ahead of
 * the mutation it precedes.
 */
class SessionRuntime {
  /**
   * @param ctx - plugin context (fs, logger).
   * @param settings - normalized configuration.
   * @param store - the Session's blob store.
   * @param session - the Harness Session.
   */
  constructor(ctx, settings, store, session) {
    this.ctx = ctx
    this.settings = settings
    this.store = store
    this.session = session
    this.id = session.id
    this.cwd = session.header && typeof session.header.cwd === 'string' ? session.header.cwd : ''
    this.turns = new Map()
    this.changeSeqByTurn = new Map()
    this.turnBySeq = new Map()
    this.current = null
    this.pending = null
    this.chain = Promise.resolve()
    this.gitCache = undefined
    this.actions = new Map()
    this.disposed = false
  }

  /** Directory holding this Session's persisted turn records. */
  turnsDir() {
    return join(this.store.root, 'turns')
  }

  /** Load the records a previous Host process wrote for this Session, once. */
  ready() {
    this.hydration = this.hydration || this.hydrate()
    return this.hydration
  }

  /** Read every persisted turn record this Session's store holds. */
  async hydrate() {
    let names = []
    try {
      names = await readdir(this.turnsDir())
    } catch {
      return
    }
    for (const name of names.sort().slice(-80)) {
      if (!name.endsWith('.json')) continue
      try {
        const saved = JSON.parse(await readFile(join(this.turnsDir(), name), 'utf8'))
        if (!Number.isSafeInteger(saved.turn) || this.turns.has(saved.turn)) continue
        const state = {
          turn: saved.turn,
          captures: new Map((Array.isArray(saved.captures) ? saved.captures : []).map((entry) => [entry.path, entry.capture])),
          revisions: new Map((Array.isArray(saved.revisions) ? saved.revisions : []).map((entry) => [entry.path, entry.revision])),
          seq: Number.isSafeInteger(saved.seq) ? saved.seq : null,
          finished: true,
          partial: saved.partial === true,
          persistedFiles: Array.isArray(saved.files) ? saved.files : [],
        }
        this.turns.set(state.turn, state)
        if (state.seq !== null) {
          this.turnBySeq.set(state.seq, state.turn)
          this.changeSeqByTurn.set(state.turn, state.seq)
        }
      } catch { /* one unreadable record must not stop the rest */ }
    }
  }

  /** Write one finished turn's record so a later Host process can still undo it. */
  async persist(turn) {
    if (turn === null || turn === undefined || !Number.isSafeInteger(turn.turn)) return
    try {
      await mkdir(this.turnsDir(), { recursive: true })
      const body = {
        version: 1,
        turn: turn.turn,
        seq: turn.seq,
        cwd: this.cwd,
        savedAt: Date.now(),
        partial: turn.partial === true,
        files: Array.isArray(turn.persistedFiles) ? turn.persistedFiles : [],
        captures: [...turn.captures]
          .filter(([, capture]) => capture !== null && (capture.kind === 'file' || capture.kind === 'absent'))
          .map(([path, capture]) => ({ path, capture })),
        revisions: [...turn.revisions].map(([path, revision]) => ({ path, revision })),
      }
      await writeFile(join(this.turnsDir(), String(turn.turn).padStart(6, '0') + '.json'), JSON.stringify(body))
    } catch { /* persistence is best effort */ }
  }

  /** Queue one capture and return a promise that settles after it ran. */
  enqueue(task) {
    const run = this.chain.then(task).catch((cause) => {
      this.ctx.logger.warn('change-undo: capture failed: ' + messageOf(cause))
    })
    this.chain = run
    return run
  }

  /**
   * The turn a new mutation belongs to. A Session whose turn started before
   * this plugin loaded still gets a record: it is opened unattributed and
   * adopted by the turn number its announcement or end reveals.
   */
  openTurn() {
    if (this.current !== null) return this.current
    const pending = { turn: null, captures: new Map(), revisions: new Map(), seq: null, finished: false, unattributed: true }
    this.pending = pending
    this.current = pending
    return pending
  }

  /** Start recording a turn. */
  startTurn(turn) {
    const state = { turn, captures: new Map(), revisions: new Map(), seq: null, finished: false }
    this.turns.set(turn, state)
    this.current = state
    this.lastTurnCache = turn
    void this.resolveGit()
  }

  /**
   * The session's newest turn number. Read once from the log so a turn this
   * plugin never recorded can still say why it cannot be undone.
   */
  async lastTurn() {
    if (this.lastTurnCache !== undefined) return this.lastTurnCache
    let last = null
    try {
      if (typeof this.session.snapshotEvents === 'function') {
        for (const event of this.session.snapshotEvents(0, this.session.seq + 1)) {
          if (event.type === 'turn/start') last = event.data.turn
        }
      }
    } catch { last = null }
    this.lastTurnCache = last
    return last
  }

  /**
   * Give an unattributed turn its number.
   * @param turn - the turn number the announcement or the end names.
   * @returns the adopted record, or null when nothing was unattributed.
   */
  adopt(turn) {
    const pending = this.pending
    if (pending === null || pending === undefined) return null
    if (!Number.isSafeInteger(turn) || this.turns.has(turn)) { this.pending = null; return null }
    pending.turn = turn
    pending.unattributed = false
    // The turn began before this plugin loaded, so its record is incomplete.
    pending.partial = true
    this.turns.set(turn, pending)
    this.pending = null
    if (this.current === pending) this.current = null
    return pending
  }

  /** Remember the change announcement of a turn. */
  noteChanges(seq, turn) {
    const adopted = this.adopt(turn)
    this.changeSeqByTurn.set(turn, seq)
    this.turnBySeq.set(seq, turn)
    const state = adopted === null ? this.turns.get(turn) : adopted
    if (state !== undefined && state !== null) state.seq = seq
  }

  /** Copy the path before its first mutation in the given turn. */
  capture(turn, path) {
    if (turn === null || turn === undefined) return Promise.resolve()
    const absolute = isAbsolute(path) ? path : resolve(this.cwd, path)
    if (turn.captures.has(absolute)) return this.chain
    return this.enqueue(async () => {
      if (turn.captures.has(absolute)) return
      turn.captures.set(absolute, { kind: 'pending' })
      const capture = await captureFile(absolute, { store: this.store, maxFileBytes: this.settings.maxFileBytes })
      turn.captures.set(absolute, capture)
    })
  }

  /** Record every reported file's turn-end content hash. */
  async finish(turn) {
    if (turn === undefined || turn === null || turn.finished) return
    turn.finished = true
    const paths = new Set(turn.captures.keys())
    const summary = this.summaryOf(turn)
    if (summary !== null) {
      turn.persistedFiles = summary.files
      for (const file of summary.files) paths.add(this.absoluteOf(file.path))
    }
    for (const path of paths) {
      try {
        const buffer = await readMaybe(path)
        turn.revisions.set(path, buffer === null ? { absent: true } : { sha: sha256(buffer), size: buffer.length })
      } catch { /* an unreadable file simply stays unverified */ }
    }
    await this.persist(turn)
  }

  /**
   * The change summary for this turn: the live one the Harness serves, or the
   * file list this plugin persisted when the Host no longer holds the Session's
   * summary (another Host process recorded the turn).
   */
  summaryOf(turn) {
    if (turn === null || turn === undefined) return null
    const service = typeof this.ctx.get === 'function' ? this.ctx.get('workspaceChanges') : undefined
    if (service !== undefined && service !== null && typeof service.summary === 'function' && turn.seq !== null) {
      try {
        const live = service.summary(this.id, turn.seq)
        if (live !== undefined && live !== null) return live
      } catch { /* fall through to the persisted list */ }
    }
    if (Array.isArray(turn.persistedFiles)) {
      return { turn: turn.turn, cwd: this.cwd, files: turn.persistedFiles, total: turn.persistedFiles.length, added: 0, deleted: 0 }
    }
    return null
  }

  /** Resolve a reported path to an absolute one. */
  absoluteOf(path) {
    return isAbsolute(path) ? path : resolve(this.cwd, path)
  }

  /** The newest recorded turn-end hash of one path. */
  latestRevision(path) {
    let newest = undefined
    for (const turn of this.turns.values()) {
      const revision = turn.revisions.get(path)
      if (revision !== undefined) newest = revision
    }
    return newest
  }

  /** True when git covers this Session and its tracked files were clean at turn start. */
  async resolveGit() {
    if (this.gitCache !== undefined) return this.gitCache
    if (this.settings.gitHead !== true || this.cwd === '') { this.gitCache = null; return null }
    try {
      const top = await runCommand(['git', '-C', this.cwd, 'rev-parse', '--show-toplevel'], { timeoutMs: this.settings.gitTimeoutMs })
      if (!top.ok) { this.gitCache = null; return null }
      const root = top.stdout.toString('utf8').trim()
      if (root === '') { this.gitCache = null; return null }
      const status = await runCommand(['git', '-C', root, 'status', '--porcelain=v1', '-uno'], { timeoutMs: this.settings.gitTimeoutMs })
      this.gitCache = { root, clean: status.ok && status.stdout.toString('utf8').trim() === '' }
    } catch {
      this.gitCache = null
    }
    return this.gitCache
  }

  /** The turn state for a change-event sequence. */
  turnOfSeq(seq) {
    const turn = this.turnBySeq.get(seq)
    return turn === undefined ? null : (this.turns.get(turn) || null)
  }

  /** Record one executed undo so it can be reverted. */
  rememberAction(action) {
    this.actions.set(action.id, action)
    while (this.actions.size > 20) {
      const oldest = this.actions.keys().next().value
      this.actions.delete(oldest)
    }
  }

  /**
   * Release this Session's memory. The store stays on disk so a later Host
   * process — or the same session reopened — can still undo these turns;
   * retention pruning removes it eventually.
   */
  async dispose() {
    this.disposed = true
    await this.chain.catch(() => {})
  }
}

/* ------------------------------- undo planning ---------------------------- */

/**
 * Decide what an undo would do to one file.
 * @param runtime - the Session runtime.
 * @param turn - the recorded turn that holds the before-state.
 * @param file - one reported file.
 * @param revision - the turn-end hash to compare with, when known.
 * @returns the plan entry.
 */
async function planFile(runtime, turn, file, revision) {
  const absolute = runtime.absoluteOf(file.path)
  const display = typeof file.display === 'string' && file.display !== ''
    ? file.display
    : (relative(runtime.cwd, absolute) || absolute)
  const entry = {
    path: absolute,
    display,
    added: Number.isFinite(file.added) ? file.added : null,
    deleted: Number.isFinite(file.deleted) ? file.deleted : null,
    source: 'none',
    action: 'skip',
    state: 'unrevertible',
    reason: 'no-before-state',
    turnNumber: turn.turn,
  }
  const capture = turn.captures.get(absolute)
  let before = null
  if (capture !== undefined && capture.kind === 'file') {
    before = capture
    entry.source = 'capture'
  } else if (capture !== undefined && capture.kind === 'absent') {
    before = capture
    entry.source = 'capture'
  } else if (capture !== undefined && capture.kind === 'oversized') {
    entry.reason = 'oversized'
    return entry
  } else if (capture === undefined) {
    const git = await runtime.resolveGit()
    if (git !== null && git.clean && isInside(git.root, absolute)) {
      const rel = toPosix(relative(git.root, absolute))
      const probe = await runCommand(['git', '-C', git.root, 'cat-file', '-e', 'HEAD:' + rel], { timeoutMs: runtime.settings.gitTimeoutMs })
      if (probe.ok) {
        before = { kind: 'git-head', root: git.root, rel }
        entry.source = 'git'
      }
    }
  }
  if (before === null) return entry

  const now = await statMaybe(absolute)
  const current = now === null ? null : (await readMaybe(absolute).catch(() => null))
  entry.action = before.kind === 'absent' ? (now === null ? 'noop' : 'delete') : 'restore'
  entry.state = entry.action === 'noop' ? 'noop' : 'ready'
  entry.reason = entry.action === 'noop' ? 'already-original' : undefined
  if (revision !== undefined) {
    const currentSha = current === null ? null : sha256(current)
    const same = revision.absent === true ? currentSha === null : currentSha === revision.sha
    if (!same) {
      entry.state = 'conflict'
      entry.reason = 'changed-since-turn'
    }
  }
  return entry
}

/**
 * Build an undo plan from the comparison the Harness still serves for a turn
 * this plugin never recorded (it was installed later, or the Host restarted and
 * the built-in summary is all that is left).
 * @param runtime - Session runtime.
 * @param seq - the turn's change-event sequence.
 * @returns the plan, or null when the Host serves no summary for it.
 */
async function buildDiffPlan(runtime, seq) {
  const service = typeof runtime.ctx.get === 'function' ? runtime.ctx.get('workspaceChanges') : undefined
  if (service === undefined || service === null || typeof service.summary !== 'function') return null
  let summary = null
  try { summary = service.summary(runtime.id, seq) } catch { summary = null }
  if (summary === null || summary === undefined) return null
  const controller = new AbortController()
  const files = []
  for (let index = 0; index < summary.files.length; index += 1) {
    const file = summary.files[index]
    const absolute = runtime.absoluteOf(file.path)
    const display = typeof file.display === 'string' && file.display !== '' ? file.display : (relative(runtime.cwd, absolute) || absolute)
    const entry = {
      path: absolute,
      display,
      added: Number.isFinite(file.added) ? file.added : null,
      deleted: Number.isFinite(file.deleted) ? file.deleted : null,
      source: 'diff',
      action: 'restore',
      state: 'ready',
      reason: null,
      turnNumber: null,
      seq,
      diffIndex: index,
    }
    let diff = null
    try { diff = await service.diff(runtime.id, seq, index, controller.signal) } catch { diff = null }
    if (diff === null || diff === undefined) {
      entry.state = 'unrevertible'
      entry.reason = 'no-comparison'
    } else if (diff.kind !== 'text') {
      entry.state = 'unrevertible'
      entry.reason = diff.kind
    } else if (diff.before === false) {
      entry.action = 'delete'
    }
    files.push(entry)
  }
  files.sort((a, b) => String(a.display).localeCompare(String(b.display)))
  const counts = { files: files.length, ready: 0, conflicts: 0, unrevertible: 0, noop: 0 }
  for (const entry of files) {
    if (entry.state === 'ready') counts.ready += 1
    else counts.unrevertible += 1
  }
  return { turn: null, files, counts, derived: 'diff' }
}

/**
 * Build the undo plan for one Session: one turn, or every recorded turn.
 * @param runtime - Session runtime.
 * @param scope - 'turn' or 'session'.
 * @param seq - the change-event sequence naming the turn.
 */
async function buildPlan(runtime, scope, seq) {
  const files = []
  if (scope === 'session') {
    const earliest = new Map()
    for (const turn of [...runtime.turns.values()].sort((a, b) => a.turn - b.turn)) {
      for (const [path, capture] of turn.captures) {
        if (capture.kind === 'pending') continue
        if (!earliest.has(path)) earliest.set(path, turn)
      }
    }
    for (const [path, turn] of earliest) {
      const summary = runtime.summaryOf(turn)
      const listed = summary === null ? undefined : summary.files.find((file) => runtime.absoluteOf(file.path) === path)
      files.push(await planFile(runtime, turn, listed || { path, display: relative(runtime.cwd, path) || path }, runtime.latestRevision(path)))
    }
    for (const turn of [...runtime.turns.values()].sort((a, b) => a.turn - b.turn)) {
      const summary = runtime.summaryOf(turn)
      if (summary === null) continue
      for (const file of summary.files) {
        const absolute = runtime.absoluteOf(file.path)
        if (files.some((entry) => entry.path === absolute)) continue
        files.push(await planFile(runtime, turn, file, runtime.latestRevision(absolute)))
      }
    }
  } else {
    const turn = runtime.turnOfSeq(seq)
    if (turn === null) return buildDiffPlan(runtime, seq)
    const summary = runtime.summaryOf(turn)
    if (summary !== null) {
      for (const file of summary.files) files.push(await planFile(runtime, turn, file, turn.revisions.get(runtime.absoluteOf(file.path))))
    } else {
      for (const [path, capture] of turn.captures) {
        if (capture.kind === 'pending') continue
        files.push(await planFile(runtime, turn, { path, display: relative(runtime.cwd, path) || path }, turn.revisions.get(path)))
      }
    }
  }
  files.sort((a, b) => String(a.display).localeCompare(String(b.display)))
  const counts = { files: files.length, ready: 0, conflicts: 0, unrevertible: 0, noop: 0 }
  for (const entry of files) {
    if (entry.state === 'ready') counts.ready += 1
    else if (entry.state === 'conflict') counts.conflicts += 1
    else if (entry.state === 'noop') counts.noop += 1
    else counts.unrevertible += 1
  }
  return { turn: scope === 'session' ? null : (runtime.turnOfSeq(seq) ? runtime.turnOfSeq(seq).turn : null), files, counts }
}

/* ------------------------------- undo execution --------------------------- */

/** Read the before-bytes a plan entry points at. */
async function bytesOf(runtime, entry) {
  const turn = runtime.turns.get(entry.turnNumber)
  const capture = turn === undefined ? undefined : turn.captures.get(entry.path)
  if (capture !== undefined && capture.kind === 'file') {
    return { buffer: await runtime.store.get(capture.sha), mode: capture.mode, absent: false }
  }
  if (capture !== undefined && capture.kind === 'absent') return { buffer: null, mode: undefined, absent: true }
  if (entry.source === 'diff') {
    const service = typeof runtime.ctx.get === 'function' ? runtime.ctx.get('workspaceChanges') : undefined
    if (service === undefined || service === null || typeof service.diff !== 'function') return null
    const controller = new AbortController()
    let diff = null
    try { diff = await service.diff(runtime.id, entry.seq, entry.diffIndex, controller.signal) } catch { diff = null }
    if (diff === null || diff === undefined || diff.kind !== 'text') return null
    if (diff.before === false) return { buffer: null, mode: undefined, absent: true }
    const current = await readMaybe(entry.path)
    const rebuilt = reconstructBefore(diff, current === null ? '' : current.toString('utf8'))
    if (rebuilt.ok !== true) return { blocked: rebuilt.reason }
    return { buffer: Buffer.from(rebuilt.text, 'utf8'), mode: undefined, absent: false }
  }
  if (entry.source === 'git') {
    const git = runtime.gitCache
    if (git === null || git === undefined) return null
    const rel = toPosix(relative(git.root, entry.path))
    const blob = await runCommand(['git', '-C', git.root, 'cat-file', 'blob', 'HEAD:' + rel], {
      timeoutMs: runtime.settings.gitTimeoutMs,
      maxBytes: runtime.settings.maxFileBytes * 4,
    })
    if (!blob.ok) return null
    const tree = await runCommand(['git', '-C', git.root, 'ls-tree', 'HEAD', '--', rel], { timeoutMs: runtime.settings.gitTimeoutMs })
    const modeText = tree.ok ? tree.stdout.toString('utf8').slice(0, 6) : '100644'
    return { buffer: blob.stdout, mode: modeText.startsWith('100755') ? 0o755 : 0o644, absent: false }
  }
  return null
}

/** The client-facing fields of a plan entry. */
function pick(entry) {
  return { path: entry.path, display: entry.display, source: entry.source, action: entry.action, state: entry.state }
}

/**
 * Execute a plan: back up, restore or delete, and report per file.
 * @param runtime - Session runtime.
 * @param plan - the plan from buildPlan.
 * @param options - scope, seq, selected paths, and whether conflicts may be overridden.
 */
async function executePlan(runtime, plan, options) {
  const selected = options.paths === undefined ? null : new Set(options.paths)
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const trashDir = join(runtime.store.trash, stamp)
  await mkdir(trashDir, { recursive: true })
  const action = { id: randomUUID(), at: Date.now(), sessionId: runtime.id, scope: options.scope, trashDir, entries: [] }
  const results = []
  let index = 0
  for (const entry of plan.files) {
    if (selected !== null && !selected.has(entry.path)) continue
    if (entry.state === 'unrevertible') { results.push({ ...pick(entry), outcome: 'skipped', reason: entry.reason }); continue }
    if (entry.state === 'conflict' && options.force !== true) { results.push({ ...pick(entry), outcome: 'skipped', reason: 'changed-since-turn' }); continue }
    if (entry.state === 'noop') { results.push({ ...pick(entry), outcome: 'noop' }); continue }
    let bytes
    try {
      bytes = await bytesOf(runtime, entry)
    } catch (cause) {
      results.push({ ...pick(entry), outcome: 'failed', reason: messageOf(cause) })
      continue
    }
    if (bytes === null) { results.push({ ...pick(entry), outcome: 'failed', reason: 'before-state-unreadable' }); continue }
    if (bytes.blocked !== undefined) { results.push({ ...pick(entry), outcome: 'failed', reason: 'comparison-mismatch:' + String(bytes.blocked) }); continue }
    const existing = await readMaybe(entry.path).catch(() => null)
    const info = existing === null ? null : await statMaybe(entry.path)
    const backupName = String(index).padStart(3, '0') + '-' + (entry.display.split('/').pop() || 'file')
    index += 1
    if (existing !== null) {
      await writeFile(join(trashDir, backupName), existing).catch(() => {})
      action.entries.push({ path: entry.path, display: entry.display, had: true, backup: backupName, mode: info ? info.mode & 0o777 : undefined })
    } else {
      action.entries.push({ path: entry.path, display: entry.display, had: false })
    }
    try {
      if (bytes.absent === true || bytes.buffer === null) {
        await rm(entry.path, { force: true })
        results.push({ ...pick(entry), outcome: 'deleted' })
      } else {
        await writeAtomic(entry.path, bytes.buffer, bytes.mode === undefined ? (info === null ? undefined : info.mode & 0o777) : bytes.mode)
        results.push({ ...pick(entry), outcome: 'restored' })
      }
    } catch (cause) {
      results.push({ ...pick(entry), outcome: 'failed', reason: messageOf(cause) })
    }
  }
  runtime.rememberAction(action)
  const counts = { restored: 0, deleted: 0, skipped: 0, failed: 0, noop: 0 }
  for (const result of results) counts[result.outcome] = (counts[result.outcome] || 0) + 1
  return { action, results, counts }
}

/* ------------------------------- HTTP plumbing ---------------------------- */

/** Whether a request comes from the same origin as the page. */
function sameOrigin(req) {
  const origin = req.headers.origin
  if (typeof origin !== 'string' || origin === '') return true
  if (origin === 'null') return false
  try { return new URL(origin).host === req.headers.host } catch { return false }
}

/** Reply with JSON. */
function reply(res, status, value) {
  if (res.headersSent) return
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(value))
}

/** Read a JSON body with a bound. */
function readJson(req, limit) {
  const max = limit || (1 << 20)
  return new Promise((settle) => {
    const chunks = []
    let size = 0
    let done = false
    const finish = (value) => { if (!done) { done = true; settle(value) } }
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > max) { finish({ ok: false }); req.resume(); return }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try { finish({ ok: true, value: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') }) } catch { finish({ ok: false }) }
    })
    req.on('error', () => finish({ ok: false }))
  })
}

/** Query string value. */
function query(req, key) {
  try { return new URL(req.url || '/', 'http://localhost').searchParams.get(key) || '' } catch { return '' }
}

/* --------------------------------- plugin --------------------------------- */

/**
 * Register the recorder and its routes.
 * @param ctx - host context carrying fs, sessions, and webServer.
 * @param config - optional configuration object from the composition.
 */
export function apply(ctx, config) {
  const settings = { ...DEFAULT_CONFIG }
  if (config !== null && typeof config === 'object') {
    for (const key of Object.keys(DEFAULT_CONFIG)) {
      if (config[key] !== undefined && config[key] !== null) settings[key] = config[key]
    }
  }
  const root = join(dshHome(), 'dsh-change-undo')
  const startedAt = Date.now()
  const runtimes = new Map()
  const bySession = new WeakMap()
  const execTurns = new WeakMap()
  const clientReports = []

  /** The runtime for one Session, created on first touch. */
  const runtimeOf = (session) => {
    if (session === null || session === undefined) return null
    const known = bySession.get(session)
    if (known !== undefined) return known
    const header = session.header || {}
    if (typeof header.cwd !== 'string' || header.cwd === '') return null
    if (header.origin === 'subagent' || (header.delegationDepth || 0) > 0) return null
    const store = createStore(join(root, 'sessions', slug(session.id)))
    const runtime = new SessionRuntime(ctx, settings, store, session)
    bySession.set(session, runtime)
    runtimes.set(session.id, runtime)
    void runtime.ready()
    return runtime
  }

  ctx.on('session/event', (session, event) => {
    try {
      const runtime = runtimeOf(session)
      if (runtime === null || event === undefined || event === null) return
      if (event.type === 'turn/start') runtime.startTurn(event.data.turn)
      else if (event.type === 'workspace/changes') runtime.noteChanges(event.seq, event.data.turn)
      else if (event.type === 'turn/end') {
        const turn = runtime.turns.get(event.data.turn) || runtime.adopt(event.data.turn)
        if (turn !== undefined && turn !== null) void runtime.finish(turn)
      }
    } catch { /* recording must never break the session */ }
  })

  ctx.on('session/disposed', (session) => {
    const runtime = bySession.get(session)
    if (runtime === undefined) return
    bySession.delete(session)
    runtimes.delete(runtime.id)
    void runtime.dispose()
  })

  ctx.on('tools/pre-execute', async (exec, next) => {
    try {
      const session = exec && exec.agent ? exec.agent.session : undefined
      const runtime = session === undefined ? null : runtimeOf(session)
      const turn = runtime === null ? null : runtime.openTurn()
      if (turn !== null) execTurns.set(exec, { runtime, turn })
    } catch { /* recording must never break a tool call */ }
    return next()
  })

  const captureActor = async (target, actor) => {
    if (actor === undefined || actor === null) return
    const hit = execTurns.get(actor)
    if (hit === undefined) return
    let path
    try { path = ctx.fs.processPath(target) } catch { return }
    await hit.runtime.capture(hit.turn, path)
  }

  for (const type of ['fs/write-intent', 'fs/edit-intent', 'fs/delete-intent']) {
    ctx.on(type, async (target, actor, next) => {
      const intent = await next()
      try { await captureActor(target, actor) } catch { /* see above */ }
      return intent
    }, { prepend: true })
  }

  /** Resolve a Session by id. */
  const runtimeOfId = (sessionId) => {
    if (typeof sessionId !== 'string' || sessionId === '') return null
    const known = runtimes.get(sessionId)
    if (known !== undefined) return known
    const session = ctx.sessions.get(sessionId)
    return session === undefined ? null : runtimeOf(session)
  }

  /** A stable snapshot of what an undo would do right now. */
  const statusOf = async (runtime, seq, scope) => {
    const plan = await buildPlan(runtime, scope, seq)
    if (plan === null) {
      return { available: false, reason: 'not-recorded', sessionLastTurn: await runtime.lastTurn() }
    }
    const last = [...runtime.actions.values()].at(-1) || null
    const sessionTurns = [...runtime.turns.values()].filter((turn) => turn.captures.size > 0).length
    const scopeTurn = scope === 'session' ? null : runtime.turnOfSeq(seq)
    const derived = plan.derived === 'diff' ? 'diff' : null
    const partial = derived === 'diff' || (scope === 'session'
      ? [...runtime.turns.values()].some((turn) => turn.partial === true)
      : (scopeTurn !== null && scopeTurn.partial === true))
    return {
      available: true,
      partial,
      derived,
      scope,
      turn: plan.turn,
      seq,
      cwd: runtime.cwd,
      files: plan.files.map((entry) => ({
        path: entry.path,
        display: entry.display,
        added: entry.added,
        deleted: entry.deleted,
        source: entry.source,
        action: entry.action,
        state: entry.state,
        reason: entry.reason || null,
      })),
      counts: plan.counts,
      session: { turns: sessionTurns },
      lastUndo: last === null ? null : { id: last.id, at: last.at, entries: last.entries.length },
    }
  }

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: PATH_HEALTH,
    handler: (req, res) => reply(res, 200, { ok: true, version: VERSION, sessions: runtimes.size, uptimeMs: Date.now() - startedAt }),
  }))

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: PATH_DEBUG,
    handler: (req, res) => {
      const sessions = []
      for (const runtime of runtimes.values()) {
        sessions.push({
          id: runtime.id,
          cwd: runtime.cwd,
          turns: [...runtime.turns.values()].map((turn) => ({
            turn: turn.turn,
            seq: turn.seq,
            captures: turn.captures.size,
            revisions: turn.revisions.size,
            partial: turn.partial === true,
            persisted: Array.isArray(turn.persistedFiles) ? turn.persistedFiles.length : null,
            git: runtime.gitCache === null ? null : runtime.gitCache === undefined ? 'pending' : runtime.gitCache.clean ? 'clean' : 'dirty',
          })),
          actions: runtime.actions.size,
          pending: runtime.pending === null || runtime.pending === undefined
            ? null
            : { captures: runtime.pending.captures.size, revisions: runtime.pending.revisions.size },
        })
      }
      let client = null
      try {
        const registry = typeof ctx.get === 'function' ? ctx.get('clientModules') : undefined
        if (registry !== undefined && registry !== null && typeof registry.graph === 'function') {
          const graph = registry.graph()
          const rows = Array.isArray(graph && graph.entries) ? graph.entries : []
          client = { rows: rows.map((row) => row.id), present: rows.some((row) => row.id === 'dsh-change-undo') }
        }
      } catch (cause) {
        client = { error: messageOf(cause) }
      }
      reply(res, 200, { ok: true, sessions, client, clientReports: clientReports.slice(-12) })
    },
  }))

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: PATH_INSPECT,
    handler: async (req, res) => {
      try {
        const runtime = runtimeOfId(query(req, 'sessionId'))
        if (runtime === null) { reply(res, 404, { ok: false, error: 'unknown session' }); return }
        await runtime.ready()
        const session = runtime.session
        let events = []
        try {
          if (typeof session.snapshotEvents === 'function') events = session.snapshotEvents(0, session.seq + 1)
        } catch { events = [] }
        const workspaces = typeof ctx.get === 'function' ? ctx.get('workspaceChanges') : undefined
        const turns = []
        const changes = []
        for (const event of events) {
          if (event.type === 'turn/start') turns.push({ turn: event.data.turn, seq: event.seq })
          if (event.type !== 'workspace/changes') continue
          let summary = null
          try {
            summary = workspaces !== undefined && workspaces !== null && typeof workspaces.summary === 'function'
              ? workspaces.summary(runtime.id, event.seq)
              : null
          } catch { summary = null }
          changes.push({
            seq: event.seq,
            turn: event.data && event.data.turn,
            hostSummary: summary === null || summary === undefined ? null : { files: summary.files.length },
            recorded: runtime.turnBySeq.has(event.seq),
          })
        }
        reply(res, 200, { ok: true, sessionId: runtime.id, cwd: runtime.cwd, seq: session.seq, turns, changes })
      } catch (cause) {
        reply(res, 500, { ok: false, error: messageOf(cause) })
      }
    },
  }))

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: PATH_CLIENT_REPORT,
    handler: async (req, res) => {
      if (req.method !== 'POST') { reply(res, 405, { ok: false, error: 'POST only' }); return }
      const body = await readJson(req, 16384)
      if (!body.ok) { reply(res, 400, { ok: false, error: 'invalid JSON body' }); return }
      const payload = body.value || {}
      clientReports.push({ at: Date.now(), kind: typeof payload.kind === 'string' ? payload.kind : 'unknown', detail: payload })
      while (clientReports.length > 50) clientReports.shift()
      ctx.logger.info('change-undo: client ' + String(payload.kind || '?') + ' ' + JSON.stringify(payload).slice(0, 300))
      reply(res, 200, { ok: true })
    },
  }))

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: PATH_STATUS,
    handler: async (req, res) => {
      try {
        const runtime = runtimeOfId(query(req, 'sessionId'))
        if (runtime === null) { reply(res, 200, { ok: true, available: false, reason: 'unknown-session' }); return }
        const seq = Number(query(req, 'seq'))
        if (!Number.isSafeInteger(seq) || seq < 0) { reply(res, 400, { ok: false, error: 'seq is required' }); return }
        const scope = query(req, 'scope') === 'session' ? 'session' : 'turn'
        await runtime.ready()
        const status = await statusOf(runtime, seq, scope)
        reply(res, 200, { ok: true, ...status })
      } catch (cause) {
        ctx.logger.warn('change-undo: status failed: ' + messageOf(cause))
        reply(res, 500, { ok: false, error: messageOf(cause) })
      }
    },
  }))

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: PATH_UNDO,
    handler: async (req, res) => {
      if (req.method !== 'POST') { reply(res, 405, { ok: false, error: 'POST only' }); return }
      if (!sameOrigin(req)) { reply(res, 403, { ok: false, error: 'cross-origin request refused' }); return }
      const body = await readJson(req)
      if (!body.ok) { reply(res, 400, { ok: false, error: 'invalid JSON body' }); return }
      const payload = body.value || {}
      try {
        const runtime = runtimeOfId(payload.sessionId)
        if (runtime === null) { reply(res, 404, { ok: false, error: 'unknown session' }); return }
        const seq = Number(payload.seq)
        const scope = payload.scope === 'session' ? 'session' : 'turn'
        await runtime.ready()
        const plan = await buildPlan(runtime, scope, seq)
        if (plan === null) { reply(res, 409, { ok: false, error: 'nothing to undo' }); return }
        if (plan.files.length > settings.maxFiles) { reply(res, 413, { ok: false, error: 'too many files' }); return }
        const paths = Array.isArray(payload.paths) ? payload.paths.filter((value) => typeof value === 'string') : undefined
        const outcome = await executePlan(runtime, plan, { scope, seq, paths, force: payload.force === true })
        reply(res, 200, {
          ok: true,
          actionId: outcome.action.id,
          trashDir: outcome.action.trashDir,
          counts: outcome.counts,
          results: outcome.results,
        })
      } catch (cause) {
        ctx.logger.warn('change-undo: undo failed: ' + messageOf(cause))
        reply(res, 500, { ok: false, error: messageOf(cause) })
      }
    },
  }))

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: PATH_REDO,
    handler: async (req, res) => {
      if (req.method !== 'POST') { reply(res, 405, { ok: false, error: 'POST only' }); return }
      if (!sameOrigin(req)) { reply(res, 403, { ok: false, error: 'cross-origin request refused' }); return }
      const body = await readJson(req)
      if (!body.ok) { reply(res, 400, { ok: false, error: 'invalid JSON body' }); return }
      const payload = body.value || {}
      try {
        const runtime = runtimeOfId(payload.sessionId)
        if (runtime === null) { reply(res, 404, { ok: false, error: 'unknown session' }); return }
        const action = runtime.actions.get(payload.actionId)
        if (action === undefined) { reply(res, 404, { ok: false, error: 'unknown undo' }); return }
        const results = []
        for (const entry of action.entries) {
          if (typeof entry.backup === 'string' && !isSafeRelative(entry.backup)) {
            results.push({ path: entry.path, display: entry.display, outcome: 'failed', reason: 'unsafe-backup-name' })
            continue
          }
          try {
            if (entry.had) {
              const buffer = await readFile(join(action.trashDir, entry.backup))
              await writeAtomic(entry.path, buffer, entry.mode)
              results.push({ path: entry.path, display: entry.display, outcome: 'restored' })
            } else {
              await rm(entry.path, { force: true })
              results.push({ path: entry.path, display: entry.display, outcome: 'deleted' })
            }
          } catch (cause) {
            results.push({ path: entry.path, display: entry.display, outcome: 'failed', reason: messageOf(cause) })
          }
        }
        runtime.actions.delete(action.id)
        const counts = { restored: 0, deleted: 0, failed: 0 }
        for (const result of results) counts[result.outcome] = (counts[result.outcome] || 0) + 1
        reply(res, 200, { ok: true, results, counts })
      } catch (cause) {
        reply(res, 500, { ok: false, error: messageOf(cause) })
      }
    },
  }))

  ctx.effect(() => async () => {
    await Promise.all([...runtimes.values()].map((runtime) => runtime.dispose().catch(() => {})))
    runtimes.clear()
  })

  // Prune stores of Sessions that are no longer live.
  void (async () => {
    try {
      const sessionsDir = join(root, 'sessions')
      const live = new Set([...runtimes.values()].map((runtime) => slug(runtime.id)))
      const cutoff = Date.now() - settings.retentionDays * 24 * 60 * 60 * 1000
      for (const entry of await readdir(sessionsDir).catch(() => [])) {
        if (live.has(entry)) continue
        const dir = join(sessionsDir, entry)
        const info = await statMaybe(dir)
        if (info !== null && info.mtimeMs < cutoff) await rm(dir, { recursive: true, force: true }).catch(() => {})
      }
    } catch { /* pruning is best effort */ }
  })()

  ctx.logger.info('change-undo: ready (store ' + join(root, 'sessions') + ')')
}

/* -------------------------------- test hooks ------------------------------ */

/** Internals exposed for the offline selftest. */
export const __test = {
  captureFile,
  reconstructBefore,
  splitContent,
  createStore,
  buildPlan,
  executePlan,
  planFile,
  SessionRuntime,
  sha256,
  toPosix,
  looksBinary,
  isInside,
  sameOrigin,
  VERSION,
}
