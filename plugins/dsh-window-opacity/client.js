window.__ModuleLoader__.load({
  id: '@local/dsh-window-opacity',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const slot = 'settings.general.item';
    const ns = 'local-dsh-window-opacity';
    const storageKey = 'dsh:local-dsh-window-opacity:v1';
    const endpoint = '/local-dsh-window-opacity';
    const dict = {
      en: {
        title: 'Window opacity', help: '55–100%. At 100% the window is fully opaque. Lower values also fade the text.',
        desktopOnly: 'Open DSH in the Windows desktop app to adjust window opacity.',
        bridgeMissing: 'The Windows desktop integration is unavailable in this version of DSH.',
        reset: 'Restore 100%', retry: 'Retry', applying: 'Applying…', error: 'Couldn’t confirm the selected opacity.',
        unavailable: 'The DSH window is unavailable. Bring it back from the tray and retry.',
        unsupported: 'The current window mode does not support opacity.',
        restart: 'The opacity helper stopped unexpectedly. Fully exit and reopen DSH to restore the window.',
        unsaved: 'Applied, but this preference could not be saved for next time.',
      },
      zh: {
        title: '窗口透明度', help: '不透明度 55–100%。100% 完全不透明；数值越低，背后的窗口越清楚，文字也会变淡。',
        desktopOnly: '请在 Windows 桌面版 DSH 中调节窗口透明度。',
        bridgeMissing: '当前版本的 DSH 无法连接 Windows 窗口调节功能。',
        reset: '恢复不透明', retry: '重试', applying: '正在应用…', error: '未能确认是否已应用所选透明度。',
        unavailable: '暂时找不到 DSH 主窗口。请从托盘打开窗口后重试。',
        unsupported: '当前窗口模式不支持调节透明度。',
        restart: '透明度助手意外退出。请完全退出并重新打开 DSH 以恢复窗口。',
        unsaved: '已应用，但无法保存到下次启动。',
      },
    };
    const muted = { color: 'var(--dsw-alias-label-secondary)', fontSize: 12, lineHeight: '18px' };
    const buttonStyle = {
      minHeight: 28, padding: '3px 9px', font: 'inherit', fontSize: 12,
      background: 'transparent', color: 'var(--dsw-alias-label-primary)',
      border: '1px solid var(--dsw-alias-border-l2)', borderRadius: 8,
    };

    function desktopState() {
      if (location.protocol !== 'dsh-app:' || location.hostname !== 'app'
        || document.documentElement.dataset.platform !== 'win32') return 'desktopOnly';
      return window.dshDesktop?.protocolVersion === 1 ? 'ready' : 'bridgeMissing';
    }

    function controller() {
      let saved = 100;
      try {
        const value = Number(localStorage.getItem(storageKey) ?? 100);
        if (Number.isInteger(value) && value >= 55 && value <= 100) saved = value;
      } catch { /* an optional browser preference */ }
      let snapshot = { value: saved, status: 'applying' };
      let timer;
      let request;
      let disposed = false;
      let version = 0;
      let busyRetries = 0;
      const listeners = new Set();
      const publish = (value, status) => {
        snapshot = { value, status };
        for (const listener of listeners) listener();
      };

      function queue(delay) {
        clearTimeout(timer);
        if (!request && !disposed) timer = setTimeout(() => void send(), delay);
      }

      async function send() {
        if (disposed || request) return;
        const value = snapshot.value;
        const revision = version;
        const abort = new AbortController();
        request = abort;
        const timeout = setTimeout(() => abort.abort(), 6500);
        let status = 'error';
        try {
          const response = await fetch(endpoint, {
            method: 'POST', credentials: 'same-origin', cache: 'no-store',
            headers: { 'Content-Type': 'application/json', 'X-DSH-Window-Opacity': '1' },
            body: JSON.stringify(value), signal: abort.signal,
          });
          const body = await response.json();
          if (response.ok && body.opacity === value) status = 'idle';
          else if (['unavailable', 'unsupported', 'restart', 'busy'].includes(body.code)) status = body.code;
        } catch { /* network or native failure: keep the previous saved value */ }
        finally { clearTimeout(timeout); request = undefined; }
        if (disposed) return;
        if (revision !== version) return queue(0);
        if (status === 'busy' && ++busyRetries <= 4) return queue(150 * busyRetries);
        if (status === 'idle') {
          try { localStorage.setItem(storageKey, String(value)); }
          catch { status = 'unsaved'; }
        }
        publish(value, status === 'busy' ? 'error' : status);
      }

      return {
        start() { queue(0); },
        set(value) {
          version++;
          busyRetries = 0;
          publish(value, 'applying');
          queue(value === 100 ? 0 : 90);
        },
        getSnapshot: () => snapshot,
        subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
        close() { disposed = true; clearTimeout(timer); request?.abort(); listeners.clear(); },
      };
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        const locale = ctx.locale;
        for (const lang of ['en', 'zh']) ctx.effect(() => locale.register(ns, lang, dict[lang]));
        const t = locale.bind(ns);
        const subscribeLocale = callback => locale.subscribe(callback);
        const getLocale = () => locale.getSnapshot();
        const desktop = desktopState();
        const state = desktop === 'ready' ? controller() : undefined;
        if (state) ctx.effect(() => { state.start(); return () => state.close(); });

        function Row() {
          React.useSyncExternalStore(subscribeLocale, getLocale);
          const base = { display: 'flex', flexDirection: 'column', gap: 8, padding: '16px 0', borderBottom: '0.5px solid var(--dsw-alias-border-l2)', fontSize: 14, lineHeight: '22px', color: 'var(--dsw-alias-label-primary)' };
          return h('div', { style: base }, state
            ? h(Control)
            : [h('div', { key: 'title' }, t('title')), h('div', { key: 'description', style: muted }, t(desktop))]);
        }

        function Control() {
          const { value, status } = React.useSyncExternalStore(state.subscribe, state.getSnapshot);
          const id = React.useId();
          const percentage = new Intl.NumberFormat(getLocale().active, { style: 'percent' }).format(value / 100);
          const input = React.useRef(null);
          const retryable = ['error', 'unavailable', 'unsupported'].includes(status);
          const failed = retryable || status === 'restart';
          return h(React.Fragment, null,
            h('div', { style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', columnGap: 24, rowGap: 5 } },
              h('label', { htmlFor: id }, t('title')),
              h('div', { style: { display: 'flex', alignItems: 'center', minWidth: 0, gap: 8, flexGrow: 1, maxWidth: 300 } },
                h('input', { id, ref: input, type: 'range', min: 55, max: 100, step: 1, value,
                  'aria-valuetext': percentage, 'aria-describedby': `${id}-help`,
                  onChange: event => state.set(event.currentTarget.valueAsNumber),
                  style: { minWidth: 60, flex: '1 1 110px', margin: 0, accentColor: 'var(--dsw-alias-business-primary)' } }),
                h('span', { 'aria-hidden': true, style: { ...muted, minWidth: '4ch', textAlign: 'end', fontVariantNumeric: 'tabular-nums' } }, percentage),
                h('button', { type: 'button', style: buttonStyle, onClick: () => state.set(100) }, t('reset')))),
            h('div', { id: `${id}-help`, style: muted }, t('help')),
            h('div', { role: 'status', style: failed ? { ...muted, color: 'var(--dsw-alias-state-error-primary)' } : muted }, status === 'idle' ? '' : t(status)),
            retryable ? h('div', null, h('button', { type: 'button', style: buttonStyle, onClick: () => { input.current?.focus(); state.set(value); } }, t('retry'))) : null,
          );
        }

        ctx.slots.inject(slot, () => ctx.slots.register({ name: slot, id: ns, order: 10.5 }, Row));
      },
    };
  },
});
