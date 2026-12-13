/**
 * dsh-session-context —— 浏览器半边。
 *
 * 三处注册：
 *  1) conversation.input.model.options —— 模型菜单里推理强度下面**再一格**，与核心 .cell 同值
 *     （34px / padding 0 8px / 13px·20px / 值色 label-tertiary / 12px 箭头）。点一下就地展开挡位，
 *     展开出来的行用核心自己的 .option 语汇。
 *  2) conversation.input.right —— 不渲染任何元素的镜像，只把「当前有效长度」推给触发按钮里那段 DOM。
 *  3) settings.section —— 设置页，维护挡位列表。
 *
 * 版式纪律：**所有尺寸与配色都写在 style 里**，不依赖任何注入样式表；注入的那一条只提供
 * :focus-visible 焦点环（缺失也不影响外观）。这样即便样式注入被拦、被 CSP 挡、或时序错位，
 * 字体与尺寸仍与核心逐值一致。另附只读自检：把核心控件与本插件控件的计算样式回传宿主，
 * 供无 GUI 时实测核对。
 */

window.__ModuleLoader__.load({
  id: 'dsh-session-context',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    /** 客户端版本号：宿主自检回执里会带上，用来确认页面跑的是哪一版代码。 */
    const CLIENT_REV = 10

    const ROUTE = '/dsh-session-context'
    const CACHE_TTL_MS = 5000
    const HOVER_BG = 'var(--dsw-alias-interactive-bg-hover)'

    const ZH = {
      rowLabel: '会话上下文',
      follow: '跟随模型',
      switched: '模型已切换',
      unpinned: '未定路由',
      routeUnknown: '现在拿不到这个会话的模型路由（页面刚打开或会话未载入），先按记录值显示。',
      needSession: '先在这个会话里发一条消息，再设置上下文长度。',
      loading: '读取中…',
      failed: '读取失败',
      rowTitle: '只对当前会话的当前模型生效；子代理（含插件提供的子代理）不受影响。',
      sectionLabel: '会话上下文',
      pageTitle: '会话上下文覆盖',
      pageDesc: '在会话的模型菜单里把本会话的上下文长度覆写成某个挡位。覆盖只对当前会话的当前模型生效，子代理不受影响。这里维护的就是菜单里的挡位列表。',
      tiersTitle: '挡位列表',
      tiersHint: '每行一个挡位，支持 200K、500K、1M、1.5M 这类写法，也支持纯数字 200000；无效行会被丢弃，重复挡位自动去重、按升序排列。',
      save: '保存',
      saving: '保存中…',
      reset: '恢复默认（200K / 500K / 1M）',
      saved: '已保存',
      retry: '重试',
      fileLabel: '存储位置',
      semanticsTitle: '生效方式',
      semantics: '覆写的是本机对「上下文容量」的认知：压缩阈值、占用率百分比、token-meter 统计都按覆盖值计算；它不会改变供应商侧的真实上限，设得比模型实际能力更大时，请求仍可能被供应商拒绝。',
      scopeTitle: '作用域',
      scope: '记录按「会话 id + provider/model」精确匹配：换模型后旧记录自动失效（菜单里会标注），换回原模型会重新生效；子代理会话是另一个会话 id，因此永远不继承父会话的覆盖。会话还没有任何模型记录时（新建会话、页面刚打开），记录先按「未定路由」保存，等这个会话第一次真正调用模型时钉死到那条路由。',
    }

    const EN = {
      rowLabel: 'Session context',
      follow: 'Model default',
      switched: 'Model changed',
      unpinned: 'Any model',
      routeUnknown: 'This session\u2019s model route is unavailable right now (the page just opened or the session is not loaded); the recorded value is shown.',
      needSession: 'Send one message in this session first, then set the context length.',
      loading: 'Loading…',
      failed: 'Load failed',
      rowTitle: 'Applies to this session and its current model only; subagents (including plugin-provided ones) are not affected.',
      sectionLabel: 'Session context',
      pageTitle: 'Session context override',
      pageDesc: 'Override this session\u2019s context window from the composer model menu. The override binds to this session and its current model; subagents are unaffected. This page maintains the tier list shown in that menu.',
      tiersTitle: 'Tiers',
      tiersHint: 'One tier per line. Accepts 200K, 500K, 1M, 1.5M, or a plain number such as 200000. Invalid lines are dropped, duplicates removed, ascending order applied.',
      save: 'Save',
      saving: 'Saving…',
      reset: 'Reset to 200K / 500K / 1M',
      saved: 'Saved',
      retry: 'Retry',
      fileLabel: 'Stored at',
      semanticsTitle: 'What it changes',
      semantics: 'The override changes locally how much context DSH believes the model has: compaction thresholds, occupancy percentage and token-meter figures follow it. It does not raise the provider-side limit; a value above what the model really supports may still be rejected by the provider.',
      scopeTitle: 'Scope',
      scope: 'Records match on session id plus provider/model exactly: switching models makes the record inactive (the menu says so) and switching back reactivates it. A subagent session has its own id, so it never inherits the parent override. When a session has no model record yet (a new session, or a page that just opened), the record is stored as "any model" and pinned to the route of that session\u2019s first real model call.',
    }

    // ── 与核心逐值对齐的尺寸表（全部内联，不依赖样式表） ──────────────
    const RADIUS_MD = 'var(--dsw-radius-md)'
    const FONT = '13px'
    const LINE = '20px'

    /** 核心 .cell 的逐值副本：34px / padding 0 8px / gap 6 / 13px·20px。 */
    const CELL_STYLE = {
      boxSizing: 'border-box', borderRadius: RADIUS_MD, width: 'auto', minWidth: '100%', height: 34,
      color: 'var(--dsw-alias-label-primary)', cursor: 'pointer', textAlign: 'left', background: 'transparent',
      border: 'none', outline: 'none', display: 'flex', alignItems: 'center', gap: 6, padding: '0 8px',
      fontSize: FONT, lineHeight: LINE, fontWeight: 400, fontFamily: 'inherit', margin: 0,
    }
    const CELL_LABEL_STYLE = { flex: 'none', whiteSpace: 'nowrap' }
    const CELL_VALUE_STYLE = {
      flex: 'auto', minWidth: 0, textAlign: 'right', color: 'var(--dsw-alias-label-tertiary)',
      overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
    }
    const CHEVRON_STYLE = { flex: 'none', width: 12, height: 12, color: 'var(--dsw-alias-menu-icon)', transition: 'transform 120ms ease' }

    /** 核心 .option 的逐值副本：min-height 34 / padding 5px 7px / gap 6 / 继承字号（菜单同一档）。 */
    const OPTION_STYLE = {
      boxSizing: 'border-box', borderRadius: RADIUS_MD, width: 'auto', minWidth: '100%', minHeight: 34,
      color: 'inherit', cursor: 'pointer', textAlign: 'left', background: 'transparent', border: 'none',
      outline: 'none', display: 'flex', alignItems: 'center', gap: 6, padding: '5px 7px', fontFamily: 'inherit', margin: 0,
    }
    /** 核心 .check 的逐值副本：14px 勾选位，颜色 label-primary。 */
    const CHECK_STYLE = { flex: '0 0 14px', display: 'grid', placeItems: 'center', color: 'var(--dsw-alias-label-primary)' }
    const OPTION_LABEL_STYLE = { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }

    /** 挡位下面那行提示（未定路由 / 会话读不出来）：不进核心语汇，只做说明，可换行。 */
    const NOTE_STYLE = {
      margin: '2px 8px 4px', padding: 0, color: 'var(--dsw-alias-label-tertiary)',
      fontSize: '12px', lineHeight: '16px', whiteSpace: 'normal', fontFamily: 'inherit',
    }

    /** 焦点环：唯一的样式表内容，缺失不影响外观。 */
    const CSS_TEXT = [
      '.dsc-cell:focus-visible,.dsc-option:focus-visible,.dsc-btn:focus-visible{box-shadow:0 0 0 2px var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary))}',
    ].join('')

    /** 语言表：拿 locale 服务的当前语言，zh* 以外用英文。 */
    const pick = (ctx) => {
      try {
        const locale = typeof ctx.get === 'function' ? ctx.get('locale') : undefined
        if (locale === undefined || locale === null) return ZH
        const active = String(locale.getLocale().active || '')
        if (active !== '' && !/^zh/i.test(active)) return EN
      } catch {
        /* 拿不到语言就按中文 */
      }
      return ZH
    }

    async function call(path, init) {
      const hasBody = init !== undefined && init.body !== undefined
      const response = await fetch(ROUTE + path, {
        method: init !== undefined && init.method !== undefined ? init.method : 'GET',
        headers: hasBody ? { 'content-type': 'application/json' } : { accept: 'application/json' },
        credentials: 'same-origin',
        ...(hasBody ? { body: init.body } : {}),
      })
      let payload = null
      try {
        payload = await response.json()
      } catch {
        payload = null
      }
      if (!response.ok) {
        const message = payload !== null && typeof payload.error === 'string' ? payload.error : 'HTTP ' + String(response.status)
        throw new Error(message)
      }
      if (payload === null) throw new Error('宿主返回了非 JSON 响应')
      return payload
    }

    const errorText = (cause) => (cause !== null && cause !== undefined && cause.message !== undefined ? String(cause.message) : 'unknown')

    const store = { cache: new Map(), listeners: new Set() }

    function notify() {
      for (const listener of [...store.listeners]) {
        try {
          listener()
        } catch {
          /* 单个订阅者异常不影响其它人 */
        }
      }
    }

    function writeState(sessionId, state) {
      store.cache.set(sessionId, { at: Date.now(), state })
      notify()
      return state
    }

    function readState(sessionId) {
      const hit = store.cache.get(sessionId)
      return hit === undefined ? undefined : hit.state
    }

    function useSessionContext(sessionId) {
      const [tick, setTick] = React.useState(0)
      const [loading, setLoading] = React.useState(true)
      const [error, setError] = React.useState('')
      React.useEffect(() => {
        const listener = () => setTick((value) => value + 1)
        store.listeners.add(listener)
        return () => {
          store.listeners.delete(listener)
        }
      }, [])
      React.useEffect(() => {
        if (sessionId === undefined) {
          setLoading(false)
          return undefined
        }
        const cached = store.cache.get(sessionId)
        if (cached !== undefined && Date.now() - cached.at < CACHE_TTL_MS) {
          setLoading(false)
          return undefined
        }
        let alive = true
        setLoading(true)
        call('/state?sessionId=' + encodeURIComponent(sessionId) + '&adapter=1')
          .then((next) => {
            if (!alive) return
            writeState(sessionId, next)
            setLoading(false)
            setError('')
          })
          .catch((cause) => {
            if (!alive) return
            setLoading(false)
            setError(errorText(cause))
          })
        return () => {
          alive = false
        }
      }, [sessionId])
      return { state: sessionId === undefined ? undefined : readState(sessionId), loading, error, tick }
    }

    function useRoute(useProjection) {
      let selection
      try {
        selection = typeof useProjection === 'function' ? useProjection('modelSelection') : undefined
      } catch {
        // 投影服务本身出错时按「路由未知」处理，让宿主解析兜底，绝不让整格渲染崩掉。
        selection = undefined
      }
      const route = selection === null || selection === undefined
        ? undefined
        : (selection.next !== null && selection.next !== undefined ? selection.next : selection.lastUsed)
      return {
        provider: route !== null && route !== undefined && typeof route.provider === 'string' ? route.provider : '',
        model: route !== null && route !== undefined && typeof route.model === 'string' ? route.model : '',
      }
    }

    /** 记录是否「未定路由」：会话里还没有任何模型记录时先落的 wildcard，命中时由宿主钉死。 */
    function isUnpinned(record) {
      if (record === null || record === undefined) return false
      const provider = record.provider === undefined || record.provider === null ? '' : record.provider
      const model = record.model === undefined || record.model === null ? '' : record.model
      return provider === '' && model === ''
    }

    /**
     * 这个会话眼下的路由：优先用投影里的（用户点击那一刻看到的模型）；
     * 投影还没到（新会话 / 冷会话 / 页面刚打开）时退回宿主解析出来的 state.route。
     * @param {any} state - 一屏状态。
     * @param {{ provider: string, model: string }} route - 投影路由（未知时两段都是空串）。
     * @returns {{ provider: string, model: string } | null} 路由或 null。
     */
    function effectiveRoute(state, route) {
      if (route.provider !== '' && route.model !== '') return route
      const host = state === undefined || state === null ? null : state.route
      if (host === null || host === undefined) return null
      if (typeof host.provider !== 'string' || typeof host.model !== 'string') return null
      if (host.provider === '' || host.model === '') return null
      return { provider: host.provider, model: host.model }
    }

    function activeOverride(state, route) {
      const override = state === undefined || state === null ? null : state.override
      if (override === null || override === undefined) return null
      if (isUnpinned(override) === true) return override
      const current = effectiveRoute(state, route)
      if (current === null) return null
      if (override.provider !== current.provider || override.model !== current.model) return null
      return override
    }

    /**
     * 覆盖值该怎么显示（三态，别把「不知道」说成「已切换」）：
     *  - 没有记录 → ''（跟随模型）
     *  - 记录生效，或当前路由未知 → 记录的值
     *  - 当前路由已知但对不上 → ''（格子里另写「模型已切换」）
     * @param {any} state - 一屏状态。
     * @param {{ provider: string, model: string }} route - 投影路由。
     * @returns {string} 要显示的值或空串。
     */
    function shownLabel(state, route) {
      const record = state === undefined || state === null ? null : state.override
      if (record === null || record === undefined) return ''
      if (activeOverride(state, route) !== null) return labelOf(record)
      if (effectiveRoute(state, route) === null) return labelOf(record)
      return ''
    }

    function tiersOf(state) {
      return state !== undefined && state !== null && Array.isArray(state.tiers) ? state.tiers : []
    }

    function formatWindow(tokens) {
      const value = Number(tokens)
      if (!Number.isFinite(value) || value <= 0) return String(tokens)
      if (value >= 1000000 && value % 100000 === 0) return String(value / 1000000) + 'M'
      if (value % 1000 === 0) return String(value / 1000) + 'K'
      return String(value)
    }

    function labelOf(tier) {
      return tier !== undefined && tier !== null && typeof tier.label === 'string' ? tier.label : formatWindow(tier === undefined ? 0 : tier.tokens)
    }

    async function submit(sessionId, route, tokens) {
      // 路由未知时**不要**把空 provider/model 发上去：宿主会从会话状态自己解析，
      // 解析不到就落一条「未定路由」记录。老代码在这里发空串，被宿主拒成「provider 非法」。
      const body = { sessionId, tokens: tokens === null ? null : tokens }
      const provider = typeof route.provider === 'string' ? route.provider : ''
      const model = typeof route.model === 'string' ? route.model : ''
      if (provider !== '' && model !== '') {
        body.provider = provider
        body.model = model
      }
      const next = await call('/session', {
        method: 'POST',
        body: JSON.stringify(body),
      })
      return writeState(sessionId, next)
    }

    // ── 触发按钮里的上下文后缀（Max 右边那一段） ────────────────────
    // 核心没有「Max 右侧」的插槽（conversation.input.model.label 在它左边），
    // 所以直接在触发按钮内部、effort span 之后接一个 span，并克隆它的 class——
    // 这样字号/颜色/间距与 effort 完全同源；React 重渲染后由 MutationObserver 复位。
    const triggerSuffix = (function () {
      const ATTRIBUTE = 'data-dsc-context'
      const later = typeof requestAnimationFrame === 'function'
        ? (fn) => requestAnimationFrame(fn)
        : (fn) => setTimeout(fn, 60)
      let text = ''
      let node = null
      let observer = null
      let observed = null
      let timer = 0
      let queued = false

      const findTrigger = () => document.querySelector('[data-slot="conversation.input.model"] button')
      const pickEffort = (trigger) => {
        const kids = Array.prototype.slice.call(trigger.children)
        for (const el of kids) {
          if (String(el.className || '').indexOf('triggerEffort') >= 0) return el
        }
        const spans = kids.filter((el) => el.tagName === 'SPAN')
        return spans.length === 0 ? null : spans[spans.length - 1]
      }

      const markedIn = (trigger) => Array.prototype.slice.call(trigger.children)
        .filter((el) => typeof el.getAttribute === 'function' && el.getAttribute(ATTRIBUTE) !== null)

      /** 幂等：无论历史上留下几个，收敛成「有且仅有一个」，文本为空则全清。 */
      function render() {
        const trigger = findTrigger()
        if (trigger === null) {
          if (node !== null && typeof node.remove === 'function') node.remove()
          node = null
          return
        }
        const marked = markedIn(trigger)
        if (text === '') {
          for (const el of marked) el.remove()
          node = null
          return
        }
        const effort = pickEffort(trigger)
        const target = marked.length === 0 ? document.createElement('span') : marked[0]
        if (marked.length === 0) {
          target.setAttribute(ATTRIBUTE, '')
          target.style.pointerEvents = 'none'
        }
        for (let index = 1; index < marked.length; index += 1) marked[index].remove()
        if (target.textContent !== text) target.textContent = text
        const className = effort === null ? '' : String(effort.className || '')
        if (className !== '' && target.className !== className) target.className = className
        const after = effort === null ? null : effort.nextSibling
        if (target.parentNode !== trigger || (after !== null && after !== target)) {
          if (after === null) trigger.appendChild(target)
          else trigger.insertBefore(target, after)
        }
        node = target
      }

      function schedule() {
        if (queued) return
        queued = true
        later(() => { queued = false; render() })
      }

      function tick() {
        const host = document.querySelector('[data-slot="conversation.input.model"]')
        if (host !== null && host !== observed) {
          if (observer !== null && typeof observer.disconnect === 'function') observer.disconnect()
          observed = host
          if (typeof MutationObserver !== 'undefined') {
            observer = new MutationObserver(() => { schedule() })
            observer.observe(host, { childList: true, subtree: true, characterData: true })
          }
        }
        render()
      }

      return {
        install() {
          tick()
          if (timer === 0 && typeof setInterval === 'function') timer = setInterval(tick, 1500)
        },
        sync(next) {
          text = next === null || next === undefined ? '' : String(next).trim()
          schedule()
        },
        dispose() {
          if (timer !== 0) { clearInterval(timer); timer = 0 }
          if (observer !== null && typeof observer.disconnect === 'function') observer.disconnect()
          observer = null
          observed = null
          text = ''
          if (node !== null && typeof node.remove === 'function') node.remove()
          node = null
        },
      }
    })()

    /** 只做数据镜像：本身不渲染任何东西，把「当前是否有覆盖 + 值」推给上面的 DOM 后缀。 */
    function TriggerMirror(props) {
      const { sessionId, useProjection } = props
      const route = useRoute(useProjection)
      const { state } = useSessionContext(sessionId)
      const override = activeOverride(state, route)
      // 与菜单格同一套三态：路由未知时不要把后缀抹掉（那等于替用户断言「已切换」）。
      const text = shownLabel(state, route)
      React.useEffect(() => {
        triggerSuffix.sync(text)
        const timer = setTimeout(() => {
          reportDiagnostics('mirror', { sessionId, route, override, text })
        }, 500)
        return () => {
          clearTimeout(timer)
          triggerSuffix.sync('')
        }
      }, [text])
      return null
    }
    // ── 图标（12px 右箭头 / 14px 勾选，尺寸与核心一致） ──────────────

    function Chevron(props) {
      return h('svg', {
        viewBox: '0 0 16 16', width: 12, height: 12, 'aria-hidden': true, className: 'dsc-chevron',
        style: props.open === true ? { ...CHEVRON_STYLE, transform: 'rotate(90deg)' } : CHEVRON_STYLE,
      }, h('path', {
        d: 'M6 3.5 10.5 8 6 12.5', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round',
      }))
    }

    function Check() {
      return h('svg', { viewBox: '0 0 16 16', width: 14, height: 14, 'aria-hidden': true },
        h('path', { d: 'M3 8.4 6.3 11.6 13 4.4', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round' }))
    }

    // ── ① 模型菜单：推理强度下面一格 ────────────────────────────────

    function OptionRow(props) {
      const [hover, setHover] = React.useState(false)
      const selected = props.selected === true
      return h('button', {
        type: 'button',
        role: 'menuitemradio',
        'aria-checked': selected ? 'true' : 'false',
        className: 'dsc-option',
        disabled: props.disabled === true,
        title: props.title,
        onClick: props.onClick,
        onMouseEnter: () => { setHover(true) },
        onMouseLeave: () => { setHover(false) },
        style: hover && props.disabled !== true ? { ...OPTION_STYLE, background: HOVER_BG } : OPTION_STYLE,
      },
        h('span', { style: CHECK_STYLE }, selected ? h(Check) : null),
        h('span', { style: OPTION_LABEL_STYLE }, props.label))
    }

    function MenuCell(props) {
      const { sessionId, useProjection, locked, reportFailure } = props
      const text = React.useMemo(() => pick(props.__ctx), [props.__ctx])
      const route = useRoute(useProjection)
      // 新会话（blank）还没有 session id：写不了记录，挡位一律置灰并说明原因；
      // 但仍然用空 id 取一次 /state，好把挡位列表显示出来（宿主对空 id 只回挡位）。
      const hasSession = typeof sessionId === 'string' && sessionId !== ''
      const { state, loading, error } = useSessionContext(hasSession === true ? sessionId : '')
      const [open, setOpen] = React.useState(false)
      const [busy, setBusy] = React.useState(false)
      const [hover, setHover] = React.useState(false)
      const [failure, setFailure] = React.useState('')
      const [notice, setNotice] = React.useState('')
      const override = activeOverride(state, route)
      const record = state === undefined || state === null ? null : state.override
      const routeKnown = effectiveRoute(state, route) !== null
      const disabled = busy || locked === true || hasSession !== true

      React.useEffect(() => {
        const timer = setTimeout(() => { reportDiagnostics('menu-cell', { sessionId, route, override: activeOverride(readState(sessionId), route) }) }, 60)
        return () => { clearTimeout(timer) }
      }, [])

      let value = text.follow
      if (loading === true && state === undefined) value = text.loading
      else if (record !== null && record !== undefined) {
        // 三态：生效 → 记录值；已知失效 → 「模型已切换」；路由未知 → 仍显示记录值（不替用户断言已切换）。
        const shown = shownLabel(state, route)
        value = shown !== '' ? shown : text.switched
      } else if (error !== '') value = text.failed

      const apply = async (tokens) => {
        if (busy || locked === true) return
        if (hasSession !== true) {
          setFailure(text.needSession)
          if (typeof reportFailure === 'function') reportFailure(text.rowLabel + '：' + text.needSession)
          return
        }
        setBusy(true)
        try {
          const next = await submit(sessionId, route, tokens)
          setFailure('')
          const warning = next !== null && next !== undefined && typeof next.warning === 'string' ? next.warning : ''
          // 没绑定路由/读不出来时**不要**默默收起：菜单留着，把原因直接写在挡位下面。
          setNotice(warning)
          setOpen(warning !== '')
        } catch (cause) {
          const message = errorText(cause)
          setFailure(message)
          if (typeof reportFailure === 'function') reportFailure(text.rowLabel + '：' + message)
        } finally {
          setBusy(false)
        }
      }

      const rows = [
        h(OptionRow, {
          key: 'follow',
          label: text.follow,
          selected: record === null || record === undefined,
          disabled,
          title: hasSession === true ? text.rowTitle : text.needSession,
          onClick: () => { void apply(null) },
        }),
      ]
      for (const tier of tiersOf(state)) {
        rows.push(h(OptionRow, {
          key: 'tier-' + String(tier.tokens),
          label: labelOf(tier),
          selected: override !== null && Number(override.contextWindow) === Number(tier.tokens),
          disabled,
          title: hasSession === true ? text.rowTitle : text.needSession,
          onClick: () => { void apply(tier.tokens) },
        }))
      }

      const title = [text.rowTitle]
      if (record !== null && record !== undefined) {
        const adapter = Number.isSafeInteger(state.adapterWindow) ? '（模型真值 ' + formatWindow(state.adapterWindow) + '）' : ''
        const target = isUnpinned(record) === true ? text.unpinned : record.provider + '/' + record.model
        title.push('覆盖 ' + labelOf(record) + ' · ' + target + adapter)
      }
      if (record !== null && record !== undefined && routeKnown !== true) title.push(text.routeUnknown)
      if (notice !== '') title.push(notice)
      if (state !== undefined && state !== null && typeof state.warning === 'string' && state.warning !== '') title.push(state.warning)
      if (hasSession !== true) title.push(text.needSession)
      if (failure !== '') title.push(text.failed + '：' + failure)

      return h(React.Fragment, null,
        h('button', {
          type: 'button',
          role: 'menuitem',
          className: 'dsc-cell',
          'aria-expanded': open ? 'true' : 'false',
          disabled: locked === true,
          title: title.join('\n'),
          onClick: () => { setOpen((value) => !value) },
          onMouseEnter: () => { setHover(true) },
          onMouseLeave: () => { setHover(false) },
          style: hover && locked !== true ? { ...CELL_STYLE, background: HOVER_BG } : CELL_STYLE,
        },
          h('span', { className: 'dsc-cell-label', style: CELL_LABEL_STYLE }, text.rowLabel),
          h('span', { className: 'dsc-cell-value', style: CELL_VALUE_STYLE }, value),
          h(Chevron, { open })),
        open
          ? h('div', { style: { display: 'flex', flexDirection: 'column' } },
            ...rows,
            notice !== '' ? h('div', { className: 'dsc-note', style: NOTE_STYLE }, notice) : null)
          : null)
    }

    // ── ③ 设置页 ───────────────────────────────────────────────────

    const CARD_STYLE = {
      border: '1px solid color-mix(in srgb, currentColor 14%, transparent)',
      borderRadius: '10px',
      padding: '14px 16px',
      display: 'flex',
      flexDirection: 'column',
      gap: '8px',
    }

    const BUTTON_STYLE = {
      boxSizing: 'border-box', height: 28, padding: '0 10px', borderRadius: 'var(--dsw-radius-sm)',
      border: '1px solid color-mix(in srgb, currentColor 20%, transparent)', background: 'transparent',
      color: 'var(--dsw-alias-label-secondary)', fontSize: '12px', lineHeight: '20px',
      fontFamily: 'inherit', cursor: 'pointer', outline: 'none', whiteSpace: 'nowrap',
    }

    const BUTTON_PRIMARY_STYLE = {
      ...BUTTON_STYLE,
      background: 'var(--dsw-alias-button-primary-fill)',
      color: 'var(--dsw-alias-label-primary-foreground)',
      borderColor: 'transparent',
    }

    function SettingsPage(props) {
      const text = React.useMemo(() => pick(props.__ctx), [props.__ctx])
      const [phase, setPhase] = React.useState('loading')
      const [error, setError] = React.useState('')
      const [notice, setNotice] = React.useState('')
      const [draft, setDraft] = React.useState('')
      const [saved, setSaved] = React.useState([])
      const [filePath, setFilePath] = React.useState('')
      const [busy, setBusy] = React.useState(false)

      const load = React.useCallback(async () => {
        setPhase('loading')
        try {
          const payload = await call('/settings')
          const tiers = Array.isArray(payload.tiers) ? payload.tiers : []
          setSaved(tiers)
          setDraft(tiers.map((tier) => labelOf(tier)).join('\n'))
          setFilePath(typeof payload.path === 'string' ? payload.path : '')
          setPhase('ready')
          setError('')
        } catch (cause) {
          setPhase('error')
          setError(errorText(cause))
        }
      }, [])

      React.useEffect(() => {
        void load()
      }, [load])

      React.useEffect(() => {
        const timer = setTimeout(() => { reportDiagnostics('settings') }, 900)
        return () => { clearTimeout(timer) }
      }, [])

      const save = async (payload) => {
        if (busy) return
        setBusy(true)
        setNotice('')
        try {
          const next = await call('/settings', { method: 'POST', body: JSON.stringify(payload) })
          const tiers = Array.isArray(next.tiers) ? next.tiers : []
          setSaved(tiers)
          setDraft(tiers.map((tier) => labelOf(tier)).join('\n'))
          store.cache.clear()
          setNotice(text.saved)
          setPhase('ready')
          setError('')
        } catch (cause) {
          setError(errorText(cause))
        } finally {
          setBusy(false)
        }
      }

      const onSave = () => {
        const lines = draft.split('\n').map((line) => line.trim()).filter((line) => line !== '')
        void save({ tiers: lines })
      }

      const head = h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
        h('div', { style: { fontSize: '15px', fontWeight: 600 } }, text.pageTitle),
        h('div', { style: { fontSize: '12px', opacity: 0.7, lineHeight: '18px' } }, text.pageDesc))

      if (phase === 'error') {
        return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '12px' } },
          head,
          h('div', { style: CARD_STYLE },
            h('div', { style: { fontSize: '12px' } }, text.failed + '：' + error),
            h('button', { type: 'button', className: 'dsc-btn', style: BUTTON_STYLE, onClick: () => { void load() } }, text.retry)))
      }

      if (phase === 'loading') {
        return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '12px' } },
          head,
          h('div', { style: { fontSize: '12px', opacity: 0.6 } }, text.loading))
      }

      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '12px' } },
        head,
        h('div', { style: CARD_STYLE },
          h('div', { style: { fontSize: '13px', fontWeight: 600 } }, text.tiersTitle),
          h('div', { style: { fontSize: '12px', opacity: 0.66, lineHeight: '18px' } }, text.tiersHint),
          h('textarea', {
            value: draft,
            spellCheck: false,
            rows: 5,
            onChange: (event) => { setDraft(event.target.value); setNotice('') },
            style: {
              font: 'inherit',
              fontSize: '13px',
              lineHeight: '20px',
              padding: '8px 10px',
              borderRadius: '8px',
              color: 'inherit',
              background: 'color-mix(in srgb, currentColor 6%, transparent)',
              border: '1px solid color-mix(in srgb, currentColor 18%, transparent)',
              resize: 'vertical',
            },
          }),
          h('div', { style: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' } },
            h('button', { type: 'button', className: 'dsc-btn', style: BUTTON_PRIMARY_STYLE, disabled: busy, onClick: onSave },
              busy ? text.saving : text.save),
            h('button', { type: 'button', className: 'dsc-btn', style: BUTTON_STYLE, disabled: busy, onClick: () => { void save({ op: 'reset' }) } },
              text.reset),
            saved.length > 0
              ? h('span', { style: { fontSize: '12px', opacity: 0.66 } }, saved.map((tier) => labelOf(tier)).join(' / '))
              : null),
          notice !== '' ? h('div', { style: { fontSize: '12px', opacity: 0.8 } }, notice) : null,
          error !== '' ? h('div', { style: { fontSize: '12px', opacity: 0.9 } }, text.failed + '：' + error) : null,
          filePath !== ''
            ? h('div', { style: { fontSize: '12px', opacity: 0.5, lineHeight: '18px', wordBreak: 'break-all' } }, text.fileLabel + '：' + filePath)
            : null),
        h('div', { style: CARD_STYLE },
          h('div', { style: { fontSize: '13px', fontWeight: 600 } }, text.semanticsTitle),
          h('div', { style: { fontSize: '12px', opacity: 0.72, lineHeight: '18px' } }, text.semantics)),
        h('div', { style: CARD_STYLE },
          h('div', { style: { fontSize: '13px', fontWeight: 600 } }, text.scopeTitle),
          h('div', { style: { fontSize: '12px', opacity: 0.72, lineHeight: '18px' } }, text.scope)))
    }

    // ── 只读自检：把核心控件与本插件控件的计算样式回传宿主 ──────────

    let diagnosticsSent = 0

    /** 槽位注入回调真的跑到时才会 push —— 用来证明菜单里那一格确实挂上了。 */
    const registered = []

    function measure(el) {
      if (el === null || el === undefined || typeof getComputedStyle !== 'function') return null
      const rect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null
      const cs = getComputedStyle(el)
      return {
        text: String(el.textContent || '').trim().slice(0, 40),
        fontSize: cs.fontSize,
        lineHeight: cs.lineHeight,
        fontFamily: String(cs.fontFamily || '').slice(0, 40),
        fontWeight: cs.fontWeight,
        color: cs.color,
        background: cs.backgroundColor,
        borderRadius: cs.borderRadius,
        borderWidth: cs.borderTopWidth + ' ' + cs.borderTopStyle,
        padding: cs.padding,
        gap: cs.gap,
        height: cs.height,
        box: rect === null ? '' : Math.round(rect.width) + 'x' + Math.round(rect.height),
      }
    }

    /** 从核心样式表里取出 .cell 的哈希类名，用来做同构探针比对。 */
    function coreCellClass() {
      const tag = document.querySelector('style[data-plugin^="@deepseek-ai/dsh-client-ui-model-selection"]')
      if (tag === null || typeof tag.textContent !== 'string') return null
      const match = tag.textContent.match(/\.([A-Za-z0-9_-]+)_cell\{/)
      return match === null ? null : match[1] + '_cell'
    }

    /** React 会给数字补 px；探针直接写 CSSOM 不会，所以自己序列化一遍，保证比对公平。 */
    const PX_UNITLESS = ['opacity', 'zIndex', 'fontWeight', 'lineHeight', 'order', 'flex', 'flexGrow', 'flexShrink', 'zoom']
    function toCssText(style) {
      const parts = []
      for (const key of Object.keys(style)) {
        const value = style[key]
        if (value === null || value === undefined) continue
        const name = key.replace(/[A-Z]/g, (letter) => '-' + letter.toLowerCase())
        const unitless = PX_UNITLESS.indexOf(key) >= 0
        parts.push(name + ':' + (typeof value === 'number' && value !== 0 && !unitless ? String(value) + 'px' : String(value)))
      }
      return parts.join(';')
    }

    /** 在 body 里挂一个离屏隐藏节点量一次计算样式，随即移除（不影响可见界面）。 */
    function probe(className, style) {
      const node = document.createElement('button')
      if (typeof className === 'string') node.className = className
      const extra = 'position:fixed;left:-9999px;top:0;visibility:hidden'
      node.setAttribute('style', (style === undefined ? '' : toCssText(style) + ';') + extra)
      node.textContent = '探针'
      node.setAttribute('aria-hidden', 'true')
      document.body.appendChild(node)
      const result = measure(node)
      node.remove()
      return result
    }

    function coreClassOf(suffix) {
      const tag = document.querySelector('style[data-plugin^="@deepseek-ai/dsh-client-ui-model-selection"]')
      if (tag === null || typeof tag.textContent !== 'string') return null
      const match = tag.textContent.match(new RegExp('\\.([A-Za-z0-9_-]+)_' + suffix + '\\{'))
      return match === null ? null : match[1] + '_' + suffix
    }

    function cellProbe() {
      const cellClass = coreClassOf('cell')
      const optionClass = coreClassOf('option')
      return {
        cell: cellClass === null ? null : { core: probe(cellClass), mine: probe('dsc-cell', CELL_STYLE) },
        option: optionClass === null ? null : { core: probe(optionClass), mine: probe('dsc-option', OPTION_STYLE) },
      }
    }

    function reportDiagnostics(why, scope) {
      if (diagnosticsSent >= 12) return
      if (typeof document === 'undefined' || typeof fetch !== 'function') return
      if (typeof getComputedStyle !== 'function') return
      diagnosticsSent += 1
      const cell = document.querySelector('.dsc-cell')
      const menu = cell === null ? null : cell.closest('[role="menu"]')
      const coreCells = menu === null
        ? []
        : [...menu.querySelectorAll('button[role="menuitem"],button[role="menuitemradio"]')]
            .filter((el) => !el.classList.contains('dsc-cell') && !el.classList.contains('dsc-option'))
      const body = getComputedStyle(document.body)
      const root = document.documentElement
      const payload = {
        clientRev: CLIENT_REV,
        why,
        registered: registered.slice(),
        sessionId: scope !== undefined && scope.sessionId !== undefined ? scope.sessionId : null,
        route: scope !== undefined && scope.route !== undefined ? scope.route : null,
        overrideLabel: scope !== undefined && scope.override !== undefined && scope.override !== null ? scope.override.label : null,
        at: new Date().toISOString(),
        styleSheet: {
          injected: document.querySelector('style[data-plugin="dsh-session-context"]') !== null,
          rev: document.querySelector('style[data-plugin="dsh-session-context"]') === null
            ? null
            : document.querySelector('style[data-plugin="dsh-session-context"]').getAttribute('data-rev'),
        },
        env: {
          bodyFontSize: body.fontSize,
          bodyFontFamily: String(body.fontFamily || '').slice(0, 40),
          contentFontDelta: String(getComputedStyle(root).getPropertyValue('--dsh-content-font-delta') || '').trim(),
          devicePixelRatio: typeof window === 'undefined' ? 0 : window.devicePixelRatio,
          userAgent: String(navigator.userAgent || '').slice(0, 80),
          location: String((typeof location === 'undefined' ? '' : location.pathname) + (typeof location === 'undefined' ? '' : location.hash)).slice(0, 160),
        },
        modelTrigger: measure(document.querySelector('[data-slot="conversation.input.model"] button')),
        triggerSuffix: measure(document.querySelector('[data-dsc-context]')),
        triggerSuffixClass: (function () {
          const node = document.querySelector('[data-dsc-context]')
          const effort = document.querySelector('[data-slot="conversation.input.model"] button span')
          if (node === null) return null
          const kids = Array.prototype.slice.call(node.parentNode === null ? [] : node.parentNode.children)
          const effortNode = kids.filter((el) => String(el.className || '').indexOf('triggerEffort') >= 0)[0]
          return {
            node: String(node.className || ''),
            effort: effortNode === undefined ? null : String(effortNode.className || ''),
            sameClassAsEffort: effortNode !== undefined && String(effortNode.className || '') === String(node.className || ''),
            isInsideTrigger: node.parentNode !== null && node.parentNode === document.querySelector('[data-slot="conversation.input.model"] button'),
            index: kids.indexOf(node),
            parentCount: kids.length,
            suffixCount: document.querySelectorAll('[data-dsc-context]').length,
            children: kids.map((el) => String(el.tagName) + '.' + String(el.className || '')),
          }
        })(),
        rowPermission: measure(document.querySelector('[data-slot="conversation.input.permission"] button')),
        rowPlan: measure(document.querySelector('[data-slot="conversation.input.plan"] button')),
        coreCell: coreCells.length === 0 ? null : measure(coreCells[coreCells.length - 1]),
        coreCellFirst: coreCells.length === 0 ? null : measure(coreCells[0]),
        coreCellCount: coreCells.length,
        cell: measure(cell),
        option: measure(document.querySelector('.dsc-option')),
        cellProbe: cellProbe(),
        menuDump: (function () {
          const menu = document.querySelector('[role="menu"]')
          if (menu === null) return null
          const rect = menu.getBoundingClientRect()
          const style = getComputedStyle(menu)
          const kids = []
          const children = menu.children
          for (let index = 0; index < children.length && index < 12; index += 1) {
            const el = children[index]
            const r = el.getBoundingClientRect()
            const cs = getComputedStyle(el)
            kids.push({
              i: index,
              tag: el.tagName.toLowerCase(),
              cls: String(el.className || '').slice(0, 30),
              role: el.getAttribute('role'),
              text: String(el.textContent || '').trim().slice(0, 30),
              box: Math.round(r.width) + 'x' + Math.round(r.height),
              top: Math.round(r.top - rect.top),
              display: cs.display,
              fs: cs.fontSize,
            })
          }
          return { box: Math.round(rect.width) + 'x' + Math.round(rect.height), maxHeight: style.maxHeight, overflow: style.overflow, children: kids }
        })(),
      }
      void fetch(ROUTE + '/diagnostics', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify(payload),
      }).catch(() => undefined)
    }

    function apply(ctx) {
      try {
        ctx.effect(() => {
          const style = document.createElement('style')
          style.setAttribute('data-plugin', 'dsh-session-context')
          style.setAttribute('data-rev', String(CLIENT_REV))
          style.textContent = CSS_TEXT
          document.head.appendChild(style)
          return () => {
            style.remove()
          }
        }, 'dsh-session-context: styles')
      } catch (cause) {
        console.warn('[dsh-session-context] 样式注入失败（只影响焦点环）', cause)
      }

      try {
        ctx.effect(() => {
          triggerSuffix.install()
          return () => { triggerSuffix.dispose() }
        }, 'dsh-session-context: trigger suffix')
      } catch (cause) {
        console.warn('[dsh-session-context] 触发按钮后缀安装失败', cause)
      }

      const register = (name, options, component) => {
        ctx.slots.inject(name, () => {
          registered.push(name)
          return ctx.slots.register({ name, ...options }, (props) => h(component, { ...props, __ctx: ctx }))
        })
      }
      try {
        register('conversation.input.model.options', { id: 'session-context', order: 0 }, MenuCell)
      } catch (cause) {
        console.warn('[dsh-session-context] 模型菜单格注册失败', cause)
      }
      try {
        register('conversation.input.right', { id: 'session-context', order: 5 }, TriggerMirror)
      } catch (cause) {
        console.warn('[dsh-session-context] 触发按钮镜像注册失败', cause)
      }
      try {
        register('settings.section', { id: 'session-context', order: 49, label: () => pick(ctx).sectionLabel }, SettingsPage)
      } catch (cause) {
        console.warn('[dsh-session-context] 设置页注册失败', cause)
      }

      setTimeout(() => { reportDiagnostics('boot') }, 2500)
      setTimeout(() => { reportDiagnostics('boot-late') }, 9000)
    }

    return { inject: ['slots'], apply }
  },
})
