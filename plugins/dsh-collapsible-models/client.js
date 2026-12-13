/**
 * dsh-collapsible-models —— 客户端增强插件
 *
 * 功能：
 *   1. 为模型选择菜单（ModelSelect）中的各个供应商分组（[data-menu-group]）提供折叠/展开功能。
 *   2. 点击供应商标题（[data-menu-group-heading]）即可快速折叠/展开该供应商下的全部模型。
 *   3. 状态持久化：折叠/展开状态自动保存在 localStorage 中，重开菜单时无缝还原。
 *   4. 选中保护：当前选中的模型（aria-checked="true"）所在的供应商默认强制展开，避免当前模型被隐藏。
 *   5. 搜索联动：当在搜索框中键入关键词过滤模型时，自动展开有匹配结果的供应商；搜索清空后自动恢复折叠状态。
 *   6. 顶部快捷栏：提供「全部折叠」与「全部展开」按钮，方便拥有海量模型/供应商的用户一键收整。
 *   7. 视觉风格与 DSH 出厂设计系统严格对齐（Design Tokens + 平滑动画 + Chevron 旋转）。
 *
 * @module dsh-collapsible-models/client
 */

window.__ModuleLoader__.load({
  id: 'dsh-collapsible-models',
  factory(require) {
    const STORAGE_KEY = 'dsh:collapsible-models:collapsed';
    const STYLE_ID = 'dsh-collapsible-models-style';

    // 内联 SVG 图标
    const SVG_CHEVRON_RIGHT = '<svg class="dsh-cm-chevron" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M6 3.5l4.5 4.5-4.5 4.5"/></svg>';

    const CSS = [
      '/* ── 供应商标题可点击与折叠样式 ── */',
      '[data-menu-group] [data-menu-group-heading] {',
      '  cursor: pointer !important;',
      '  user-select: none;',
      '  display: flex !important;',
      '  align-items: center;',
      '  gap: 6px;',
      '  padding: 6px 8px;',
      '  border-radius: var(--dsw-radius-sm, 6px);',
      '  transition: background-color 0.12s ease, color 0.12s ease;',
      '}',
      '[data-menu-group] [data-menu-group-heading]:hover {',
      '  background-color: var(--dsw-alias-interactive-bg-hover, rgba(0, 0, 0, 0.05));',
      '}',
      '/* 折叠指示箭头 */',
      '.dsh-cm-chevron {',
      '  flex-shrink: 0;',
      '  color: var(--dsw-alias-label-caption, #888);',
      '  transition: transform 0.16s cubic-bezier(0.4, 0, 0.2, 1);',
      '  display: inline-block;',
      '}',
      '[data-menu-group]:not([data-collapsed="true"]) .dsh-cm-chevron {',
      '  transform: rotate(90deg);',
      '}',
      '[data-menu-group][data-collapsed="true"] .dsh-cm-chevron {',
      '  transform: rotate(0deg);',
      '}',
      '/* 模型计数徽标 */',
      '.dsh-cm-badge {',
      '  margin-left: auto;',
      '  font-size: 11px;',
      '  line-height: 14px;',
      '  padding: 1px 6px;',
      '  border-radius: 10px;',
      '  background: var(--dsw-alias-bg-layer-2, rgba(0, 0, 0, 0.04));',
      '  color: var(--dsw-alias-label-caption, #8a8a8a);',
      '  font-weight: 500;',
      '}',
      '/* 折叠时隐藏子模型项 */',
      '[data-menu-group][data-collapsed="true"] > button[role="menuitemradio"],',
      '[data-menu-group][data-collapsed="true"] > [role="menuitem"],',
      '[data-menu-group][data-collapsed="true"] > [data-model-item] {',
      '  display: none !important;',
      '}',
      '/* 顶部折叠工具栏 */',
      '.dsh-cm-toolbar {',
      '  display: flex;',
      '  align-items: center;',
      '  justify-content: flex-end;',
      '  gap: 8px;',
      '  padding: 4px 8px 6px 8px;',
      '  margin-bottom: 2px;',
      '  border-bottom: 1px solid var(--dsw-alias-border-l1, rgba(0, 0, 0, 0.06));',
      '  font-size: 11px;',
      '  color: var(--dsw-alias-label-caption, #888);',
      '}',
      '.dsh-cm-toolbar-btn {',
      '  background: transparent;',
      '  border: none;',
      '  color: var(--dsw-alias-label-secondary, #666);',
      '  font-size: 11px;',
      '  cursor: pointer;',
      '  padding: 2px 6px;',
      '  border-radius: var(--dsw-radius-sm, 4px);',
      '  transition: all 0.12s ease;',
      '}',
      '.dsh-cm-toolbar-btn:hover {',
      '  color: var(--dsw-alias-label-primary, #111);',
      '  background: var(--dsw-alias-interactive-bg-hover, rgba(0, 0, 0, 0.06));',
      '}'
    ].join('\n');

    /** 读取持久化的折叠供应商列表 */
    function getCollapsedProviders() {
      try {
        const raw = localStorage.getItem(STORAGE_KEY);
        if (!raw) return new Set();
        const arr = JSON.parse(raw);
        return new Set(Array.isArray(arr) ? arr : []);
      } catch {
        return new Set();
      }
    }

    /** 写入持久化的折叠供应商列表 */
    function saveCollapsedProviders(set) {
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify([...set]));
      } catch {}
    }

    /** 注入全局 CSS 样式 */
    function injectStyles() {
      if (document.getElementById(STYLE_ID)) return;
      const el = document.createElement('style');
      el.id = STYLE_ID;
      el.textContent = CSS;
      document.head.appendChild(el);
    }

    /** 提取供应商唯一标识（文本或特定属性） */
    function getProviderKey(headingEl) {
      if (!headingEl) return '';
      // 排除注入的 chevron 与 badge 文本
      const textNodes = Array.from(headingEl.childNodes)
        .filter(n => n.nodeType === Node.TEXT_NODE || (n.nodeType === Node.ELEMENT_NODE && !n.classList.contains('dsh-cm-badge') && !n.classList.contains('dsh-cm-chevron')));
      const raw = textNodes.map(n => n.textContent).join('').trim();
      return raw || headingEl.textContent.trim();
    }

    /** 初始化或更新一个菜单组（section[data-menu-group]） */
    function setupMenuGroup(section, collapsedSet, forceExpand = false) {
      const heading = section.querySelector(':scope > [data-menu-group-heading]');
      if (!heading) return;

      const providerKey = getProviderKey(heading);
      if (!providerKey) return;

      // 统计组内模型数量（button[role="menuitemradio"]）
      const modelButtons = Array.from(section.querySelectorAll(':scope > button[role="menuitemradio"], :scope > [role="menuitem"]'));
      const count = modelButtons.length;

      // 检查当前是否有选中的模型
      const hasSelected = modelButtons.some(btn => btn.getAttribute('aria-checked') === 'true' || btn.classList.contains('selected'));

      // 决定是否折叠：
      // 如果 forceExpand (例如搜索中)，则不折叠；
      // 如果包含选中的项，优先展开；
      // 否则以持久化配置为准。
      let isCollapsed = false;
      if (!forceExpand && !hasSelected) {
        isCollapsed = collapsedSet.has(providerKey);
      }
      

      if (isCollapsed) {
        section.setAttribute('data-collapsed', 'true');
        heading.setAttribute('aria-expanded', 'false');
      } else {
        section.removeAttribute('data-collapsed');
        heading.setAttribute('aria-expanded', 'true');
      }

      // 如果未安装 Chevron 箭头，注入一个
      if (!heading.querySelector('.dsh-cm-chevron')) {
        heading.insertAdjacentHTML('afterbegin', SVG_CHEVRON_RIGHT);
      }

      // 更新或注入数量徽标
      let badge = heading.querySelector('.dsh-cm-badge');
      if (!badge) {
        badge = document.createElement('span');
        badge.className = 'dsh-cm-badge';
        heading.appendChild(badge);
      }
      badge.textContent = String(count);

      // 绑定点击事件（只绑一次）
      if (!heading._dshCmBound) {
        heading._dshCmBound = true;
        heading.setAttribute('role', 'button');
        heading.tabIndex = 0;

        const toggle = (e) => {
          e.preventDefault();
          e.stopPropagation();
          const currentCollapsed = section.getAttribute('data-collapsed') === 'true';
          const nextCollapsed = !currentCollapsed;

          const set = getCollapsedProviders();
          if (nextCollapsed) {
            section.setAttribute('data-collapsed', 'true');
            heading.setAttribute('aria-expanded', 'false');
            set.add(providerKey);
          } else {
            section.removeAttribute('data-collapsed');
            heading.setAttribute('aria-expanded', 'true');
            set.delete(providerKey);
          }
          saveCollapsedProviders(set);
        };

        heading.addEventListener('click', toggle);
        heading.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            toggle(e);
          }
        });
      }
    }

    /** 在菜单顶部安装快捷工具栏（全折叠/全展开） */
    function setupToolbar(groupsContainer, sections) {
      if (groupsContainer.querySelector(':scope > .dsh-cm-toolbar')) return;
      if (sections.length < 2) return; // 只有 1 个供应商时不显示工具栏

      const toolbar = document.createElement('div');
      toolbar.className = 'dsh-cm-toolbar';

      const collapseAllBtn = document.createElement('button');
      collapseAllBtn.type = 'button';
      collapseAllBtn.className = 'dsh-cm-toolbar-btn';
      collapseAllBtn.textContent = '全部折叠';

      const expandAllBtn = document.createElement('button');
      expandAllBtn.type = 'button';
      expandAllBtn.className = 'dsh-cm-toolbar-btn';
      expandAllBtn.textContent = '全部展开';

      collapseAllBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const set = getCollapsedProviders();
        sections.forEach(sec => {
          const heading = sec.querySelector(':scope > [data-menu-group-heading]');
          const key = getProviderKey(heading);
          // 如果该组含选中的项目，可以保留或者也折叠，通常由用户主动点击全折叠决定
          sec.setAttribute('data-collapsed', 'true');
          if (heading) heading.setAttribute('aria-expanded', 'false');
          if (key) set.add(key);
        });
        saveCollapsedProviders(set);
      });

      expandAllBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const set = getCollapsedProviders();
        sections.forEach(sec => {
          const heading = sec.querySelector(':scope > [data-menu-group-heading]');
          const key = getProviderKey(heading);
          sec.removeAttribute('data-collapsed');
          if (heading) heading.setAttribute('aria-expanded', 'true');
          if (key) set.delete(key);
        });
        saveCollapsedProviders(set);
      });

      toolbar.appendChild(expandAllBtn);
      toolbar.appendChild(collapseAllBtn);

      groupsContainer.insertBefore(toolbar, groupsContainer.firstChild);
    }

    /** 处理模型列表 DOM 扫描与增强 */
    function scanAndEnhanceMenu() {
      // 寻找菜单中所有的 data-menu-group
      const menuGroups = Array.from(document.querySelectorAll('[data-menu-group]'));
      if (menuGroups.length === 0) return;

      // 检查当前是否有搜索框输入
      const searchInput = document.querySelector('[role="menu"] input[role="searchbox"], [data-composer-card] input[role="searchbox"], .scrollable input[type="text"]');
      const isSearching = Boolean(searchInput && searchInput.value && searchInput.value.trim().length > 0);

      const collapsedSet = getCollapsedProviders();

      // 寻找包含 menuGroups 的父容器
      const parent = menuGroups[0].parentElement;
      if (parent) {
        setupToolbar(parent, menuGroups);
      }

      menuGroups.forEach(sec => {
        setupMenuGroup(sec, collapsedSet, isSearching);
      });

      // 监听搜索框输入，以便动态响应搜索联动
      if (searchInput && !searchInput._dshCmBound) {
        searchInput._dshCmBound = true;
        searchInput.addEventListener('input', () => {
          const query = searchInput.value.trim();
          const searching = query.length > 0;
          const currentSet = getCollapsedProviders();
          menuGroups.forEach(sec => {
            setupMenuGroup(sec, currentSet, searching);
          });
        });
      }
    }

    /** 核心入口应用 */
    function apply(ctx) {
      injectStyles();

      // 使用 MutationObserver 高效监听 DOM 变动
      let scanTimer = null;
      const observer = new MutationObserver(() => {
        if (scanTimer) clearTimeout(scanTimer);
        scanTimer = setTimeout(scanAndEnhanceMenu, 16);
      });

      observer.observe(document.body, {
        childList: true,
        subtree: true
      });

      // 首次尝试扫描
      scanAndEnhanceMenu();

      // 注册卸载钩子
      if (ctx?.effect) {
        ctx.effect(() => () => {
          observer.disconnect();
          const styleEl = document.getElementById(STYLE_ID);
          if (styleEl) styleEl.remove();
        }, 'dsh-collapsible-models: cleanup');
      }
    }

    return {
      inject: ['slots'],
      apply
    };
  }
});
