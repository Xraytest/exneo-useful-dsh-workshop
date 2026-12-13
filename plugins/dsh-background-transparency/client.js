window.__ModuleLoader__.load({
  id: '@local/dsh-background-transparency',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const slot = 'settings.general.item';
    const namespace = 'local-dsh-background-transparency';
    const storageKey = 'dsh:local-dsh-background-transparency:v1';
    const minOpacity = 55;
    const maxOpacity = 100;
    const dictionaries = {
      en: {
        title: 'Workspace background opacity',
        help: '55–100%. Lower values let more of what is behind this window show through the workspace background. Text and controls keep their full opacity.',
        unavailable: 'Only the custom Windows desktop shell with workspace transparency enabled can change this. The standard shell keeps the workspace opaque.',
        unsupported: 'The desktop shell exposes this setting, but the workspace paint did not switch to translucent. Apply the renderer patch to this build.',
        reset: 'Restore 100%',
        rejected: 'Could not apply the background opacity. Try again.',
        unsaved: 'Opacity applied, but this preference could not be saved.',
      },
      zh: {
        title: '工作区背景不透明度',
        help: '55%–100%。数值越低，越能透出窗口后方的画面；文字和控件保持原有不透明度。',
        unavailable: '仅已启用工作区透明度的自定义 Windows 桌面版支持此项。官方桌面版的工作区保持不透明。',
        unsupported: '桌面壳已暴露此项设置，但工作区绘制没有切换为半透明。请为此构建应用渲染补丁。',
        reset: '恢复 100%',
        rejected: '未能应用背景不透明度，请重试。',
        unsaved: '已应用不透明度，但无法保存此偏好。',
      },
      ja: {
        title: 'ワークスペース背景の不透明度',
        help: '55%–100%。値を下げるほど背後の画面が透けます。テキストと操作部品の不透明度は変わりません。',
        unavailable: 'ワークスペースの透過が有効なカスタム Windows デスクトップ版でのみ変更できます。標準版は不透明のままです。',
        unsupported: 'デスクトップシェルはこの設定を公開していますが、ワークスペースの描画が半透明になっていません。このビルドに描画パッチを適用してください。',
        reset: '100% に戻す',
        rejected: '背景の不透明度を適用できませんでした。もう一度お試しください。',
        unsaved: '不透明度は適用されましたが、この設定を保存できませんでした。',
      },
      es: {
        title: 'Opacidad del fondo del espacio de trabajo',
        help: '55–100 %. Cuanto menor sea el valor, más se verá lo que hay detrás de la ventana. El texto y los controles mantienen su opacidad.',
        unavailable: 'Solo la shell de escritorio personalizada de Windows con transparencia activada puede cambiarlo. La shell estándar mantiene el fondo opaco.',
        unsupported: 'La shell expone este ajuste, pero el fondo del espacio de trabajo no pasó a ser translúcido. Aplica el parche de pintado a esta compilación.',
        reset: 'Restaurar 100 %',
        rejected: 'No se pudo aplicar la opacidad del fondo. Inténtalo de nuevo.',
        unsaved: 'Se aplicó la opacidad, pero no se pudo guardar esta preferencia.',
      },
      fr: {
        title: "Opacité de l'arrière-plan de l'espace de travail",
        help: "55–100 %. Plus la valeur est basse, plus ce qui se trouve derrière la fenêtre transparaît. Le texte et les contrôles gardent leur opacité.",
        unavailable: "Seul le shell de bureau Windows personnalisé avec la transparence activée permet ce réglage. Le shell standard reste opaque.",
        unsupported: "Le shell expose ce réglage, mais l'arrière-plan de l'espace de travail n'est pas devenu translucide. Appliquez le correctif de rendu à cette compilation.",
        reset: 'Rétablir 100 %',
        rejected: "Impossible d'appliquer l'opacité de l'arrière-plan. Réessayez.",
        unsaved: "Opacité appliquée, mais cette préférence n'a pas pu être enregistrée.",
      },
      de: {
        title: 'Deckkraft des Arbeitsbereichshintergrunds',
        help: '55–100 %. Je niedriger der Wert, desto mehr scheint durch den Hintergrund. Text und Bedienelemente behalten ihre Deckkraft.',
        unavailable: 'Nur die angepasste Windows-Desktop-Shell mit aktivierter Transparenz kann das ändern. Die Standard-Shell bleibt undurchsichtig.',
        unsupported: 'Die Shell bietet diese Einstellung an, aber der Arbeitsbereich wurde nicht durchscheinend gezeichnet. Wende den Darstellungs-Patch auf diesen Build an.',
        reset: 'Auf 100 % zurücksetzen',
        rejected: 'Die Hintergrunddeckkraft konnte nicht angewendet werden. Versuche es erneut.',
        unsaved: 'Deckkraft angewendet, aber die Einstellung konnte nicht gespeichert werden.',
      },
      ru: {
        title: 'Непрозрачность фона рабочей области',
        help: '55–100 %. Чем меньше значение, тем сильнее видно то, что находится за окном. Текст и элементы управления сохраняют непрозрачность.',
        unavailable: 'Изменить это можно только в настроенной оболочке рабочего стола Windows с включённой прозрачностью. Стандартная оболочка остаётся непрозрачной.',
        unsupported: 'Оболочка предоставляет эту настройку, но фон рабочей области не стал полупрозрачным. Примените патч отрисовки к этой сборке.',
        reset: 'Вернуть 100 %',
        rejected: 'Не удалось применить непрозрачность фона. Повторите попытку.',
        unsaved: 'Непрозрачность применена, но настройку не удалось сохранить.',
      },
      pt: {
        title: 'Opacidade do fundo da área de trabalho',
        help: '55–100%. Quanto menor o valor, mais aparece o que está atrás da janela. O texto e os controles mantêm a opacidade.',
        unavailable: 'Apenas o shell de desktop Windows personalizado com transparência ativada pode alterar isto. O shell padrão mantém a área de trabalho opaca.',
        unsupported: 'O shell expõe esta configuração, mas o fundo da área de trabalho não ficou translúcido. Aplique o patch de renderização a esta compilação.',
        reset: 'Restaurar 100%',
        rejected: 'Não foi possível aplicar a opacidade do fundo. Tente novamente.',
        unsaved: 'Opacidade aplicada, mas não foi possível salvar esta preferência.',
      },
    };
    const subdued = { color: 'var(--dsw-alias-label-secondary)', fontSize: 12, lineHeight: '18px' };
    const rowStyle = {
      display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between',
      columnGap: 24, rowGap: 8, padding: '16px 0', borderBottom: '0.5px solid var(--dsw-alias-border-l2)',
      fontSize: 14, lineHeight: '20px', color: 'var(--dsw-alias-label-primary)',
    };
    const buttonStyle = {
      minHeight: 28, padding: '3px 9px', font: 'inherit', fontSize: 12, cursor: 'pointer',
      background: 'transparent', color: 'var(--dsw-alias-label-primary)',
      border: '1px solid var(--dsw-alias-border-l2)', borderRadius: 8,
    };

    function isOpacity(value) {
      return Number.isInteger(value) && value >= minOpacity && value <= maxOpacity;
    }

    function readPreference() {
      try {
        const raw = window.localStorage.getItem(storageKey);
        if (raw !== null && /^\d{2,3}$/.test(raw) && isOpacity(Number(raw))) return Number(raw);
      } catch { /* Storage is optional; use 100% if it is unavailable. */ }
      return maxOpacity;
    }

    function readOpacity(bridge) {
      try {
        if (typeof bridge?.setOpacity !== 'function' || typeof bridge.getOpacity !== 'function') return undefined;
        const value = bridge.getOpacity();
        return isOpacity(value) ? value : undefined;
      } catch { /* A missing or unusable integration must not break Settings. */ }
    }

    function applyOpacity(bridge, value) {
      try { return bridge.setOpacity(value) === true; }
      catch { return false; }
    }

    // The bridge only proves the shell was patched; the paint patch must also have
    // made the workspace frame itself transparent. Without a DOM, assume it did.
    function paintIsTranslucent() {
      try {
        if (typeof document === 'undefined' || typeof getComputedStyle !== 'function') return true;
        const frame = document.querySelector('[data-dsh-workspace-frame]');
        if (!frame) return true;
        return getComputedStyle(frame).backgroundColor === 'rgba(0, 0, 0, 0)';
      } catch { return true; }
    }

    function createController() {
      let snapshot = { value: maxOpacity, status: 'unavailable' };
      let liveBridge;
      const listeners = new Set();
      function publish(value, status) {
        if (snapshot.value === value && snapshot.status === status) return;
        snapshot = { value, status };
        for (const listener of listeners) listener();
      }

      return {
        start() {
          const bridge = window.dshWorkspaceBackdrop;
          const current = readOpacity(bridge);
          if (current === undefined) return () => { listeners.clear(); };
          liveBridge = bridge;
          const preferred = readPreference();
          if (current === preferred || applyOpacity(bridge, preferred)) {
            publish(preferred, paintIsTranslucent() ? 'ready' : 'unsupported');
          } else {
            publish(current, 'rejected');
          }
          return () => {
            const ownedBridge = liveBridge;
            liveBridge = undefined;
            if (ownedBridge) applyOpacity(ownedBridge, maxOpacity);
            listeners.clear();
          };
        },
        setOpacity(value) {
          const bridge = liveBridge;
          if (!bridge || !isOpacity(value)) return;
          if (!applyOpacity(bridge, value)) {
            publish(snapshot.value, 'rejected');
            return;
          }
          let status = paintIsTranslucent() ? 'ready' : 'unsupported';
          try { window.localStorage.setItem(storageKey, String(value)); }
          catch { status = 'unsaved'; }
          publish(value, status);
        },
        getSnapshot: () => snapshot,
        subscribe(listener) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      };
    }

    function SettingsRow({ t, useOpacity, setOpacity, getLanguage }) {
      const { value, status } = useOpacity(state => state);
      const id = React.useId();
      const available = status !== 'unavailable' && status !== 'unsupported';
      const helpId = `${id}-help`;
      const percentage = new Intl.NumberFormat(getLanguage(), { style: 'percent' }).format(value / maxOpacity);

      return h('div', { style: rowStyle },
        h('div', { style: { flex: '1 1 150px' } },
          available ? h('label', { htmlFor: id }, t('title')) : h('div', null, t('title')),
          h('div', { id: helpId, style: { ...subdued, marginTop: 4 } }, t(available ? 'help' : status)),
          available && status !== 'ready' && h('div', { role: 'status', style: subdued }, t(status)),
        ),
        available && h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flex: '1 1 184px', maxWidth: 265, minWidth: 0 } },
          h('input', {
            id, type: 'range', min: minOpacity, max: maxOpacity, step: 1, value,
            'aria-describedby': helpId, 'aria-valuetext': percentage,
            onChange: event => setOpacity(event.currentTarget.valueAsNumber),
            style: { flex: '1 1 64px', minWidth: 0, margin: 0, accentColor: 'var(--dsw-alias-business-primary)' },
          }),
          h('span', { 'aria-hidden': true, style: { ...subdued, minWidth: '4ch', textAlign: 'end', fontVariantNumeric: 'tabular-nums' } }, percentage),
          h('button', { type: 'button', style: buttonStyle, onClick: () => setOpacity(maxOpacity) }, t('reset')),
        ),
      );
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        const state = createController();
        const locale = ctx.locale;
        ctx.effect(() => locale.register(namespace, dictionaries), 'workspace background: dictionaries');
        ctx.effect(state.start, 'workspace background: opacity');
        ctx.slots.inject(slot, () => ctx.slots.register({
          name: slot, id: namespace, order: 12, locale: namespace,
          inject: () => ({
            hooks: { opacity: state },
            setOpacity: state.setOpacity,
            getLanguage: () => locale.getSnapshot().active,
          }),
        }, SettingsRow));
      },
    };
  },
});
