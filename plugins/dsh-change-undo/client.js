/**
 * dsh-change-undo — browser half.
 *
 * Adds one strip to the completed-Turn tail, directly under the Harness's
 * changed-files card: it counts the files that turn touched and undoes them in
 * a click. The strip talks to the package's host half over
 * /dsh-change-undo/{status,undo,redo}; the host owns every byte it restores.
 *
 * Behaviour:
 *   · a clean turn (no conflicts, nothing unrevertible) undoes on the first
 *     click;
 *   · anything else opens a review list first, where each file can be
 *     unchecked and conflicting files are marked;
 *   · after a successful undo the strip offers one click back, plus the
 *     backup directory the host wrote;
 *   · a session with several recorded turns offers "undo the whole session".
 *
 * Loaded by package.json's dsh.client declaration; composed by
 * cordis.patch.yml.
 *
 * @module dsh-change-undo/client
 */
window.__ModuleLoader__.load({
  id: 'dsh-change-undo',
  factory: (require) => {
    const React = require('react')
    const h = React.createElement

    const NS = 'dsh-change-undo'
    const STATUS_ROUTE = '/dsh-change-undo/status'
    const UNDO_ROUTE = '/dsh-change-undo/undo'
    const REDO_ROUTE = '/dsh-change-undo/redo'
    const REPORT_ROUTE = '/dsh-change-undo/client-report'
    const STYLE_ID = NS + '/client.css'

    /* ------------------------------- copy -------------------------------- */

    const STRINGS = {
      label: ['撤销修改', 'Undo changes'],
      labelOne: ['撤销 1 个文件', 'Undo 1 file'],
      labelMany: ['撤销 {count} 个文件', 'Undo {count} files'],
      sessionLabel: ['撤销本次会话全部修改', 'Undo every change in this session'],
      title: ['本轮改动可以一键还原', 'This turn can be undone'],
      subtitle: ['还原到本轮开始前的内容；覆盖前会先备份', 'Restores the content from before this turn; the current bytes are backed up first'],
      ready: ['可撤销', 'undoable'],
      conflict: ['之后被改过', 'changed later'],
      unrevertible: ['无法撤销', 'no before-state'],
      noop: ['已是原样', 'unchanged'],
      skipped: ['已跳过', 'skipped'],
      restored: ['已还原', 'restored'],
      deleted: ['已删除', 'deleted'],
      failed: ['失败', 'failed'],
      confirm: ['确认撤销', 'Undo'],
      confirmForce: ['覆盖并撤销', 'Overwrite and undo'],
      cancel: ['取消', 'Cancel'],
      review: ['选择文件并撤销', 'Choose files and undo'],
      working: ['正在撤销…', 'Undoing…'],
      doneRestored: ['已还原 {count} 个文件', 'Restored {count} files'],
      doneDeleted: ['，删除 {count} 个新建文件', ', removed {count} created files'],
      doneSkipped: ['，跳过 {count} 个', ', skipped {count}'],
      undone: ['撤销此操作', 'Undo this'],
      undoneDone: ['已恢复撤销前的状态', 'Restored the undone state'],
      backup: ['备份目录', 'Backup folder'],
      retry: ['重试', 'Retry'],
      details: ['详情', 'Details'],
      hideDetails: ['收起', 'Hide'],
      error: ['操作失败：{message}', 'Failed: {message}'],
      loadError: ['读取改动失败：{message}', 'Could not read the changes: {message}'],
      noChanges: ['本轮没有可撤销的改动', 'Nothing to undo for this turn'],
      filesCount: ['{count} 个文件', '{count} files'],
      partialNote: ['本轮记录不完整：{count} 个文件没有撤销来源', 'Incomplete record: {count} files have no before-state'],
      diffNote: ['本轮按内置对比反推：只有文件当前内容与该轮结束时一致才会写入', 'Derived from the recorded comparison; a file is written only while its content still matches the turn end'],
      unavailableTitle: ['本轮改动无法撤销', 'This turn cannot be undone'],
      unavailableNote: ['这一轮发生在撤销记录建立之前（或宿主重启过），系统里没有留下改动前的原文。从插件装好之后的轮次起，改动都会先存一份副本。', 'This turn predates the undo records (or the Host restarted), so no copy of the original bytes exists. Turns recorded since the plugin was installed are undoable.'],
      scopeNote: ['本轮', 'this turn'],
      scopeSession: ['整个会话', 'whole session'],
      reopen: ['查看文件', 'Review files'],
    }

    const dictFor = (at) => {
      const out = {}
      for (const key of Object.keys(STRINGS)) out['undo.' + key] = STRINGS[key][at]
      return out
    }
    const ZH = dictFor(0)
    const EN = dictFor(1)

    /* ------------------------------- styles ------------------------------- */

    const CSS_LINES = [
      '.cu-root{display:flex;flex-direction:column;gap:0;margin-top:2px;border:.5px solid var(--dsw-alias-border-l1);border-radius:12px;background:var(--dsw-alias-bg-layer-2,var(--dsw-alias-bg-module-platform));color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px;overflow:hidden}',
      '.cu-row{display:flex;align-items:center;gap:8px;padding:7px 10px;min-width:0}',
      '.cu-icon{display:inline-flex;align-items:center;justify-content:center;width:20px;height:20px;flex:none;color:var(--dsw-alias-label-tertiary)}',
      '.cu-title{display:flex;align-items:baseline;gap:8px;min-width:0;flex:1;flex-wrap:wrap}',
      '.cu-name{color:var(--dsw-alias-label-primary);font-size:13px;white-space:nowrap}',
      '.cu-meta{color:var(--dsw-alias-label-tertiary);font-size:11px;white-space:nowrap;font-variant-numeric:tabular-nums}',
      '.cu-add{color:var(--dsw-alias-state-success-primary,#2a2)}',
      '.cu-del{color:var(--dsw-alias-state-error-primary,#d33)}',
      '.cu-spacer{flex:1}',
      '.cu-button{appearance:none;border:0;border-radius:8px;background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.14));color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;height:26px;padding:0 10px;cursor:pointer;white-space:nowrap}',
      '.cu-button:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.22))}',
      '.cu-button:disabled{opacity:.45;cursor:default}',
      '.cu-button[data-tone="danger"]{background:var(--dsw-alias-state-error-primary,#c0392b);color:#fff}',
      '.cu-button[data-tone="danger"]:hover:not(:disabled){filter:brightness(1.06)}',
      '.cu-button[data-tone="ghost"]{background:transparent;color:var(--dsw-alias-label-tertiary);padding:0 6px}',
      '.cu-link{appearance:none;border:0;background:0 0;color:var(--dsw-alias-brand-primary);font:inherit;font-size:11px;cursor:pointer;padding:0 2px;white-space:nowrap}',
      '.cu-panel{border-top:.5px solid var(--dsw-alias-border-l2);padding:4px 10px 8px;display:flex;flex-direction:column;gap:2px;max-height:260px;overflow:auto}',
      '.cu-item{display:flex;align-items:center;gap:8px;padding:3px 0;min-width:0}',
      '.cu-check{width:14px;height:14px;flex:none;accent-color:var(--dsw-alias-brand-primary)}',
      '.cu-path{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-secondary);direction:rtl;text-align:left}',
      '.cu-badge{flex:none;font-size:10px;padding:1px 6px;border-radius:9px;border:.5px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-tertiary)}',
      '.cu-badge[data-state="ready"]{color:var(--dsw-alias-state-success-primary,#2a2);border-color:currentColor}',
      '.cu-badge[data-state="conflict"]{color:var(--dsw-alias-state-warn-primary,#c98a00);border-color:currentColor}',
      '.cu-badge[data-state="unrevertible"],.cu-badge[data-state="failed"]{color:var(--dsw-alias-state-error-primary,#d33);border-color:currentColor}',
      '.cu-foot{display:flex;align-items:center;gap:8px;padding:6px 0 0;border-top:.5px solid var(--dsw-alias-border-l2);margin-top:4px}',
      '.cu-note{color:var(--dsw-alias-label-tertiary);font-size:11px}',
      '.cu-error{color:var(--dsw-alias-state-error-primary,#d33);font-size:11px;word-break:break-word;padding:2px 0}',
      '.cu-mono{font-family:var(--ds-font-family-code);font-size:10px;word-break:break-all}',
      '.cu-empty{color:var(--dsw-alias-label-tertiary);font-size:11px;padding:2px 0}',
    ]
    const CSS = CSS_LINES.join('\n')

    function installStyles() {
      if (typeof document === 'undefined') return () => {}
      for (const stale of document.querySelectorAll('style[data-plugin-css=' + JSON.stringify(STYLE_ID) + ']')) stale.remove()
      const tag = document.createElement('style')
      tag.dataset.plugin = NS
      tag.dataset.pluginCss = STYLE_ID
      tag.textContent = CSS
      document.head.appendChild(tag)
      return () => { tag.remove() }
    }

    /* -------------------------------- data -------------------------------- */

    async function api(path, options) {
      const response = await fetch(path, options)
      const payload = await response.json().catch(() => null)
      if (!response.ok || payload === null || payload.ok !== true) {
        const reason = payload && typeof payload.error === 'string' ? payload.error : 'HTTP ' + response.status
        throw new Error(reason)
      }
      return payload
    }

    const statusUrl = (sessionId, seq, scope) =>
      STATUS_ROUTE + '?sessionId=' + encodeURIComponent(sessionId) + '&seq=' + String(seq) + '&scope=' + scope

    const postJson = (path, body) => api(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify(body),
    })

    /**
     * Tell the host half that this bundle ran (or that the strip mounted).
     * Fire and forget: a failed report must never disturb the page.
     */
    function report(payload) {
      try {
        void fetch(REPORT_ROUTE, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify(payload),
        }).catch(() => {})
      } catch { /* ignore */ }
    }

    /** Fetch the turn's undo plan, and refetch whenever the nonce changes. */
    function useStatus(sessionId, seq, scope, nonce) {
      const [state, setState] = React.useState({ kind: 'loading' })
      React.useEffect(() => {
        if (typeof seq !== 'number') { setState({ kind: 'absent' }); return undefined }
        let cancelled = false
        setState({ kind: 'loading' })
        api(statusUrl(sessionId, seq, scope))
          .then((value) => { if (!cancelled) setState({ kind: 'ready', value }) })
          .catch((cause) => { if (!cancelled) setState({ kind: 'error', error: String(cause && cause.message ? cause.message : cause) }) })
        return () => { cancelled = true }
      }, [sessionId, seq, scope, nonce])
      return state
    }

    /* ------------------------------ decisions ----------------------------- */

    /**
     * How the first click should behave for one plan.
     * @param value - the host status payload.
     * @returns 'hidden', 'direct', or 'review'.
     */
    function decide(value, turnNumber) {
      if (value === null || value === undefined) return 'hidden'
      if (value.available !== true) {
        // Say why the newest turn of a session has no strip, instead of silence.
        return (typeof value.sessionLastTurn === 'number' && value.sessionLastTurn === turnNumber) ? 'notice' : 'hidden'
      }
      const counts = value.counts
      if (counts === undefined || counts === null || counts.files === 0) return 'hidden'
      // A turn with no undoable file earns no strip at all.
      if (counts.ready + counts.conflicts === 0) return 'hidden'
      // Undo always goes through the list: one click opens it, a second confirms.
      return 'review'
    }

    /** The files an undo would act on right now. */
    function actionable(value) {
      if (value === null || value === undefined || Array.isArray(value.files) !== true) return []
      return value.files.filter((file) => file.state === 'ready' || file.state === 'conflict')
    }

    /** One-line summary of an undo result. */
    function summarize(counts, t) {
      if (counts === undefined || counts === null) return ''
      const parts = [t('undo.doneRestored', { count: String(counts.restored || 0) })]
      if (counts.deleted > 0) parts.push(t('undo.doneDeleted', { count: String(counts.deleted) }))
      if (counts.skipped > 0) parts.push(t('undo.doneSkipped', { count: String(counts.skipped) }))
      if (counts.failed > 0) parts.push(t('undo.failed') + ' ' + String(counts.failed))
      return parts.join('')
    }

    /* ------------------------------- widgets ------------------------------ */

    function UndoIcon() {
      return h('svg', { width: 15, height: 15, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
        h('path', {
          d: 'M3.2 6.2A5.2 5.2 0 1 1 3 9.4M3.2 6.2V2.9M3.2 6.2h3.3',
          stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round', strokeLinejoin: 'round',
        }))
    }

    function Badge({ state, t }) {
      const key = state === 'ready' ? 'undo.ready'
        : state === 'conflict' ? 'undo.conflict'
          : state === 'noop' ? 'undo.noop'
            : state === 'failed' ? 'undo.failed'
              : 'undo.unrevertible'
      return h('span', { className: 'cu-badge', 'data-state': state }, t(key))
    }

    function FileRow({ file, checked, onToggle, t }) {
      const disabled = file.state !== 'ready' && file.state !== 'conflict'
      return h('label', { className: 'cu-item' },
        h('input', {
          className: 'cu-check',
          type: 'checkbox',
          checked: checked === true,
          disabled,
          onChange: () => { onToggle(file.path) },
        }),
        h('span', { className: 'cu-path', title: file.display }, file.display),
        h(Badge, { state: file.state, t }),
      )
    }

    /* ------------------------------ component ----------------------------- */

    /** True for a usable sequence number. */
    function isSeq(value) {
      return typeof value === 'number' && Number.isFinite(value)
    }

    /**
     * The strip under the changed-files card.
     * @param props - turn tail owner props plus the localized translate function.
     */
    function UndoTail(props) {
      const sessionId = props.sessionId
      const t = props.t
      const turn = props.turn
      const own = turn && turn.data && typeof turn.data.get === 'function' ? turn.data.get('changeUndo') : undefined
      // The deliverables plugin publishes the same announcement; use it when our
      // own turn data did not arrive (different activation order, older build).
      const delivered = turn && turn.data && typeof turn.data.get === 'function' ? turn.data.get('deliverables') : undefined
      const announcement = own !== undefined && own !== null ? own : (delivered && delivered.changes)
      const seq = announcement && isSeq(announcement.seq) ? announcement.seq : null
      const [scope, setScope] = React.useState('turn')
      const [nonce, setNonce] = React.useState(0)
      const status = useStatus(sessionId, seq, scope, nonce)
      const [open, setOpen] = React.useState(false)
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState(null)
      const [result, setResult] = React.useState(null)
      const [redoId, setRedoId] = React.useState(null)
      const [picked, setPicked] = React.useState(null)
      const [details, setDetails] = React.useState(false)

      const value = status.kind === 'ready' ? status.value : null
      const mode = result !== null ? 'done' : decide(value, turn && typeof turn.turn === 'number' ? turn.turn : null)
      React.useEffect(() => {
        if (status.kind !== 'ready') return undefined
        report({ kind: 'mount', seq: seq, mode: mode, partial: value !== null && value.partial === true, counts: value === null ? null : value.counts })
        return undefined
      }, [seq, mode, status.kind])
      const rows = value !== null && Array.isArray(value.files) ? value.files : []
      const counts = value !== null && value.counts ? value.counts : { files: 0, ready: 0, conflicts: 0, unrevertible: 0, noop: 0 }

      const partial = value !== null && value !== undefined && value.partial === true
      const selection = picked !== null
        ? picked
        : new Set(partial ? [] : rows.filter((file) => file.state === 'ready').map((file) => file.path))

      const toggle = (path) => {
        const base = new Set(selection)
        if (base.has(path)) base.delete(path)
        else base.add(path)
        setPicked(base)
      }

      const runUndo = async (force) => {
        if (!isSeq(seq) || busy) return
        setBusy(true)
        setError(null)
        try {
          // Send exactly the checked files, so the list on screen is the list undone.
          const paths = [...selection]
          const payload = await postJson(UNDO_ROUTE, { sessionId, seq, scope, force: force === true, paths })
          setResult(payload)
          setRedoId(payload.actionId)
          setPicked(null)
          setDetails(false)
          setNonce((current) => current + 1)
        } catch (cause) {
          setError(String(cause && cause.message ? cause.message : cause))
        } finally {
          setBusy(false)
        }
      }

      const runRedo = async () => {
        if (redoId === null || busy) return
        setBusy(true)
        setError(null)
        try {
          await postJson(REDO_ROUTE, { sessionId, actionId: redoId })
          setResult(null)
          setRedoId(null)
          setNonce((current) => current + 1)
        } catch (cause) {
          setError(String(cause && cause.message ? cause.message : cause))
        } finally {
          setBusy(false)
        }
      }

      if (status.kind === 'error') {
        return h('div', { className: 'cu-root', 'data-change-undo': '' },
          h('div', { className: 'cu-row' },
            h('span', { className: 'cu-icon' }, h(UndoIcon)),
            h('span', { className: 'cu-title' }, h('span', { className: 'cu-name' }, t('undo.label'))),
            h('span', { className: 'cu-spacer' }),
            h('button', { type: 'button', className: 'cu-button', onClick: () => { setNonce((current) => current + 1) } }, t('undo.retry')),
          ),
          h('div', { className: 'cu-error' }, t('undo.loadError', { message: status.error })),
        )
      }
      if (mode === 'notice') {
        return h('div', { className: 'cu-root', 'data-change-undo': '' },
          h('div', { className: 'cu-row' },
            h('span', { className: 'cu-icon' }, h(UndoIcon)),
            h('span', { className: 'cu-title' }, h('span', { className: 'cu-name' }, t('undo.unavailableTitle'))),
          ),
          h('div', { className: 'cu-panel' }, h('div', { className: 'cu-note' }, t('undo.unavailableNote'))),
        )
      }
      if (mode === 'hidden') return null

      const total = counts.ready + counts.conflicts
      const label = total === 1 ? t('undo.labelOne') : t('undo.labelMany', { count: String(Math.max(total, 1)) })
      const added = rows.reduce((sum, file) => sum + (typeof file.added === 'number' ? file.added : 0), 0)
      const deleted = rows.reduce((sum, file) => sum + (typeof file.deleted === 'number' ? file.deleted : 0), 0)
      const sessionTurns = value && value.session && typeof value.session.turns === 'number' ? value.session.turns : 1
      const canWholeSession = scope === 'turn' && sessionTurns > 1
      const showPanel = result === null && open === true

      return h('div', { className: 'cu-root', 'data-change-undo': '' },
        h('div', { className: 'cu-row' },
          h('span', { className: 'cu-icon' }, h(UndoIcon)),
          h('span', { className: 'cu-title' },
            h('span', { className: 'cu-name' }, result !== null ? summarize(result.counts, t) : label),
            value !== null && result === null
              ? h('span', { className: 'cu-meta' },
                t('undo.filesCount', { count: String(counts.files) }),
                added + deleted > 0 ? ' · ' : '',
                added > 0 ? h('span', { className: 'cu-add' }, '+' + String(added)) : null,
                added > 0 && deleted > 0 ? ' ' : null,
                deleted > 0 ? h('span', { className: 'cu-del' }, '−' + String(deleted)) : null)
              : null,
          ),
          h('span', { className: 'cu-spacer' }),
          result !== null
            ? h('button', { type: 'button', className: 'cu-link', disabled: busy, onClick: () => { void runRedo() } }, t('undo.undone'))
            : null,
          result === null
            ? h('button', {
              type: 'button',
              className: 'cu-button',
              'aria-expanded': showPanel,
              disabled: busy,
              onClick: () => { setOpen((current) => !current) },
            }, showPanel ? t('undo.hideDetails') : t('undo.review'))
            : null,
          result !== null
            ? h('button', { type: 'button', className: 'cu-button', 'data-tone': 'ghost', onClick: () => { setDetails((current) => !current) } }, details ? t('undo.hideDetails') : t('undo.details'))
            : null,
        ),
        showPanel
          ? h('div', { className: 'cu-panel' },
            h('div', { className: 'cu-note' }, t('undo.subtitle')),
            value !== null && value.derived === 'diff'
              ? h('div', { className: 'cu-note' }, t('undo.diffNote'))
              : null,
            value !== null && value.partial === true && value.derived !== 'diff' && counts.unrevertible > 0
              ? h('div', { className: 'cu-note' }, t('undo.partialNote', { count: String(counts.unrevertible) }))
              : null,
            rows.map((file) => h(FileRow, {
              key: file.path,
              file,
              checked: selection.has(file.path),
              onToggle: toggle,
              t,
            })),
            h('div', { className: 'cu-foot' },
              canWholeSession
                ? h('button', { type: 'button', className: 'cu-link', onClick: () => { setScope('session'); setPicked(null) } }, t('undo.sessionLabel'))
                : null,
              scope === 'session'
                ? h('button', { type: 'button', className: 'cu-link', onClick: () => { setScope('turn'); setPicked(null) } }, t('undo.scopeNote'))
                : null,
              h('span', { className: 'cu-spacer' }),
              h('button', {
                type: 'button',
                className: 'cu-button',
                'data-tone': 'danger',
                disabled: busy || (selection.size === 0 && counts.conflicts === 0),
                onClick: () => { void runUndo(counts.conflicts > 0) },
              }, busy ? t('undo.working') : (counts.conflicts > 0 ? t('undo.confirmForce') : t('undo.confirm'))),
            ),
          )
          : null,
        result !== null && details
          ? h('div', { className: 'cu-panel' },
            (Array.isArray(result.results) ? result.results : []).map((entry) => h('div', { key: entry.path, className: 'cu-item' },
              h('span', { className: 'cu-path', title: entry.path }, entry.display),
              h(Badge, {
                state: entry.outcome === 'restored' || entry.outcome === 'deleted' ? 'ready'
                  : entry.outcome === 'failed' ? 'failed' : 'noop',
                t,
              }),
            )),
            result.trashDir
              ? h('div', { className: 'cu-note' }, t('undo.backup') + ': ', h('span', { className: 'cu-mono' }, String(result.trashDir)))
              : null,
          )
          : null,
        error !== null
          ? h('div', { className: 'cu-error' }, t('undo.error', { message: error }))
          : null,
      )
    }

    /* ------------------------------- assembly ----------------------------- */

    /**
     * The turn-data definition that carries the latest change announcement
     * into the completed-turn tail.
     */
    const changeUndoDefinition = {
      kind: 'changeUndo',
      match: (event) => {
        if (event.type === 'turn/start') return { id: String(event.data.turn), role: 'start' }
        if (event.type === 'workspace/changes') return { id: String(event.data.turn), role: 'update' }
        return null
      },
      start: (_context, match) => ({ turn: match.event.data.turn, seq: null }),
      update: (context, match) => {
        if (match.event.type !== 'workspace/changes') return context.state
        return { ...context.state, seq: match.event.seq }
      },
      buildLocationData: (context, scope, previous) => {
        if (scope !== 'turn' || context.state === undefined || context.state.seq === null) return null
        if (previous && previous.kind === 'turn' && previous.turn === context.state.turn
          && previous.key === 'changeUndo' && previous.value.seq === context.state.seq) return previous
        return {
          kind: 'turn',
          turn: context.state.turn,
          key: 'changeUndo',
          value: { seq: context.state.seq },
        }
      },
    }

    const inject = ['slots', 'locale', 'uiConversation']

    /**
     * Register the dictionaries, the turn-data definition, and the tail strip.
     * @param ctx - client root context.
     */
    function apply(ctx) {
      const slots = (typeof ctx.get === 'function' ? ctx.get('slots') : undefined) || ctx.slots
      if (slots === undefined || slots === null) return
      ctx.effect(() => installStyles(), 'change-undo: styles')
      ctx.effect(() => ctx.locale.register(NS, { zh: ZH, en: EN }), 'change-undo: dictionaries')
      const conversation = (typeof ctx.get === 'function' ? ctx.get('uiConversation') : undefined) || ctx.uiConversation
      if (conversation !== undefined && conversation !== null && conversation.events !== undefined) {
        ctx.effect(() => conversation.events.register(changeUndoDefinition), 'change-undo: turn data')
      }
      ctx.effect(() => slots.inject('conversation.chat.turnTail', () => slots.register({
        name: 'conversation.chat.turnTail',
        id: 'change-undo-tail',
        order: 1,
        locale: NS,
      }, UndoTail)), 'change-undo: turn tail')
      report({ kind: 'apply', slots: true, conversation: conversation !== undefined && conversation !== null })
    }

    return {
      name: NS,
      inject,
      apply,
      __test: { decide, actionable, summarize, statusUrl, changeUndoDefinition, STRINGS },
    }
  },
})
