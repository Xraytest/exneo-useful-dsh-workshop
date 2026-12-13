/**
 * dsh-session-restart — 浏览器半边：侧边栏底部「全屏」按钮右边加一颗重启按钮，
 * 点开是一个可多选的面板，列出被上次关闭打断、至今没人接手的会话。
 *
 * 约定（与 dsh-mobile-fullscreen 同一套）：
 *   · 槽位独占：sidebar.footer.action，order 97 —— 全屏按钮是 96（lanmode 的二维码
 *     是 95），slot 的 list 按 order 升序排（renderer/lib/client.js:1218），所以 97
 *     正好落在全屏右边。
 *   · 只有图标，悬停提示由 title / aria-label 承担；尺寸 32px、透明底、悬浮浮起，
 *     与侧边栏其它按钮同规格；触控设备放大到 44px。
 *   · 文案走 Client locale 服务（register + bind），locale 服务缺席时按浏览器语言
 *     回退到内置词典，不因为一个服务没装上就整块 UI 消失。
 *   · 网络：同源相对路径 fetch（cookie 随请求走），host 半边是
 *     GET /dsh-session-restart/list、POST /dsh-session-restart/restart；
 *     host 行没生效时是 404，这里给一句人话而不是把 404 糊在面板上。
 *   · 不自动重启任何东西：按钮只负责列出与提交，点「重启所选」才真的发消息。
 *   · 不轮询：挂载后空闲时扫一次（拿角标），之后只在面板打开 / 页面重新可见时刷新。
 */

window.__ModuleLoader__.load({
  id: 'dsh-session-restart',
  factory: function (require) {
    var NS = 'dsh-session-restart';
    var LIST_PATH = '/dsh-session-restart/list';
    var RESTART_PATH = '/dsh-session-restart/restart';

    // ── 词典（zh 为键集来源；en 覆盖同一批键）──────────────────────────────
    var ZH = {
      'title': '会话重启',
      'tooltip': '会话重启：上次关闭打断的会话',
      'refresh': '刷新',
      'close': '关闭',
      'loading': '正在读会话日志…',
      'empty': '没有被打断的会话。',
      'emptyHint': '上次关闭时所有会话都正常收尾，或者被打断的会话已经有人接过了。',
      'summary': '上次关闭时有 {n} 个会话被打断，还没人接手。',
      'summaryIndex': '一共 {n} 个会话，都在正常收尾状态。',
      'truncated': '会话太多：{total} 个候选里只看了最近的 {n} 个（可在插件配置里调 maxSessions / windowHours）。',
    'archivedSkipped': '已跳过 {n} 个已归档会话（归档的会话不会被重启，重启也会被归档门禁拒绝）。',
    'archivedFilterOff': '归档过滤不可用：读不到 workspaceRegistry 的归档集，列表里可能包含已归档会话。',
      'hostMissing': '宿主侧没加载：{path} 返回 404。插件行可能没生效，或需要重启 DSH。',
      'failed': '读取失败：{error}',
      'considered': '扫了 {n} 个会话 · {ms} ms',
      'selectAll': '全选',
      'clearAll': '全不选',
      'selected': '已选 {n} 个',
      'turn': '第 {n} 轮',
      'unknownTools': '{n} 个工具调用结果未知（可能已执行）',
      'notStartedTools': '{n} 个工具调用没开始执行',
      'preview': '上一条回复：{text}',
      'continueSelected': '重启所选（继续）',
      'resumeSelected': '只恢复',
      'busyContinue': '正在恢复并继续…',
      'busyResume': '正在恢复…',
      'hint': '继续＝恢复会话并投一条「{text}」消息；只恢复＝打开会话但不发消息。',
      'resultOkContinue': '已继续',
      'resultOkResume': '已恢复',
      'resultFailed': '没成功：{error}',
      'unnamed': '未命名会话',
      'noSelection': '先勾选要重启的会话。',
      'unknownError': '未知错误',
      'justNow': '刚刚',
      'minutesAgo': '{n} 分钟前',
      'hoursAgo': '{n} 小时前',
      'daysAgo': '{n} 天前',
      'sessions': '{n} 个待重启',
      'badgeNone': '没有待重启的会话',
    };
    var EN = {
      'title': 'Session restart',
      'tooltip': 'Session restart: sessions cut off by the last shutdown',
      'refresh': 'Refresh',
      'close': 'Close',
      'loading': 'Reading session logs…',
      'empty': 'No interrupted sessions.',
      'emptyHint': 'Every session ended cleanly, or the interrupted ones were already picked up.',
      'summary': 'The last shutdown interrupted {n} session(s) that nobody has resumed yet.',
      'summaryIndex': '{n} session(s) all ended cleanly.',
      'truncated': 'Too many sessions: scanned only the {n} most recent of {total} candidates (tune maxSessions / windowHours in the plugin config).',
    'archivedSkipped': 'Skipped {n} archived session(s) (archived sessions are not restarted; the archive gate would reject them anyway).',
    'archivedFilterOff': 'Archive filter unavailable: the workspaceRegistry archive set could not be read, so this list may include archived sessions.',
      'hostMissing': 'Host half not loaded: {path} returned 404. The plugin row may be inactive, or DSH needs a restart.',
      'failed': 'Read failed: {error}',
      'considered': 'scanned {n} sessions · {ms} ms',
      'selectAll': 'Select all',
      'clearAll': 'Clear',
      'selected': '{n} selected',
      'turn': 'turn {n}',
      'unknownTools': '{n} tool call(s) with unknown outcome (may have run)',
      'notStartedTools': '{n} tool call(s) never started',
      'preview': 'Last reply: {text}',
      'continueSelected': 'Restart selected (continue)',
      'resumeSelected': 'Resume only',
      'busyContinue': 'Resuming and continuing…',
      'busyResume': 'Resuming…',
      'hint': 'Continue = resume and send a “{text}” message; Resume only = open it without sending anything.',
      'resultOkContinue': 'Continued',
      'resultOkResume': 'Resumed',
      'resultFailed': 'failed: {error}',
      'unnamed': 'Untitled session',
      'noSelection': 'Select a session first.',
      'unknownError': 'unknown error',
      'justNow': 'just now',
      'minutesAgo': '{n} min ago',
      'hoursAgo': '{n} h ago',
      'daysAgo': '{n} d ago',
      'sessions': '{n} to restart',
      'badgeNone': 'Nothing to restart',
    };

    function isChinese() {
      try {
        var langs = (navigator.languages && navigator.languages.length) ? navigator.languages : [navigator.language || ''];
        return langs.some(function (lang) { return String(lang).toLowerCase().indexOf('zh') === 0; });
      } catch (err) {
        return false;
      }
    }

    function format(template, vars) {
      var text = String(template === null || template === undefined ? '' : template);
      if (!vars) return text;
      return text.replace(/\{(\w+)\}/g, function (whole, key) {
        return vars[key] === undefined ? whole : String(vars[key]);
      });
    }

    /** 优先用 Client locale 服务（register + bind），缺席时按浏览器语言回退。 */
    function bindLocale(ctx) {
      var locale = typeof ctx.get === 'function' ? ctx.get('locale') : ctx.locale;
      if (locale && typeof locale.register === 'function' && typeof locale.bind === 'function') {
        try {
          locale.register(NS, 'zh', ZH);
          locale.register(NS, 'en', EN);
          var bound = locale.bind(NS);
          if (typeof bound === 'function') {
            return function (key, vars) { return format(bound(key) === key ? (isChinese() ? ZH[key] : EN[key]) || key : bound(key), vars); };
          }
        } catch (err) {
          /* 词典注册失败（重挂重复 / 语言未注册）：落到下面的内置回退 */
        }
      }
      var zh = isChinese();
      return function (key, vars) { return format((zh ? ZH : EN)[key] || key, vars); };
    }

    // ── 图标（stroke 风格，与 lanmode / 全屏按钮同规格）────────────────────
    var ICON_RESTART = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12a9 9 0 1 0 3-6.7"/><path d="M3 4v5h5"/></svg>';

    var CSS = [
      '.dsr-btn { position: relative; appearance: none; display: inline-flex; align-items: center; justify-content: center;',
      '  width: 32px; height: 32px; border-radius: 8px; border: none; background: transparent;',
      '  color: var(--dsw-alias-label-secondary); cursor: pointer; padding: 0;',
      '  transition: background-color .12s, color .12s; }',
      '.dsr-btn:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }',
      '.dsr-btn:focus-visible { outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: -2px; }',
      '.dsr-btn:active { transform: scale(0.95); }',
      '.dsr-btn[aria-expanded="true"] { background: var(--dsw-alias-interactive-bg-active, var(--dsw-alias-interactive-bg-hover)); color: var(--dsw-alias-label-primary); }',
      '@media (pointer: coarse) { .dsr-btn { width: 44px; height: 44px; } }',
      '.dsr-dot { position: absolute; top: 2px; right: 2px; min-width: 14px; height: 14px; padding: 0 3px;',
      '  border-radius: 7px; font-size: 9px; line-height: 14px; font-weight: 600; text-align: center;',
      '  background: var(--dsw-alias-state-business-primary); color: var(--dsw-alias-label-primary-inverted, #fff); }',

      '.dsr-layer { position: fixed; inset: 0; z-index: 1200; }',
      '.dsr-card { position: absolute; left: 12px; bottom: 64px; width: 420px; max-width: calc(100vw - 24px);',
      '  max-height: min(70vh, 660px); display: flex; flex-direction: column; overflow: hidden;',
      '  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-base, #fff));',
      '  border: 1px solid var(--dsw-alias-border-l1, rgba(0,0,0,.1)); border-radius: 12px;',
      '  box-shadow: 0 16px 40px rgba(0,0,0,.22), 0 2px 8px rgba(0,0,0,.10);',
      '  color: var(--dsw-alias-label-primary); font-size: 13px; }',
      '.dsr-head { display: flex; align-items: center; gap: 8px; padding: 10px 12px 8px; flex: none; }',
      '.dsr-head-title { font-weight: 600; font-size: 13px; flex: 1 1 auto; min-width: 0; }',
      '.dsr-icon-btn { appearance: none; border: none; background: transparent; color: var(--dsw-alias-label-tertiary);',
      '  width: 24px; height: 24px; border-radius: 6px; cursor: pointer; display: inline-flex; align-items: center;',
      '  justify-content: center; padding: 0; font-size: 14px; line-height: 1; }',
      '.dsr-icon-btn:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }',
      '.dsr-summary { padding: 0 12px 8px; color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 1.5; flex: none; }',
      '.dsr-summary b { color: var(--dsw-alias-label-primary); }',
      '.dsr-meta { color: var(--dsw-alias-label-tertiary); font-size: 11px; }',
      '.dsr-list { overflow-y: auto; padding: 0 8px 8px; flex: 1 1 auto; min-height: 60px; }',
      '.dsr-row { display: flex; gap: 8px; align-items: flex-start; padding: 8px; border-radius: 8px; cursor: pointer; }',
      '.dsr-row:hover { background: var(--dsw-alias-interactive-bg-hover); }',
      '.dsr-row + .dsr-row { margin-top: 2px; }',
      '.dsr-check { margin-top: 2px; flex: none; }',
      '.dsr-body { min-width: 0; flex: 1 1 auto; display: flex; flex-direction: column; }',
      '.dsr-row-title { font-weight: 500; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }',
      '.dsr-row-sub { color: var(--dsw-alias-label-tertiary); font-size: 11px; margin-top: 2px;',
      '  white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }',
      '.dsr-row-warn { color: var(--dsw-alias-state-warn-primary); font-size: 11px; margin-top: 3px; line-height: 1.45; }',
      '.dsr-row-preview { color: var(--dsw-alias-label-quaternary, var(--dsw-alias-label-tertiary)); font-size: 11px; margin-top: 3px;',
      '  line-height: 1.45; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }',
      '.dsr-row-state { flex: none; font-size: 11px; margin-left: 4px; }',
      '.dsr-ok { color: var(--dsw-alias-state-success-primary); }',
      '.dsr-bad { color: var(--dsw-alias-state-error-primary); }',
      '.dsr-empty { padding: 14px 12px 18px; color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 1.6; }',
      '.dsr-error { padding: 10px 12px; color: var(--dsw-alias-state-error-primary); font-size: 12px; line-height: 1.55; word-break: break-word; }',
      '.dsr-foot { flex: none; border-top: 1px solid var(--dsw-alias-separator-primary, var(--dsw-alias-border-l1));',
      '  padding: 8px 12px 10px; display: flex; flex-direction: column; gap: 8px; }',
      '.dsr-foot-row { display: flex; align-items: center; gap: 8px; }',
      '.dsr-link { appearance: none; border: none; background: transparent; color: var(--dsw-alias-link, var(--dsw-alias-brand-primary));',
      '  font-size: 12px; cursor: pointer; padding: 2px 0; }',
      '.dsr-link:disabled { color: var(--dsw-alias-label-quaternary, var(--dsw-alias-label-tertiary)); cursor: default; }',
      '.dsr-spacer { flex: 1 1 auto; }',
      '.dsr-primary { appearance: none; border: none; border-radius: 8px; height: 30px; padding: 0 14px;',
      '  font-size: 12px; font-weight: 600; cursor: pointer;',
      '  background: var(--dsw-alias-button-primary-fill, var(--dsw-alias-brand-primary));',
      '  color: var(--dsw-alias-label-primary-inverted, #fff); }',
      '.dsr-primary:hover:not(:disabled) { background: var(--dsw-alias-button-primary-hover, var(--dsw-alias-brand-primary)); }',
      '.dsr-secondary { appearance: none; border-radius: 8px; height: 30px; padding: 0 12px; font-size: 12px; cursor: pointer;',
      '  background: transparent; color: var(--dsw-alias-label-primary);',
      '  border: 1px solid var(--dsw-alias-border-l2, var(--dsw-alias-border-l1)); }',
      '.dsr-secondary:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }',
      '.dsr-primary:disabled, .dsr-secondary:disabled { opacity: .55; cursor: default; }',
      '.dsr-hint { color: var(--dsw-alias-label-tertiary); font-size: 11px; line-height: 1.5; }',
      '@media (max-width: 640px) {',
      '  .dsr-card { left: 8px; right: 8px; width: auto; bottom: 8px; max-height: 72vh; }',
      '}',
    ].join('\n');

    function injectStyles() {
      if (typeof document === 'undefined') return;
      if (document.getElementById('dsh-session-restart-styles')) return;
      var tag = document.createElement('style');
      tag.id = 'dsh-session-restart-styles';
      tag.setAttribute('data-plugin', 'dsh-session-restart');
      tag.textContent = CSS;
      (document.head || document.documentElement).appendChild(tag);
    }

    // ── 网络 ───────────────────────────────────────────────────────────────
    function fetchJson(url, options) {
      return fetch(url, options).then(function (response) {
        return response.text().then(function (text) {
          var body = null;
          if (text !== '') {
            try { body = JSON.parse(text); } catch (err) { body = null; }
          }
          return { status: response.status, ok: response.ok, body: body };
        });
      });
    }

    function baseName(path) {
      var text = String(path === null || path === undefined ? '' : path).replace(/[\\/]+$/, '');
      var parts = text.split(/[\\/]/);
      return parts.length === 0 ? text : parts[parts.length - 1];
    }

    /** 勾选表的新副本：点一下就取反（不改原对象，React 才能看到变化）。 */
    function nextSelection(previous, sessionId) {
      var next = {};
      var source = previous && typeof previous === 'object' ? previous : {};
      for (var key in source) {
        if (Object.prototype.hasOwnProperty.call(source, key)) next[key] = source[key];
      }
      next[sessionId] = source[sessionId] !== true;
      return next;
    }

    /** 按 items 顺序取出被勾选的 sessionId（顺序稳定，便于断言与去重）。 */
    function selectionOf(items, picked) {
      var ids = [];
      if (!Array.isArray(items)) return ids;
      var marks = picked && typeof picked === 'object' ? picked : {};
      for (var index = 0; index < items.length; index += 1) {
        var item = items[index];
        if (item && marks[item.sessionId] === true) ids.push(item.sessionId);
      }
      return ids;
    }

    /** POST /restart 的请求体；timeZone 取不到时整键丢弃（host 那边有默认）。 */
    function buildRestartBody(sessionIds, mode, promptText, timeZone) {
      var body = {
        sessionIds: Array.isArray(sessionIds) ? sessionIds : [],
        mode: mode === 'resume' ? 'resume' : 'continue',
        promptText: typeof promptText === 'string' ? promptText : '',
      };
      if (typeof timeZone === 'string' && timeZone !== '') body.clientTimeZone = timeZone;
      return body;
    }

    function browserTimeZone() {
      try { return Intl.DateTimeFormat().resolvedOptions().timeZone; } catch (err) { return undefined; }
    }

    function formatMoment(t, timestamp) {
      var value = Number(timestamp);
      if (!Number.isFinite(value) || value <= 0) return '';
      var delta = Date.now() - value;
      if (delta < 60 * 1000) return t('justNow');
      if (delta < 60 * 60 * 1000) return t('minutesAgo', { n: Math.max(1, Math.round(delta / 60000)) });
      if (delta < 24 * 60 * 60 * 1000) return t('hoursAgo', { n: Math.max(1, Math.round(delta / 3600000)) });
      if (delta < 30 * 24 * 60 * 60 * 1000) return t('daysAgo', { n: Math.max(1, Math.round(delta / 86400000)) });
      try {
        return new Date(value).toLocaleDateString();
      } catch (err) {
        return '';
      }
    }

    var module = { exports: {} };
    module.exports.inject = ['slots'];
    /** 纯函数供 selftest 直接调用（浏览器侧不读这个字段，留着不影响装载）。 */
    module.exports.__test = {
      format: format,
      formatMoment: formatMoment,
      baseName: baseName,
      nextSelection: nextSelection,
      selectionOf: selectionOf,
      buildRestartBody: buildRestartBody,
      dictionaries: { zh: ZH, en: EN },
      NS: NS,
    };
    module.exports.apply = function apply(ctx) {
      injectStyles();
      if (typeof window === 'undefined') return undefined;
      var React = require('react');
      var h = React.createElement;
      var t = bindLocale(ctx);

      /** 侧边栏底部：重启按钮 + 面板。 */
      function SessionRestartControl() {
        var openState = React.useState(false);
        var open = openState[0];
        var setOpen = openState[1];
        var dataState = React.useState(null);
        var data = dataState[0];
        var setData = dataState[1];
        var loadState = React.useState({ status: 'idle', error: null });
        var load = loadState[0];
        var setLoad = loadState[1];
        var pickedState = React.useState({});
        var picked = pickedState[0];
        var setPicked = pickedState[1];
        var busyState = React.useState(null);
        var busy = busyState[0];
        var setBusy = busyState[1];
        var resultState = React.useState({});
        var resultById = resultState[0];
        var setResultById = resultState[1];
        var buttonRef = React.useRef(null);
        var cardRef = React.useRef(null);
        var lastLoadAt = React.useRef(0);
        var alive = React.useRef(true);

        React.useEffect(function () {
          alive.current = true;
          return function () { alive.current = false; };
        }, []);

        var refresh = React.useCallback(function () {
          setLoad({ status: 'loading', error: null });
          return fetchJson(LIST_PATH, { credentials: 'same-origin', headers: { accept: 'application/json' } })
            .then(function (response) {
              if (!alive.current) return;
              if (response.status === 404) {
                setLoad({ status: 'error', error: t('hostMissing', { path: LIST_PATH }), hostMissing: true });
                return;
              }
              if (!response.ok) {
                var message = (response.body && response.body.error) || (response.status + ' ' + (response.statusText || ''));
                setLoad({ status: 'error', error: t('failed', { error: message }) });
                return;
              }
              var body = response.body || {};
              var items = Array.isArray(body.items) ? body.items : [];
              var next = {};
              for (var index = 0; index < items.length; index += 1) next[items[index].sessionId] = true;
              if (!alive.current) return;
              setData(body);
              setPicked(next);
              setLoad({ status: 'ready', error: null });
              lastLoadAt.current = Date.now();
            })
            .catch(function (error) {
              if (!alive.current) return;
              setLoad({ status: 'error', error: t('failed', { error: String(error && error.message ? error.message : error) }) });
            });
        }, []);

        // 挂载后空闲时扫一次（只为角标）；之后不轮询，只在面板打开 / 页面重新可见时刷新。
        React.useEffect(function () {
          var timer = null;
          var run = function () {
            timer = setTimeout(function () { refresh(); }, 4000);
          };
          if (typeof window.requestIdleCallback === 'function') {
            var handle = window.requestIdleCallback(run, { timeout: 8000 });
            return function () {
              if (typeof window.cancelIdleCallback === 'function') window.cancelIdleCallback(handle);
              if (timer !== null) clearTimeout(timer);
            };
          }
          run();
          return function () { if (timer !== null) clearTimeout(timer); };
        }, [refresh]);

        React.useEffect(function () {
          if (typeof document === 'undefined') return undefined;
          var onVisible = function () {
            if (document.visibilityState !== 'visible') return;
            if (Date.now() - lastLoadAt.current < 60000) return;
            refresh();
          };
          document.addEventListener('visibilitychange', onVisible);
          return function () { document.removeEventListener('visibilitychange', onVisible); };
        }, [refresh]);

        // 打开时刷新 + 把焦点放进面板；关闭时把焦点还给按钮。
        React.useEffect(function () {
          if (!open) return undefined;
          refresh();
          var focusTimer = setTimeout(function () {
            if (cardRef.current && typeof cardRef.current.focus === 'function') cardRef.current.focus();
          }, 0);
          var onKeyDown = function (event) {
            if (event.key !== 'Escape') return;
            setOpen(false);
          };
          document.addEventListener('keydown', onKeyDown);
          return function () {
            clearTimeout(focusTimer);
            document.removeEventListener('keydown', onKeyDown);
          };
        }, [open, refresh]);

        var items = (data && Array.isArray(data.items)) ? data.items : [];
        var selectedIds = selectionOf(items, picked);
        var allChecked = items.length > 0 && selectedIds.length === items.length;
        var promptText = (data && data.config && data.config.promptText) || '继续';

        var toggle = function (sessionId) {
          setPicked(function (previous) { return nextSelection(previous, sessionId); });
        };

        var submit = function (mode) {
          if (busy !== null || selectedIds.length === 0) return;
          setBusy(mode);
          setResultById({});
          fetchJson(RESTART_PATH, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify(buildRestartBody(selectedIds, mode, promptText, browserTimeZone())),
          })
            .then(function (response) {
              if (!alive.current) return;
              var results = (response.body && Array.isArray(response.body.results)) ? response.body.results : [];
              var next = {};
              for (var i = 0; i < results.length; i += 1) next[results[i].sessionId] = results[i];
              setResultById(next);
              if (!response.ok) {
                setLoad({ status: 'error', error: (response.body && response.body.error) || (response.status + '') });
              }
              setTimeout(function () { if (alive.current) refresh(); }, 2200);
            })
            .catch(function (error) {
              if (!alive.current) return;
              setLoad({ status: 'error', error: String(error && error.message ? error.message : error) });
            })
            .then(function () { if (alive.current) setBusy(null); });
        };

        var count = items.length;
        var badge = count > 0 ? (count > 99 ? '99+' : String(count)) : null;

        var button = h('button', {
          type: 'button',
          ref: buttonRef,
          className: 'dsr-btn',
          title: count > 0 ? t('sessions', { n: count }) + ' · ' + t('title') : t('tooltip'),
          'aria-label': t('title'),
          'aria-haspopup': 'dialog',
          'aria-expanded': open ? 'true' : 'false',
          onClick: function () { setOpen(function (previous) { return !previous; }); },
        },
          h('span', { style: { display: 'inline-flex' }, dangerouslySetInnerHTML: { __html: ICON_RESTART } }),
          badge === null ? null : h('span', { className: 'dsr-dot', 'aria-hidden': 'true' }, badge),
        );

        if (!open) return button;

        var rows = items.map(function (item) {
          var checked = picked[item.sessionId] === true;
          var result = resultById[item.sessionId];
          var metaParts = [];
          if (Number.isFinite(item.turn)) metaParts.push(t('turn', { n: item.turn }));
          var moment = formatMoment(t, item.interruptedAt || item.updatedAt);
          if (moment !== '') metaParts.push(moment);
          var folder = baseName(item.cwd);
          if (folder !== '') metaParts.push(folder);
          var title = item.title || t('unnamed');
          var warnings = [];
          if (item.unknownToolResults > 0) warnings.push(t('unknownTools', { n: item.unknownToolResults }));
          if (item.notStartedToolResults > 0) warnings.push(t('notStartedTools', { n: item.notStartedToolResults }));
          if (warnings.length === 0 && item.pendingToolCalls > 0) warnings.push(t('unknownTools', { n: item.pendingToolCalls }));
          return h('label', { className: 'dsr-row', key: item.sessionId },
            h('input', {
              type: 'checkbox',
              className: 'dsr-check',
              checked: checked,
              onChange: function () { toggle(item.sessionId); },
            }),
            h('span', { className: 'dsr-body' },
              h('span', { className: 'dsr-row-title' }, title),
              metaParts.length === 0 ? null : h('span', { className: 'dsr-row-sub' }, metaParts.join(' · ')),
              warnings.length === 0 ? null : h('span', { className: 'dsr-row-warn' }, '⚠ ' + warnings.join('；')),
              item.preview ? h('span', { className: 'dsr-row-preview' }, t('preview', { text: item.preview })) : null,
              result === undefined ? null : h('span', {
                className: 'dsr-row-sub ' + (result.ok === true ? 'dsr-ok' : 'dsr-bad'),
                style: { display: 'block' },
              }, result.ok === true
                ? '✓ ' + (result.action === 'resume' ? t('resultOkResume') : t('resultOkContinue'))
                : '✗ ' + t('resultFailed', { error: String(result.error || t('unknownError')) })),
            ),
          );
        });

        var headSummary = count > 0
          ? h('span', null, t('summary', { n: count }))
          : h('span', null, t('summaryIndex', { n: (data && data.listed) || 0 }));

        var footer = count === 0 ? null : h('div', { className: 'dsr-foot' },
          h('div', { className: 'dsr-foot-row' },
            h('button', {
              type: 'button',
              className: 'dsr-link',
              disabled: busy !== null,
              onClick: function () {
                var next = {};
                if (!allChecked) {
                  for (var i = 0; i < items.length; i += 1) next[items[i].sessionId] = true;
                }
                setPicked(next);
              },
            }, allChecked ? t('clearAll') : t('selectAll')),
            h('span', { className: 'dsr-meta' }, t('selected', { n: selectedIds.length })),
            h('span', { className: 'dsr-spacer' }),
            h('button', {
              type: 'button',
              className: 'dsr-secondary',
              disabled: busy !== null || selectedIds.length === 0,
              onClick: function () { submit('resume'); },
            }, busy === 'resume' ? t('busyResume') : t('resumeSelected')),
            h('button', {
              type: 'button',
              className: 'dsr-primary',
              disabled: busy !== null || selectedIds.length === 0,
              onClick: function () { submit('continue'); },
            }, busy === 'continue' ? t('busyContinue') : t('continueSelected')),
          ),
          h('span', { className: 'dsr-hint' }, t('hint', { text: promptText })),
        );

        var body = null;
        if (load.status === 'loading' && data === null) {
          body = h('div', { className: 'dsr-empty' }, t('loading'));
        } else if (load.status === 'error') {
          body = h('div', { className: 'dsr-error' }, load.error);
        } else if (count === 0) {
          body = h('div', { className: 'dsr-empty' },
            h('div', null, t('empty')),
            h('div', { className: 'dsr-meta', style: { marginTop: '6px' } }, t('emptyHint')),
          );
        } else {
          body = h('div', { className: 'dsr-list' }, rows);
        }

        var card = h('div', {
          className: 'dsr-card',
          role: 'dialog',
          'aria-label': t('title'),
          tabIndex: -1,
          ref: cardRef,
        },
          h('div', { className: 'dsr-head' },
            h('span', { className: 'dsr-head-title' }, t('title')),
            h('button', {
              type: 'button',
              className: 'dsr-icon-btn',
              title: t('refresh'),
              'aria-label': t('refresh'),
              disabled: load.status === 'loading',
              onClick: function () { refresh(); },
            }, '↻'),
            h('button', {
              type: 'button',
              className: 'dsr-icon-btn',
              title: t('close'),
              'aria-label': t('close'),
              onClick: function () { setOpen(false); },
            }, '✕'),
          ),
          h('div', { className: 'dsr-summary' },
            h('div', null, headSummary),
            h('div', { className: 'dsr-meta' },
              data === null ? '' : t('considered', { n: (data.considered === undefined ? count : data.considered), ms: (data.elapsedMs === undefined ? 0 : data.elapsedMs) }),
            ),
            data !== null && data.archived > 0
              // 归档过滤真的生效过、并且确实剔掉了东西，才提这一句；读不到归档集时
              // archived 恒为 0，走下面那个"过滤不可用"的分支。
              ? h('div', { className: 'dsr-meta' }, t('archivedSkipped', { n: data.archived }))
              : null,
            data !== null && data.archivedFilterAvailable === false
              // 宿主读不到归档集（没有 workspaceRegistry / getter 抛错）：必须如实说，
              // 否则用户会以为列表已经排除归档，而实际上没有。
              ? h('div', { className: 'dsr-row-warn' }, t('archivedFilterOff'))
              : null,
            data !== null && data.truncated === true
              ? h('div', { className: 'dsr-row-warn' }, t('truncated', {
                n: data.considered || count,
                total: data.candidates === undefined ? (data.considered || count) : data.candidates,
              }))
              : null,
          ),
          body,
          footer,
        );

        return h(React.Fragment, null,
          button,
          h('div', {
            className: 'dsr-layer',
            onClick: function (event) {
              if (event.target === event.currentTarget) setOpen(false);
            },
          }, card),
        );
      }

      return ctx.slots.inject('sidebar.footer.action', function () {
        return ctx.slots.register(
          {
            name: 'sidebar.footer.action',
            id: 'dsh-session-restart',
            // 全屏按钮是 order 96（lanmode 二维码是 95）；97 落在全屏右边。
            locale: NS,
            order: 97,
          },
          SessionRestartControl,
        );
      });
    };
    return module.exports;
  },
});
