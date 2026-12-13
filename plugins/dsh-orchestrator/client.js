/**
 * dsh-orchestrator —— 浏览器半边（设置页「编排器」）。
 *
 * 三个 tab：
 *  1) 全局配置：GET /dsh-orchestrator/settings 读取 effective/stored/bundle 三层，
 *     表单初值取 stored 覆盖、placeholder 提示 effective 值；空输入保存=清除该覆盖
 *     （发 null），「保存修改」POST op:patch，「恢复默认」POST op:clear（两步确认）。
 *     「默认子代理路由」（routing.default）是一等公民字段：三输入 + 保存/清除，
 *     保存时以当前生效 roles/rules/fallbacks 为基底（stored routing 整对象替换，不带
 *     基底会把角色/规则清掉）；清除按内容判掩码或 routing:null。
 *     routing 是整对象替换：textarea 编辑 JSON（坏 JSON 只报本地错误、不发请求），
 *     「保存 routing」发 patch.routing，「清除 routing」发 routing:null。
 *  2) 会话覆盖：GET /dsh-orchestrator/sessions；行内开关即时 POST set enabled；
 *     行内「编辑」与「按 sessionId 编辑」（可对未落盘会话直接下发）共用一个编辑器：
 *     只发有值的字段，waitMode/nativeGuard/fallbacks 三态发 null 清除。
 *  3) 运行：GET /dsh-orchestrator/runs?limit=20（tab 激活期间每 5s 自动刷新，切走
 *     即清理定时器）；「取消」/「取消全部」（两步确认）POST /runs；点行拉
 *     runs?runId=x，在 <pre> 里展示 record.status + report，可刷新/关闭。
 *
 * Host 半边（src/dsh/http.ts）提供同名六条路由；本文件纯浏览器 JS，无 import。
 * 所有 hooks 在组件顶部无条件调用（tab 面板只切 JSX），错误路径一律 try/catch
 * 落到页面错误行，绝不抛崩页面。
 * @module dsh-orchestrator/client
 */

window.__ModuleLoader__.load({
  id: 'dsh-orchestrator',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useEffect, useState } = React;

    const ROUTE = '/dsh-orchestrator';

    // ---- 字段清单（键名与 host 侧 Config / StoredSettings 一致）----
    // defaults 里的数字叶（6 个）
    const NUMBER_DEFAULT_KEYS = ['timeoutMs', 'maxAttempts', 'maxParallel', 'maxReplans', 'maxPlanRepairs', 'dependencyContextChars'];
    // defaults 里的布尔叶（2 个，三态：继承/开/关）
    const BOOL_DEFAULT_KEYS = ['verify', 'synthesize'];
    // limits 的 5 个数字叶
    const LIMIT_KEYS = ['maxWallMs', 'maxActivations', 'maxTasks', 'maxOutputChars', 'maxTokens'];

    const ZH = {
      section: '编排器',
      title: '编排器设置',
      desc: '浏览器侧管理面板：全局默认值与会话覆盖持久化在 $DSH_HOME/dsh-orchestrator（settings.json / sessions.json），留空即继承 bundle 配置；运行页查看与取消编排任务。',
      tabGlobal: '全局配置',
      tabSessions: '会话覆盖',
      tabRuns: '运行',
      loadFailed: '读取失败',
      retry: '重试',
      refresh: '刷新',
      storeErrorPrefix: '设置存储读写异常',
      override: '覆盖',
      inheritSuffix: '（继承）',
      dataDirLabel: '运行数据目录',
      historyKept: '保留',
      provider: 'provider（worker 后端）',
      maxDepth: 'maxDepth（子代理深度）',
      history: 'history（保留运行数）',
      depthInherit: '继承配置',
      depthManaged: 'provider-managed',
      depthCustom: '自定义',
      currentEff: '当前生效',
      defaultsTitle: '默认参数（defaults）',
      limitsTitle: '预算上限（limits）',
      routingTitle: '路由（routing）',
      timeoutMs: 'timeoutMs（单任务超时 ms）',
      maxAttempts: 'maxAttempts（尝试次数）',
      verify: 'verify（验收）',
      maxParallel: 'maxParallel（并发）',
      maxReplans: 'maxReplans（重规划）',
      maxPlanRepairs: 'maxPlanRepairs（计划修复）',
      synthesize: 'synthesize（汇总）',
      dependencyContextChars: 'dependencyContextChars（依赖上下文字符）',
      maxWallMs: 'maxWallMs（总时长 ms）',
      maxActivations: 'maxActivations（激活上限）',
      maxTasks: 'maxTasks（任务上限）',
      maxOutputChars: 'maxOutputChars（输出字符上限）',
      maxTokens: 'maxTokens（token 上限）',
      tristateInherit: '继承',
      tristateOn: '开',
      tristateOff: '关',
      save: '保存修改',
      saving: '保存中…',
      saved: '已保存',
      cleared: '已清除',
      resetDone: '已恢复默认',
      reset: '恢复默认',
      confirmReset: '确认恢复默认？',
      armNo: '不了',
      formHint: '空输入保存=清除该覆盖（发 null）；「继承」下拉保存=清除该项。',
      routingEffectiveHint: '当前显示的是生效值（无覆盖），保存后将创建覆盖。',
      saveRouting: '保存 routing',
      clearRouting: '清除 routing',
      routingBadJson: 'routing 不是合法 JSON 对象',
      defaultRouteTitle: '默认子代理路由',
      defaultRouteHint: '未设置时子代理继承主模型。优先级：任务 route > 规则 > 角色 > 默认路由 > 继承；会话覆盖的 route 字段级盖在其上。',
      defaultRouteProvider: 'provider（子代理模型商）',
      defaultRouteModel: 'model（模型名）',
      defaultRouteEffort: 'reasoningEffort（档位，可选）',
      saveDefaultRoute: '保存默认路由',
      clearDefaultRoute: '清除默认路由',
      defaultRouteEmpty: '至少填 provider / model / reasoningEffort 之一',
      defaultRouteNone: '未设置（继承主模型）',
      defaultRouteUnsetField: '— 未设置 —',
      defaultRouteCurrent: '未设置（当前生效：{v}）',
      sessionId: '会话',
      colEnabled: '启用',
      colRoute: '路由',
      colEffort: 'effort',
      colMaxParallel: 'maxParallel',
      colWaitMode: 'waitMode',
      colNativeGuard: 'nativeGuard',
      colFallbacks: 'fallbacks',
      colActions: '操作',
      edit: '编辑',
      saveEditor: '保存',
      clearSession: '清除本会话',
      confirmClearSession: '确认清除？',
      closeEditor: '取消编辑',
      editing: '正在编辑',
      editByIdLabel: '按 sessionId 编辑',
      openEditor: '打开编辑器',
      editByIdMissing: '先填 sessionId',
      routeProvider: 'route provider',
      routeModel: 'route model',
      editEffort: 'reasoning effort',
      editMaxParallel: 'maxParallel（1..8）',
      editWaitMode: 'waitMode',
      editNativeGuard: 'nativeGuard',
      editFallbacks: 'fallbacks（每行 provider::model，留空清除）',
      fallbacksBadLine: 'fallbacks 行缺少 provider::model',
      routeIncomplete: 'route 需要同时填 provider 与 model',
      editorHint: '留空的文本/数字项=不动；「继承」下拉与空 fallbacks=清除该项；route 两项都清空不会移除已有覆盖（整段清除用「清除本会话」）。',
      sessionSaved: '已保存',
      sessionCleared: '已清除',
      sessionsEmpty: '暂无会话覆盖记录；用上方输入框按 sessionId 新建。',
      inheritOpt: '继承',
      liveTitle: '进行中',
      finishedTitle: '已结束',
      journalTitle: '历史日志',
      colStatus: '状态',
      colGoal: '目标',
      colProgress: '进度',
      colAge: '耗时',
      colEnded: '结束时间',
      colBytes: '大小',
      cancel: '取消',
      cancelAll: '取消全部',
      confirmCancelAll: '确认取消全部？',
      cancelNotice: '已取消',
      autoNote: '本页激活时每 5 秒自动刷新',
      runsEmptyLive: '暂无进行中的运行',
      runsEmptyFinished: '暂无已结束的运行',
      runsEmptyJournal: '暂无历史日志',
      detailTitle: '运行详情',
      refreshDetail: '刷新详情',
      closeDetail: '关闭',
    };
    const EN = {
      section: 'Orchestrator',
      title: 'Orchestrator settings',
      desc: 'Browser-side management: global defaults and per-session overrides persist under $DSH_HOME/dsh-orchestrator (settings.json / sessions.json); empty inputs inherit the bundle config. The runs tab lists and cancels orchestrations.',
      tabGlobal: 'Global config',
      tabSessions: 'Sessions',
      tabRuns: 'Runs',
      loadFailed: 'load failed',
      retry: 'Retry',
      refresh: 'Refresh',
      storeErrorPrefix: 'settings store error',
      override: 'override',
      inheritSuffix: ' (inherited)',
      dataDirLabel: 'run data dir',
      historyKept: 'keeping',
      provider: 'provider (worker backend)',
      maxDepth: 'maxDepth (child depth)',
      history: 'history (kept runs)',
      depthInherit: 'inherit',
      depthManaged: 'provider-managed',
      depthCustom: 'custom',
      currentEff: 'effective',
      defaultsTitle: 'Defaults',
      limitsTitle: 'Limits',
      routingTitle: 'Routing',
      timeoutMs: 'timeoutMs (per-task ms)',
      maxAttempts: 'maxAttempts',
      verify: 'verify',
      maxParallel: 'maxParallel',
      maxReplans: 'maxReplans',
      maxPlanRepairs: 'maxPlanRepairs',
      synthesize: 'synthesize',
      dependencyContextChars: 'dependencyContextChars',
      maxWallMs: 'maxWallMs (total ms)',
      maxActivations: 'maxActivations',
      maxTasks: 'maxTasks',
      maxOutputChars: 'maxOutputChars',
      maxTokens: 'maxTokens',
      tristateInherit: 'inherit',
      tristateOn: 'on',
      tristateOff: 'off',
      save: 'Save changes',
      saving: 'Saving…',
      saved: 'Saved',
      cleared: 'Cleared',
      resetDone: 'Reset to defaults',
      reset: 'Reset to defaults',
      confirmReset: 'Reset everything?',
      armNo: 'No',
      formHint: 'Saving an empty input clears that override (sends null); an "inherit" select saves as clear.',
      routingEffectiveHint: 'Showing the effective value (no override); saving creates one.',
      saveRouting: 'Save routing',
      clearRouting: 'Clear routing',
      routingBadJson: 'routing is not a valid JSON object',
      defaultRouteTitle: 'Default subagent route',
      defaultRouteHint: 'When unset, subagents inherit the main model. Precedence: task route > rules > roles > default route > inherit; a session route override merges on top field by field.',
      defaultRouteProvider: 'provider (subagent provider)',
      defaultRouteModel: 'model (model id)',
      defaultRouteEffort: 'reasoningEffort (effort, optional)',
      saveDefaultRoute: 'Save default route',
      clearDefaultRoute: 'Clear default route',
      defaultRouteEmpty: 'Fill at least one of provider / model / reasoningEffort',
      defaultRouteNone: 'not set (inherit main model)',
      defaultRouteUnsetField: '— unset —',
      defaultRouteCurrent: 'not set (currently: {v})',
      sessionId: 'Session',
      colEnabled: 'Enabled',
      colRoute: 'Route',
      colEffort: 'effort',
      colMaxParallel: 'maxParallel',
      colWaitMode: 'waitMode',
      colNativeGuard: 'nativeGuard',
      colFallbacks: 'fallbacks',
      colActions: 'Actions',
      edit: 'Edit',
      saveEditor: 'Save',
      clearSession: 'Clear session',
      confirmClearSession: 'Confirm clear?',
      closeEditor: 'Cancel edit',
      editing: 'editing',
      editByIdLabel: 'Edit by sessionId',
      openEditor: 'Open editor',
      editByIdMissing: 'enter a sessionId first',
      routeProvider: 'route provider',
      routeModel: 'route model',
      editEffort: 'reasoning effort',
      editMaxParallel: 'maxParallel (1..8)',
      editWaitMode: 'waitMode',
      editNativeGuard: 'nativeGuard',
      editFallbacks: 'fallbacks (one provider::model per line; empty clears)',
      fallbacksBadLine: 'fallbacks line missing provider::model',
      routeIncomplete: 'route needs both provider and model',
      editorHint: 'Empty text/number fields are left untouched; "inherit" selects and an empty fallbacks box clear those keys; emptying both route fields keeps an existing override (use "Clear session" to wipe).',
      sessionSaved: 'Saved',
      sessionCleared: 'Cleared',
      sessionsEmpty: 'No session overrides yet; use the box above to add one by sessionId.',
      inheritOpt: 'inherit',
      liveTitle: 'Live',
      finishedTitle: 'Finished',
      journalTitle: 'Journal',
      colStatus: 'Status',
      colGoal: 'Goal',
      colProgress: 'Progress',
      colAge: 'Age',
      colEnded: 'Ended',
      colBytes: 'Size',
      cancel: 'Cancel',
      cancelAll: 'Cancel all',
      confirmCancelAll: 'Cancel every run?',
      cancelNotice: 'Cancelled',
      autoNote: 'auto-refreshes every 5s while this tab is open',
      runsEmptyLive: 'No live runs.',
      runsEmptyFinished: 'No finished runs.',
      runsEmptyJournal: 'No journal entries.',
      detailTitle: 'Run detail',
      refreshDetail: 'Refresh detail',
      closeDetail: 'Close',
    };

    const CSS = [
      '.orch-page { padding: 4px 2px 24px; display: flex; flex-direction: column; gap: 12px; color: var(--dsw-alias-label-primary); font-size: 13px; }',
      '.orch-title { font-size: 15px; font-weight: 600; }',
      '.orch-desc { font-size: 12px; line-height: 1.7; color: var(--dsw-alias-label-secondary); }',
      '.orch-tabs { display: flex; gap: 6px; flex-wrap: wrap; }',
      '.orch-tab { font: inherit; font-size: 12.5px; line-height: 1; padding: 7px 12px; border-radius: var(--dsw-radius-sm, 8px); border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-secondary); cursor: pointer; transition: border-color .15s ease, background .15s ease, color .15s ease; }',
      '.orch-tab:hover { border-color: var(--dsw-alias-border-l2); }',
      '.orch-tab-on { color: var(--dsw-alias-label-primary); border-color: var(--dsw-alias-brand-primary); background: var(--dsw-alias-bg-layer-1); font-weight: 600; }',
      '.orch-card { border: 1px solid var(--dsw-alias-border-l1); border-radius: var(--dsw-radius-sm, 10px); background: var(--dsw-alias-bg-layer-1); padding: 12px 14px; display: flex; flex-direction: column; gap: 10px; }',
      '.orch-group-title { font-size: 12.5px; font-weight: 600; color: var(--dsw-alias-label-secondary); }',
      '.orch-field { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }',
      '.orch-field > label { min-width: 215px; font-size: 12px; color: var(--dsw-alias-label-secondary); }',
      '.orch-input, .orch-select { font: inherit; font-size: 12px; padding: 6px 9px; border-radius: var(--dsw-radius-sm, 8px); border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); }',
      '.orch-input { width: 190px; }',
      '.orch-input[type="number"] { width: 110px; }',
      '.orch-select { width: 130px; }',
      '.orch-input:focus-visible, .orch-select:focus-visible, .orch-area:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }',
      '.orch-area { font: inherit; font-size: 12px; padding: 8px 10px; border-radius: var(--dsw-radius-sm, 8px); border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); width: 100%; min-height: 110px; line-height: 1.6; resize: vertical; font-family: var(--dsw-alias-font-mono, monospace); }',
      '.orch-badge { font-size: 10.5px; line-height: 1; padding: 3px 6px; border-radius: var(--dsw-radius-sm, 6px); border: 1px solid var(--dsw-alias-brand-primary); color: var(--dsw-alias-brand-primary); white-space: nowrap; }',
      '.orch-row { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }',
      '.orch-btn { font: inherit; font-size: 12px; line-height: 1; padding: 7px 11px; border-radius: var(--dsw-radius-sm, 8px); border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); cursor: pointer; transition: border-color .15s ease, background .15s ease; }',
      '.orch-btn:hover:not(:disabled) { border-color: var(--dsw-alias-border-l2); background: var(--dsw-alias-interactive-bg-hover-solid); }',
      '.orch-btn:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; }',
      '.orch-btn:disabled { opacity: .5; cursor: default; }',
      '.orch-btn-armed { border-color: var(--dsw-alias-state-error-primary); color: var(--dsw-alias-state-error-primary); }',
      '.orch-note { font-size: 11.5px; line-height: 1.6; color: var(--dsw-alias-label-secondary); }',
      '.orch-ok { color: var(--dsw-alias-state-success-primary); font-size: 12px; }',
      '.orch-warn { color: var(--dsw-alias-state-warn-primary); font-size: 12px; }',
      '.orch-err { color: var(--dsw-alias-state-error-primary); font-size: 12px; }',
      '.orch-tablewrap { border: 1px solid var(--dsw-alias-border-l1); border-radius: var(--dsw-radius-sm, 10px); background: var(--dsw-alias-bg-layer-1); overflow: auto; }',
      '.orch-table { width: 100%; border-collapse: collapse; font-size: 12px; }',
      '.orch-table th { text-align: left; font-weight: 600; padding: 8px 10px; border-bottom: 1px solid var(--dsw-alias-border-l1); color: var(--dsw-alias-label-secondary); white-space: nowrap; }',
      '.orch-table td { padding: 7px 10px; border-bottom: 1px solid var(--dsw-alias-border-l1); vertical-align: top; }',
      '.orch-table tr:last-child td { border-bottom: 0; }',
      '.orch-run-row { cursor: pointer; }',
      '.orch-run-row:hover td { background: var(--dsw-alias-interactive-bg-hover-solid); }',
      '.orch-sw { position: relative; width: 30px; height: 17px; padding: 0; border-radius: 999px; border: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-2); cursor: pointer; }',
      '.orch-sw i { position: absolute; top: 2px; left: 2px; width: 11px; height: 11px; border-radius: 50%; background: var(--dsw-alias-label-secondary); transition: left .15s ease, background .15s ease; }',
      '.orch-sw.on { border-color: var(--dsw-alias-state-success-primary); }',
      '.orch-sw.on i { left: 15px; background: var(--dsw-alias-state-success-primary); }',
      '.orch-linkbtn { font: inherit; font-size: 12px; padding: 0; border: 0; background: none; color: var(--dsw-alias-brand-primary); cursor: pointer; font-family: var(--dsw-alias-font-mono, monospace); }',
      '.orch-linkbtn:hover { text-decoration: underline; }',
      '.orch-pre { margin: 0; padding: 10px 12px; border-radius: var(--dsw-radius-sm, 8px); border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-2); font-size: 11.5px; line-height: 1.6; white-space: pre-wrap; word-break: break-word; max-height: 340px; overflow: auto; font-family: var(--dsw-alias-font-mono, monospace); }',
    ].join('\n');

    // fetch 封装：非 2xx 抛 body.error ?? "status statusText"（照 autoupdate）
    async function api(path, options) {
      const response = await fetch(path, options);
      let body = null;
      try { body = await response.json(); } catch { /* 非 JSON */ }
      if (!response.ok) throw new Error(body?.error ?? `${response.status} ${response.statusText}`);
      return body;
    }

    // 词典 + locale 订阅（照 autoupdate 的 useTranslate）
    function useTranslate(ctx) {
      const [, bump] = useState(0);
      useEffect(() => {
        const locale = typeof ctx.get === 'function' ? ctx.get('locale') : undefined;
        if (locale === undefined || typeof locale.subscribe !== 'function') return undefined;
        return locale.subscribe(() => bump((n) => n + 1));
      }, [ctx]);
      let active = '';
      try {
        const locale = typeof ctx.get === 'function' ? ctx.get('locale') : undefined;
        if (locale !== undefined) active = String(locale.getLocale().active || '');
      } catch { /* 快照读失败不致命 */ }
      const dict = active === '' || /^zh/i.test(active) ? ZH : EN;
      const t = (key) => dict[key] ?? key;
      return t;
    }

    // ---- 首载去重守卫（模块级；effect 依赖里 t 每帧变，去重只能放在 effect 体内）----
    let settingsInFlight = false;
    let sessionsInFlight = false;
    let runsInFlight = false;

    // ---- 纯工具 ----
    const numOrNull = (text) => {
      const trimmed = String(text ?? '').trim();
      if (trimmed === '') return null;                       // 空输入=清除覆盖
      const value = Number(trimmed);
      return Number.isFinite(value) ? value : null;          // 坏值当清除，交给 host 校验正数
    };

    const emptyForm = () => {
      const form = { provider: '', maxDepthMode: 'inherit', maxDepthValue: '', history: '', defaults: {}, limits: {} };
      for (const key of NUMBER_DEFAULT_KEYS) form.defaults[key] = '';
      for (const key of BOOL_DEFAULT_KEYS) form.defaults[key] = '';
      for (const key of LIMIT_KEYS) form.limits[key] = '';
      return form;
    };

    // 表单初值 = stored 覆盖（无覆盖则空，靠 placeholder 提示 effective）
    const formFromPayload = (payload) => {
      const stored = payload?.stored ?? {};
      const form = emptyForm();
      if (typeof stored.provider === 'string') form.provider = stored.provider;
      form.maxDepthMode = stored.maxDepth === 'provider-managed' ? 'managed' : typeof stored.maxDepth === 'number' ? 'custom' : 'inherit';
      if (typeof stored.maxDepth === 'number') form.maxDepthValue = String(stored.maxDepth);
      if (typeof stored.history === 'number') form.history = String(stored.history);
      for (const key of NUMBER_DEFAULT_KEYS) {
        if (typeof stored.defaults?.[key] === 'number') form.defaults[key] = String(stored.defaults[key]);
      }
      for (const key of BOOL_DEFAULT_KEYS) {
        if (stored.defaults?.[key] === true) form.defaults[key] = 'true';
        else if (stored.defaults?.[key] === false) form.defaults[key] = 'false';
      }
      for (const key of LIMIT_KEYS) {
        if (typeof stored.limits?.[key] === 'number') form.limits[key] = String(stored.limits[key]);
      }
      return form;
    };

    // 表单 → patch：数字空发 null；布尔三态的「继承」不发该键；maxDepth 三分支
    const buildSettingsPatch = (form) => {
      const patch = {};
      const provider = String(form.provider ?? '').trim();
      patch.provider = provider === '' ? null : provider;
      if (form.maxDepthMode === 'managed') patch.maxDepth = 'provider-managed';
      else if (form.maxDepthMode === 'custom') patch.maxDepth = numOrNull(form.maxDepthValue);
      else patch.maxDepth = null;
      patch.history = numOrNull(form.history);
      const defaults = {};
      for (const key of NUMBER_DEFAULT_KEYS) defaults[key] = numOrNull(form.defaults[key]);
      for (const key of BOOL_DEFAULT_KEYS) {
        if (form.defaults[key] === 'true') defaults[key] = true;
        else if (form.defaults[key] === 'false') defaults[key] = false;   // 继承态不发该键
      }
      patch.defaults = defaults;
      const limits = {};
      for (const key of LIMIT_KEYS) limits[key] = numOrNull(form.limits[key]);
      patch.limits = limits;
      return patch;
    };

    // 会话编辑器草稿：GET 形的 reasoningEffort → 编辑器 effort
    const draftFromSession = (entry) => ({
      routeProvider: entry?.route?.provider ?? '',
      routeModel: entry?.route?.model ?? '',
      effort: entry?.reasoningEffort ?? '',
      maxParallel: typeof entry?.maxParallel === 'number' ? String(entry.maxParallel) : '',
      waitMode: entry?.waitMode ?? '',
      nativeGuard: entry?.nativeGuard ?? '',
      fallbacksText: (entry?.fallbacks ?? []).map((route) => `${route.provider ?? ''}::${route.model ?? ''}`).join('\n'),
    });

    // routing textarea 初值：有覆盖显覆盖，无覆盖用 effective 预填并提示
    const routingTextOf = (payload) => {
      const storedRouting = payload?.stored?.routing;
      if (storedRouting !== undefined && storedRouting !== null) {
        return { text: JSON.stringify(storedRouting, null, 2), inherited: false };
      }
      return { text: JSON.stringify(payload?.effective?.routing ?? {}, null, 2), inherited: true };
    };

    // 默认子代理路由（routing.default）初值：只显 stored 覆盖；placeholder 用 effective。
    const defaultRouteOf = (payload) => ({
      provider: payload?.stored?.routing?.default?.provider ?? '',
      model: payload?.stored?.routing?.default?.model ?? '',
      effort: payload?.stored?.routing?.default?.reasoningEffort ?? '',
    });

    // stored routing 是整对象替换（tuningFromConfig 不做深合并）：保存/清除默认路由必须以
    // 当前生效的 roles/rules/fallbacks 为基底，否则一次保存会把它们整个清掉。
    const routingBaseOf = (payload) => {
      const eff = payload?.effective?.routing ?? {};
      return {
        roles: eff.roles ?? {},
        rules: eff.rules ?? [],
        ...(Array.isArray(eff.fallbacks) && eff.fallbacks.length > 0 ? { fallbacks: eff.fallbacks } : {}),
      };
    };

    const formatAge = (ms) => {
      const total = Math.max(0, Math.floor(Number(ms) || 0));
      if (total < 1000) return `${total}ms`;
      const seconds = Math.floor(total / 1000);
      if (seconds < 60) return `${seconds}s`;
      const minutes = Math.floor(seconds / 60);
      if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
      return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
    };

    const formatBytes = (bytes) => {
      const value = Number(bytes) || 0;
      if (value < 1024) return `${value} B`;
      if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
      return `${(value / (1024 * 1024)).toFixed(1)} MB`;
    };

    const truncText = (text, max = 60) => {
      const value = String(text ?? '');
      return value.length > max ? `${value.slice(0, max - 1)}…` : value;
    };

    function OrchestratorSettingsPage(props) {
      const ctx = props.ctx;
      const t = useTranslate(ctx);

      // ---- 所有 hooks 无条件置顶（tab 只切 JSX，不切 hook 次序）----
      const [tab, setTab] = useState('global');

      // 全局配置
      const [settingsPhase, setSettingsPhase] = useState('idle');   // idle | ready | error
      const [settingsError, setSettingsError] = useState('');
      const [settingsNotice, setSettingsNotice] = useState('');
      const [settingsPayload, setSettingsPayload] = useState(null);
      const [form, setForm] = useState(emptyForm);
      const [routingText, setRoutingText] = useState('');
      const [routingInherited, setRoutingInherited] = useState(false);
      const [routingError, setRoutingError] = useState('');
      // 默认子代理路由（routing.default）
      const [defaultRoute, setDefaultRoute] = useState({ provider: '', model: '', effort: '' });
      const [defaultRouteError, setDefaultRouteError] = useState('');
      const [resetArmed, setResetArmed] = useState(false);
      const [settingsBusy, setSettingsBusy] = useState(false);

      // 会话覆盖
      const [sessionsPhase, setSessionsPhase] = useState('idle');
      const [sessionsError, setSessionsError] = useState('');
      const [sessionsNotice, setSessionsNotice] = useState('');
      const [sessionsPayload, setSessionsPayload] = useState(null);
      const [editId, setEditId] = useState('');
      const [editDraft, setEditDraft] = useState(null);
      const [editByIdInput, setEditByIdInput] = useState('');
      const [clearSessionArmed, setClearSessionArmed] = useState(false);
      const [sessionsBusy, setSessionsBusy] = useState(false);

      // 运行
      const [runsPhase, setRunsPhase] = useState('idle');
      const [runsError, setRunsError] = useState('');
      const [runsNotice, setRunsNotice] = useState('');
      const [runsPayload, setRunsPayload] = useState(null);
      const [detail, setDetail] = useState(null);
      const [cancelAllArmed, setCancelAllArmed] = useState(false);
      const [runsBusy, setRunsBusy] = useState(false);

      // ---- 首载 effect：进入对应 tab 且尚未加载时拉一次 ----
      useEffect(() => {
        if (tab !== 'global' || settingsPhase !== 'idle' || settingsInFlight) return;
        settingsInFlight = true;
        void (async () => {
          try {
            const payload = await api(`${ROUTE}/settings`, { headers: { accept: 'application/json' } });
            setSettingsPayload(payload);
            setForm(formFromPayload(payload));
            setRoutingText(routingTextOf(payload).text);
            setRoutingInherited(routingTextOf(payload).inherited);
            setDefaultRoute(defaultRouteOf(payload));
            setSettingsPhase('ready');
          } catch (cause) {
            setSettingsError(String(cause?.message ?? cause));
            setSettingsPhase('error');
          } finally { settingsInFlight = false; }
        })();
      }, [tab, settingsPhase]);

      useEffect(() => {
        if (tab !== 'sessions' || sessionsPhase !== 'idle' || sessionsInFlight) return;
        sessionsInFlight = true;
        void (async () => {
          try {
            const payload = await api(`${ROUTE}/sessions`, { headers: { accept: 'application/json' } });
            setSessionsPayload(payload);
            setSessionsPhase('ready');
          } catch (cause) {
            setSessionsError(String(cause?.message ?? cause));
            setSessionsPhase('error');
          } finally { sessionsInFlight = false; }
        })();
      }, [tab, sessionsPhase]);

      useEffect(() => {
        if (tab !== 'runs' || runsPhase !== 'idle' || runsInFlight) return;
        runsInFlight = true;
        void (async () => {
          try {
            const payload = await api(`${ROUTE}/runs?limit=20`, { headers: { accept: 'application/json' } });
            setRunsPayload(payload);
            setRunsPhase('ready');
          } catch (cause) {
            setRunsError(String(cause?.message ?? cause));
            setRunsPhase('error');
          } finally { runsInFlight = false; }
        })();
      }, [tab, runsPhase]);

      // runs tab 激活：先立即静默重拉一次，再挂 5s 定时器；切走/卸载时清理
      useEffect(() => {
        if (tab !== 'runs') return undefined;
        if (!runsInFlight) void reloadRuns(true);
        const timer = setInterval(() => { void reloadRuns(true); }, 5000);
        return () => { clearInterval(timer); };
      }, [tab]);

      // ---- 动作（失败一律落到错误行，永不抛崩页面）----
      const switchTab = (next) => {
        if (next === tab) return;
        setTab(next);
        setResetArmed(false);       // 切 tab 顺手撤销所有两步确认的武装态
        setClearSessionArmed(false);
        setCancelAllArmed(false);
      };

      const reloadSettings = async () => {
        try {
          const payload = await api(`${ROUTE}/settings`, { headers: { accept: 'application/json' } });
          setSettingsPayload(payload);
          setForm(formFromPayload(payload));
          setRoutingText(routingTextOf(payload).text);
          setRoutingInherited(routingTextOf(payload).inherited);
          setDefaultRoute(defaultRouteOf(payload));
          setSettingsPhase('ready');
          return true;
        } catch (cause) {
          setSettingsError(String(cause?.message ?? cause));
          return false;
        }
      };

      const saveSettings = async () => {
        if (settingsBusy) return;
        setSettingsBusy(true);
        setSettingsError(''); setSettingsNotice(''); setRoutingError('');
        try {
          await api(`${ROUTE}/settings`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ op: 'patch', patch: buildSettingsPatch(form) }),
          });
          await reloadSettings();                       // 成功后重拉 GET，表单回到最新 stored
          setSettingsNotice(t('saved'));
        } catch (cause) {
          setSettingsError(String(cause?.message ?? cause));
        } finally {
          setSettingsBusy(false);
        }
      };

      const saveRouting = async () => {
        if (settingsBusy) return;
        setRoutingError(''); setSettingsNotice('');
        let parsed = null;
        try { parsed = JSON.parse(routingText); } catch { /* 坏 JSON */ }
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          setRoutingError(t('routingBadJson'));       // 本地错误，不发请求
          return;
        }
        setSettingsBusy(true);
        try {
          await api(`${ROUTE}/settings`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ op: 'patch', patch: { routing: parsed } }),
          });
          await reloadSettings();
          setSettingsNotice(t('saved'));
        } catch (cause) {
          setSettingsError(String(cause?.message ?? cause));
        } finally {
          setSettingsBusy(false);
        }
      };

      const clearRouting = async () => {
        if (settingsBusy) return;
        setSettingsBusy(true);
        setSettingsError(''); setSettingsNotice(''); setRoutingError('');
        try {
          await api(`${ROUTE}/settings`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ op: 'patch', patch: { routing: null } }),
          });
          await reloadSettings();
          setSettingsNotice(t('cleared'));
        } catch (cause) {
          setSettingsError(String(cause?.message ?? cause));
        } finally {
          setSettingsBusy(false);
        }
      };

      // 默认子代理路由：三输入 → routing.default（整对象替换，带基底保住 roles/rules/fallbacks）
      const saveDefaultRoute = async () => {
        if (settingsBusy) return;
        setDefaultRouteError(''); setSettingsNotice('');
        const next = {
          ...(defaultRoute.provider.trim() !== '' ? { provider: defaultRoute.provider.trim() } : {}),
          ...(defaultRoute.model.trim() !== '' ? { model: defaultRoute.model.trim() } : {}),
          ...(defaultRoute.effort.trim() !== '' ? { reasoningEffort: defaultRoute.effort.trim() } : {}),
        };
        if (Object.keys(next).length === 0) { setDefaultRouteError(t('defaultRouteEmpty')); return; }
        setSettingsBusy(true);
        try {
          await api(`${ROUTE}/settings`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ op: 'patch', patch: { routing: { ...routingBaseOf(settingsPayload), default: next } } }),
          });
          await reloadSettings();
          setSettingsNotice(t('saved'));
        } catch (cause) {
          setSettingsError(String(cause?.message ?? cause));
        } finally {
          setSettingsBusy(false);
        }
      };

      const clearDefaultRoute = async () => {
        if (settingsBusy) return;
        setDefaultRouteError(''); setSettingsError(''); setSettingsNotice('');
        const base = routingBaseOf(settingsPayload);
        const bundle = settingsPayload?.bundle?.routing ?? {};
        const hasContent = Object.keys(base.roles).length > 0 || base.rules.length > 0
          || (base.fallbacks ?? []).length > 0;
        const bundleHasContent = Object.keys(bundle.roles ?? {}).length > 0 || (bundle.rules ?? []).length > 0
          || (bundle.fallbacks ?? []).length > 0 || Object.keys(bundle.default ?? {}).length > 0;
        setSettingsBusy(true);
        try {
          await api(`${ROUTE}/settings`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            // 基底与 bundle 都无内容 → 清掉整个 routing 覆盖更干净；否则发不带 default 的掩码
            body: JSON.stringify({ op: 'patch', patch: { routing: hasContent || bundleHasContent ? base : null } }),
          });
          await reloadSettings();
          setSettingsNotice(t('cleared'));
        } catch (cause) {
          setSettingsError(String(cause?.message ?? cause));
        } finally {
          setSettingsBusy(false);
        }
      };

      // 恢复默认：两步确认（第二次点击才发 op:clear）
      const resetDefaults = async () => {
        if (!resetArmed) { setResetArmed(true); return; }
        if (settingsBusy) return;
        setResetArmed(false);
        setSettingsBusy(true);
        setSettingsError(''); setSettingsNotice(''); setRoutingError('');
        try {
          await api(`${ROUTE}/settings`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ op: 'clear' }),
          });
          await reloadSettings();
          setSettingsNotice(t('resetDone'));
        } catch (cause) {
          setSettingsError(String(cause?.message ?? cause));
        } finally {
          setSettingsBusy(false);
        }
      };

      const retrySettings = () => { setSettingsError(''); setSettingsPhase('idle'); };

      // 会话：开关即时 set enabled；响应带全量 sessions，直接换列表
      const applySessionsResponse = (payload) => {
        setSessionsPayload({ ...(sessionsPayload ?? {}), sessions: payload?.sessions ?? [] });
      };

      const toggleSession = async (entry) => {
        if (sessionsBusy) return;
        setSessionsBusy(true);
        setSessionsError(''); setSessionsNotice('');
        try {
          const payload = await api(`${ROUTE}/sessions`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionId: entry.sessionId, op: 'set', enabled: !entry.enabled }),
          });
          applySessionsResponse(payload);
        } catch (cause) {
          setSessionsError(String(cause?.message ?? cause));
        } finally {
          setSessionsBusy(false);
        }
      };

      const openEditor = (entry) => {
        setEditId(entry.sessionId);
        setEditDraft(draftFromSession(entry));
        setClearSessionArmed(false);
        setSessionsError(''); setSessionsNotice('');
      };

      // 按 sessionId 编辑：未落盘会话给空草稿（全部继承）
      const openEditorById = () => {
        const id = editByIdInput.trim();
        if (id === '') { setSessionsError(t('editByIdMissing')); return; }
        const entry = (sessionsPayload?.sessions ?? []).find((row) => row.sessionId === id);
        setEditId(id);
        setEditDraft(draftFromSession(entry));
        setClearSessionArmed(false);
        setSessionsError(''); setSessionsNotice('');
      };

      const patchDraft = (mutate) => setEditDraft((current) => { const next = { ...current }; mutate(next); return next; });

      const saveEditor = async () => {
        if (sessionsBusy || editDraft === null || editId === '') return;
        const draft = editDraft;
        const body = { sessionId: editId, op: 'set' };
        // 只发有值的字段；waitMode/nativeGuard/fallbacks 三态发 null 清除
        const routeProvider = String(draft.routeProvider ?? '').trim();
        const routeModel = String(draft.routeModel ?? '').trim();
        if (routeProvider !== '' || routeModel !== '') {
          if (routeProvider === '' || routeModel === '') { setSessionsError(t('routeIncomplete')); return; }
          body.route = { provider: routeProvider, model: routeModel };
        }
        const effort = String(draft.effort ?? '').trim();
        if (effort !== '') body.effort = effort;
        const maxParallelText = String(draft.maxParallel ?? '').trim();
        if (maxParallelText !== '') body.maxParallel = numOrNull(maxParallelText);
        body.waitMode = draft.waitMode === '' ? null : draft.waitMode;
        body.nativeGuard = draft.nativeGuard === '' ? null : draft.nativeGuard;
        const lines = String(draft.fallbacksText ?? '').split('\n').map((line) => line.trim()).filter((line) => line !== '');
        if (lines.length === 0) body.fallbacks = null;
        else {
          const fallbacks = [];
          for (const line of lines) {
            const at = line.indexOf('::');
            const provider = at > 0 ? line.slice(0, at).trim() : '';
            const model = at > 0 ? line.slice(at + 2).trim() : '';
            if (provider === '' || model === '') { setSessionsError(t('fallbacksBadLine')); return; }
            fallbacks.push({ provider, model });
          }
          body.fallbacks = fallbacks;
        }
        setSessionsBusy(true);
        setSessionsError(''); setSessionsNotice('');
        try {
          const payload = await api(`${ROUTE}/sessions`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          });
          applySessionsResponse(payload);
          setEditId(''); setEditDraft(null); setClearSessionArmed(false);
          setSessionsNotice(t('sessionSaved'));
        } catch (cause) {
          setSessionsError(String(cause?.message ?? cause));
        } finally {
          setSessionsBusy(false);
        }
      };

      // 清除本会话：两步确认，第二次点击发 op:clear
      const clearSession = async () => {
        if (editId === '') return;
        if (!clearSessionArmed) { setClearSessionArmed(true); return; }
        if (sessionsBusy) return;
        setClearSessionArmed(false);
        setSessionsBusy(true);
        setSessionsError(''); setSessionsNotice('');
        try {
          const payload = await api(`${ROUTE}/sessions`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionId: editId, op: 'clear' }),
          });
          applySessionsResponse(payload);
          setEditId(''); setEditDraft(null);
          setSessionsNotice(t('sessionCleared'));
        } catch (cause) {
          setSessionsError(String(cause?.message ?? cause));
        } finally {
          setSessionsBusy(false);
        }
      };

      const reloadSessions = async () => {
        try {
          const payload = await api(`${ROUTE}/sessions`, { headers: { accept: 'application/json' } });
          setSessionsPayload(payload);
          setSessionsPhase('ready');
          setSessionsError('');
        } catch (cause) {
          setSessionsError(String(cause?.message ?? cause));
        }
      };

      const retrySessions = () => { setSessionsError(''); setSessionsPhase('idle'); };

      // 运行
      const reloadRuns = async (silent) => {
        try {
          const payload = await api(`${ROUTE}/runs?limit=20`, { headers: { accept: 'application/json' } });
          setRunsPayload(payload);
          setRunsPhase('ready');
          if (!silent) setRunsError('');
        } catch (cause) {
          if (!silent) setRunsError(String(cause?.message ?? cause));
        }
      };

      const openRun = (runId) => {
        setRunsError('');
        setDetail({ runId, phase: 'loading', error: '', record: null, report: '' });
        void (async () => {
          try {
            const payload = await api(`${ROUTE}/runs?runId=${encodeURIComponent(runId)}`, { headers: { accept: 'application/json' } });
            setDetail({ runId, phase: 'ready', error: '', record: payload?.record ?? null, report: payload?.report ?? '' });
          } catch (cause) {
            setDetail({ runId, phase: 'error', error: String(cause?.message ?? cause), record: null, report: '' });
          }
        })();
      };

      const cancelRun = async (runId) => {
        if (runsBusy) return;
        setRunsBusy(true);
        setRunsError(''); setRunsNotice('');
        try {
          await api(`${ROUTE}/runs`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ runId }),
          });
          setRunsNotice(t('cancelNotice'));
          await reloadRuns(true);              // 取消成功后立刻重拉列表
        } catch (cause) {
          setRunsError(String(cause?.message ?? cause));
        } finally {
          setRunsBusy(false);
        }
      };

      // 取消全部：两步确认
      const cancelAllRuns = async () => {
        if (!cancelAllArmed) { setCancelAllArmed(true); return; }
        if (runsBusy) return;
        setCancelAllArmed(false);
        setRunsBusy(true);
        setRunsError(''); setRunsNotice('');
        try {
          await api(`${ROUTE}/runs`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ runId: 'all' }),
          });
          setRunsNotice(t('cancelNotice'));
          await reloadRuns(true);
        } catch (cause) {
          setRunsError(String(cause?.message ?? cause));
        } finally {
          setRunsBusy(false);
        }
      };

      const stopPropagation = (event) => {
        if (event && typeof event.stopPropagation === 'function') event.stopPropagation();
      };

      // ---- 渲染辅助 ----
      const badge = (has) => (has ? h('span', { className: 'orch-badge' }, t('override')) : null);
      const placeholderOf = (value) => (value === undefined || value === null ? t('inheritSuffix') : `${String(value)}${t('inheritSuffix')}`);
      const patchField = (group, leaf, value) => setForm((current) => {
        const next = { ...current, defaults: { ...current.defaults }, limits: { ...current.limits } };
        if (group === 'root') next[leaf] = value;
        else next[group][leaf] = value;
        return next;
      });

      const numField = (dictKey, group, leaf) => {
        const storedValue = group === 'root' ? settingsPayload?.stored?.[leaf] : settingsPayload?.stored?.[group]?.[leaf];
        const effValue = group === 'root' ? settingsPayload?.effective?.[leaf] : settingsPayload?.effective?.[group]?.[leaf];
        const value = group === 'root' ? form[leaf] : form[group][leaf];
        return h('div', { className: 'orch-field' },
          h('label', null, t(dictKey)),
          badge(storedValue !== undefined && storedValue !== null),
          h('input', {
            type: 'number', className: 'orch-input', 'data-field': group === 'root' ? leaf : `${group}.${leaf}`,
            value, placeholder: placeholderOf(effValue),
            onChange: (event) => patchField(group, leaf, event.target.value),
          }));
      };

      const boolField = (dictKey, leaf) => {
        const storedValue = settingsPayload?.stored?.defaults?.[leaf];
        return h('div', { className: 'orch-field' },
          h('label', null, t(dictKey)),
          badge(storedValue !== undefined && storedValue !== null),
          h('select', {
            className: 'orch-select', 'data-field': `defaults.${leaf}`, value: form.defaults[leaf],
            onChange: (event) => patchField('defaults', leaf, event.target.value),
          },
            h('option', { value: '' }, t('tristateInherit')),
            h('option', { value: 'true' }, t('tristateOn')),
            h('option', { value: 'false' }, t('tristateOff'))));
      };

      const plainBtn = (labelKey, onClick, extra) => h('button', {
        type: 'button', className: `orch-btn${extra?.armed ? ' orch-btn-armed' : ''}`,
        disabled: extra?.disabled === true, onClick,
      }, t(labelKey));

      // ---- 全局配置 tab ----
      let globalTab = h('div', { className: 'orch-note' }, '…');
      if (settingsPhase === 'error') {
        globalTab = h('div', { className: 'orch-err' },
          `${t('loadFailed')}：${settingsError}`, ' ',
          h('button', { type: 'button', className: 'orch-btn', onClick: retrySettings }, t('retry')));
      } else if (settingsPhase === 'ready') {
        const storedMaxDepth = settingsPayload?.stored?.maxDepth;
        const effMaxDepth = settingsPayload?.effective?.maxDepth;
        globalTab = h(React.Fragment, null,
          settingsPayload?.storeError ? h('div', { className: 'orch-warn' }, `${t('storeErrorPrefix')}：${settingsPayload.storeError}`) : null,
          h('div', { className: 'orch-card' },
            h('div', { className: 'orch-field' },
              h('label', null, t('provider')),
              badge(settingsPayload?.stored?.provider !== undefined),
              h('input', {
                type: 'text', className: 'orch-input', 'data-field': 'provider', list: 'orch-backends',
                value: form.provider, placeholder: placeholderOf(settingsPayload?.effective?.provider),
                onChange: (event) => patchField('root', 'provider', event.target.value),
              }),
              h('datalist', { id: 'orch-backends' },
                ...(settingsPayload?.backends ?? []).map((backend) => h('option', { key: backend, value: backend })))),
            h('div', { className: 'orch-field' },
              h('label', null, t('maxDepth')),
              badge(storedMaxDepth !== undefined),
              h('select', {
                className: 'orch-select', 'data-field': 'maxDepthMode', value: form.maxDepthMode,
                onChange: (event) => patchField('root', 'maxDepthMode', event.target.value),
              },
                h('option', { value: 'inherit' }, t('depthInherit')),
                h('option', { value: 'managed' }, t('depthManaged')),
                h('option', { value: 'custom' }, t('depthCustom'))),
              form.maxDepthMode === 'custom' ? h('input', {
                type: 'number', className: 'orch-input', 'data-field': 'maxDepthValue',
                value: form.maxDepthValue,
                placeholder: typeof effMaxDepth === 'number' ? String(effMaxDepth) : '',
                onChange: (event) => patchField('root', 'maxDepthValue', event.target.value),
              }) : null,
              h('span', { className: 'orch-note' },
                `${t('currentEff')}：${effMaxDepth === undefined || effMaxDepth === null ? '—' : String(effMaxDepth)}`)),
            numField('history', 'root', 'history'),
            h('div', { className: 'orch-note' }, `${t('dataDirLabel')}：${settingsPayload?.effective?.dataDir ?? '—'}`)),
          h('div', { className: 'orch-card' },
            h('div', { className: 'orch-group-title' }, t('defaultsTitle')),
            ...NUMBER_DEFAULT_KEYS.map((leaf) => numField(leaf, 'defaults', leaf)),
            boolField('verify', 'verify'),
            boolField('synthesize', 'synthesize')),
          h('div', { className: 'orch-card' },
            h('div', { className: 'orch-group-title' }, t('limitsTitle')),
            ...LIMIT_KEYS.map((leaf) => numField(leaf, 'limits', leaf))),
          h('div', { className: 'orch-card', 'data-block': 'defaultRoute' },
            h('div', { className: 'orch-group-title' },
              t('defaultRouteTitle'), ' ',
              badge(settingsPayload?.stored?.routing?.default !== undefined && settingsPayload?.stored?.routing?.default !== null)),
            h('div', { className: 'orch-note' }, t('defaultRouteHint')),
            // 下拉选择（REQ-073）：目录来自 settings GET 的 catalog（与工作箱菜单同源、60s 缓存）。
            // 目录为空（llm 服务不可用等）时回退为文本输入，能力不丢；已存值不在目录里
            // 也会作为保留选项出现，UI 永不吞掉既有状态。
            ...(() => {
              const catalogGroups = Array.isArray(settingsPayload?.catalog?.groups) ? settingsPayload.catalog.groups : []
              const effectiveDefault = settingsPayload?.effective?.routing?.default
              if (catalogGroups.length === 0) {
                return [
                  h('div', { className: 'orch-field' },
                    h('label', null, t('defaultRouteProvider')),
                    h('input', {
                      type: 'text', className: 'orch-input', 'data-field': 'defaultRouteProvider',
                      value: defaultRoute.provider,
                      placeholder: settingsPayload?.effective?.routing?.default?.provider ?? t('defaultRouteNone'),
                      onChange: (event) => setDefaultRoute((prev) => ({ ...prev, provider: event.target.value })),
                    })),
                  h('div', { className: 'orch-field' },
                    h('label', null, t('defaultRouteModel')),
                    h('input', {
                      type: 'text', className: 'orch-input', 'data-field': 'defaultRouteModel',
                      value: defaultRoute.model,
                      placeholder: settingsPayload?.effective?.routing?.default?.model ?? t('defaultRouteNone'),
                      onChange: (event) => setDefaultRoute((prev) => ({ ...prev, model: event.target.value })),
                    })),
                  h('div', { className: 'orch-field' },
                    h('label', null, t('defaultRouteEffort')),
                    h('input', {
                      type: 'text', className: 'orch-input', 'data-field': 'defaultRouteEffort',
                      value: defaultRoute.effort,
                      placeholder: settingsPayload?.effective?.routing?.default?.reasoningEffort ?? t('defaultRouteNone'),
                      onChange: (event) => setDefaultRoute((prev) => ({ ...prev, effort: event.target.value })),
                    })),
                ]
              }
              const currentOf = (entry) => {
                if (entry === undefined || entry === null) return t('defaultRouteUnsetField')
                const parts = [String(entry.provider ?? ''), String(entry.model ?? ''), String(entry.reasoningEffort ?? '')].filter((part) => part !== '')
                return parts.length === 0 ? t('defaultRouteUnsetField') : t('defaultRouteCurrent').replace('{v}', parts.join(' / '))
              }
              const providerNone = effectiveDefault !== undefined && effectiveDefault !== null
                ? currentOf(effectiveDefault)
                : t('defaultRouteUnsetField')
              const providerOptions = catalogGroups
                .filter((group) => group && typeof group.id === 'string' && group.id !== '')
                .map((group) => ({ value: group.id, label: typeof group.name === 'string' && group.name !== '' ? group.name + '（' + group.id + '）' : group.id }))
              if (defaultRoute.provider !== '' && !providerOptions.some((option) => option.value === defaultRoute.provider)) {
                providerOptions.unshift({ value: defaultRoute.provider, label: defaultRoute.provider })
              }
              const groupOf = catalogGroups.find((group) => group?.id === defaultRoute.provider)
              const modelOptions = (Array.isArray(groupOf?.models) ? groupOf.models : [])
                .filter((model) => model && typeof model.id === 'string' && model.id !== '')
                .map((model) => ({ value: model.id, label: typeof model.name === 'string' && model.name !== '' ? model.id + ' · ' + model.name : model.id }))
              if (defaultRoute.model !== '' && !modelOptions.some((option) => option.value === defaultRoute.model)) {
                modelOptions.unshift({ value: defaultRoute.model, label: defaultRoute.model })
              }
              const effortValues = ['minimal', 'low', 'medium', 'high', 'max']
              const effortOptions = effortValues.map((value) => ({ value, label: value }))
              if (defaultRoute.effort !== '' && !effortOptions.some((option) => option.value === defaultRoute.effort)) {
                effortOptions.unshift({ value: defaultRoute.effort, label: defaultRoute.effort })
              }
              const selectOf = (field, value, noneLabel, options, onPick) => h('select', {
                className: 'orch-input', 'data-field': field, value,
                onChange: (event) => { onPick(event.target.value); },
              },
                h('option', { value: '' }, noneLabel),
                options.map((option) => h('option', { key: option.value, value: option.value }, option.label)))
              return [
                h('div', { className: 'orch-field' },
                  h('label', null, t('defaultRouteProvider')),
                  selectOf('defaultRouteProvider', defaultRoute.provider, providerNone, providerOptions, (value) => {
                    setDefaultRoute((prev) => {
                      const group = catalogGroups.find((entry) => entry?.id === value)
                      const modelKnown = (Array.isArray(group?.models) ? group.models : []).some((model) => model?.id === prev.model)
                      return { ...prev, provider: value, model: modelKnown ? prev.model : '' }
                    })
                  })),
                h('div', { className: 'orch-field' },
                  h('label', null, t('defaultRouteModel')),
                  selectOf('defaultRouteModel', defaultRoute.model, t('defaultRouteUnsetField'), modelOptions, (value) => {
                    setDefaultRoute((prev) => ({ ...prev, model: value }))
                  })),
                h('div', { className: 'orch-field' },
                  h('label', null, t('defaultRouteEffort')),
                  selectOf('defaultRouteEffort', defaultRoute.effort, t('defaultRouteUnsetField'), effortOptions, (value) => {
                    setDefaultRoute((prev) => ({ ...prev, effort: value }))
                  })),
              ]
            })(),
            defaultRouteError !== '' ? h('div', { className: 'orch-err' }, defaultRouteError) : null,
            h('div', { className: 'orch-row' },
              plainBtn('saveDefaultRoute', () => { void saveDefaultRoute(); }, { disabled: settingsBusy }),
              plainBtn('clearDefaultRoute', () => { void clearDefaultRoute(); }, { disabled: settingsBusy }))),
          h('div', { className: 'orch-card' },
            h('div', { className: 'orch-group-title' }, t('routingTitle')),
            routingInherited ? h('div', { className: 'orch-note' }, t('routingEffectiveHint')) : null,
            h('textarea', {
              className: 'orch-area', 'data-field': 'routingText', value: routingText,
              onChange: (event) => setRoutingText(event.target.value),
            }),
            routingError !== '' ? h('div', { className: 'orch-err' }, routingError) : null,
            h('div', { className: 'orch-row' },
              plainBtn('saveRouting', () => { void saveRouting(); }, { disabled: settingsBusy }),
              plainBtn('clearRouting', () => { void clearRouting(); }, { disabled: settingsBusy }))),
          h('div', { className: 'orch-row' },
            h('button', {
              type: 'button', className: 'orch-btn', disabled: settingsBusy,
              onClick: () => { void saveSettings(); },
            }, settingsBusy ? t('saving') : t('save')),
            h('button', {
              type: 'button', className: `orch-btn${resetArmed ? ' orch-btn-armed' : ''}`, disabled: settingsBusy,
              onClick: () => { void resetDefaults(); },
            }, resetArmed ? t('confirmReset') : t('reset')),
            resetArmed ? h('button', { type: 'button', className: 'orch-btn', onClick: () => setResetArmed(false) }, t('armNo')) : null),
          settingsNotice !== '' ? h('div', { className: 'orch-ok' }, settingsNotice) : null,
          settingsError !== '' ? h('div', { className: 'orch-err' }, settingsError) : null,
          h('div', { className: 'orch-note' }, t('formHint')));
      }

      // ---- 会话覆盖 tab ----
      const sessions = sessionsPayload?.sessions ?? [];
      let sessionsTab = h('div', { className: 'orch-note' }, '…');
      if (sessionsPhase === 'error') {
        sessionsTab = h('div', { className: 'orch-err' },
          `${t('loadFailed')}：${sessionsError}`, ' ',
          h('button', { type: 'button', className: 'orch-btn', onClick: retrySessions }, t('retry')));
      } else if (sessionsPhase === 'ready') {
        const editorCard = editId !== '' && editDraft !== null ? h('div', { className: 'orch-card' },
          h('div', { className: 'orch-group-title' }, `${t('editing')}：${editId}`),
          h('div', { className: 'orch-field' },
            h('label', null, t('routeProvider')),
            h('input', {
              type: 'text', className: 'orch-input', 'data-field': 'editRouteProvider',
              value: editDraft.routeProvider,
              onChange: (event) => patchDraft((draft) => { draft.routeProvider = event.target.value; }),
            }),
            h('label', null, t('routeModel')),
            h('input', {
              type: 'text', className: 'orch-input', 'data-field': 'editRouteModel',
              value: editDraft.routeModel,
              onChange: (event) => patchDraft((draft) => { draft.routeModel = event.target.value; }),
            })),
          h('div', { className: 'orch-field' },
            h('label', null, t('editEffort')),
            h('input', {
              type: 'text', className: 'orch-input', 'data-field': 'editEffort',
              value: editDraft.effort,
              onChange: (event) => patchDraft((draft) => { draft.effort = event.target.value; }),
            }),
            h('label', null, t('editMaxParallel')),
            h('input', {
              type: 'number', className: 'orch-input', 'data-field': 'editMaxParallel',
              value: editDraft.maxParallel,
              onChange: (event) => patchDraft((draft) => { draft.maxParallel = event.target.value; }),
            })),
          h('div', { className: 'orch-field' },
            h('label', null, t('editWaitMode')),
            h('select', {
              className: 'orch-select', 'data-field': 'editWaitMode', value: editDraft.waitMode,
              onChange: (event) => patchDraft((draft) => { draft.waitMode = event.target.value; }),
            },
              h('option', { value: '' }, t('inheritOpt')),
              h('option', { value: 'await' }, 'await'),
              h('option', { value: 'background' }, 'background')),
            h('label', null, t('editNativeGuard')),
            h('select', {
              className: 'orch-select', 'data-field': 'editNativeGuard', value: editDraft.nativeGuard,
              onChange: (event) => patchDraft((draft) => { draft.nativeGuard = event.target.value; }),
            },
              h('option', { value: '' }, t('inheritOpt')),
              h('option', { value: 'guard' }, 'guard'),
              h('option', { value: 'off' }, 'off'))),
          h('div', { className: 'orch-field' },
            h('label', null, t('editFallbacks')),
            h('textarea', {
              className: 'orch-area', 'data-field': 'editFallbacks', value: editDraft.fallbacksText,
              onChange: (event) => patchDraft((draft) => { draft.fallbacksText = event.target.value; }),
            })),
          h('div', { className: 'orch-note' }, t('editorHint')),
          h('div', { className: 'orch-row' },
            plainBtn('saveEditor', () => { void saveEditor(); }, { disabled: sessionsBusy }),
            h('button', {
              type: 'button', className: `orch-btn${clearSessionArmed ? ' orch-btn-armed' : ''}`, disabled: sessionsBusy,
              onClick: () => { void clearSession(); },
            }, clearSessionArmed ? t('confirmClearSession') : t('clearSession')),
            clearSessionArmed ? h('button', { type: 'button', className: 'orch-btn', onClick: () => setClearSessionArmed(false) }, t('armNo')) : null,
            plainBtn('closeEditor', () => { setEditId(''); setEditDraft(null); setClearSessionArmed(false); }))) : null;

        const table = sessions.length === 0
          ? h('div', { className: 'orch-note', style: { padding: '12px' } }, t('sessionsEmpty'))
          : h('table', { className: 'orch-table' },
            h('thead', null, h('tr', null,
              h('th', null, t('sessionId')), h('th', null, t('colEnabled')),
              h('th', null, t('colRoute')), h('th', null, t('colEffort')),
              h('th', null, t('colMaxParallel')), h('th', null, t('colWaitMode')),
              h('th', null, t('colNativeGuard')), h('th', null, t('colFallbacks')),
              h('th', null, t('colActions')))),
            h('tbody', null, ...sessions.map((entry) => h('tr', { key: entry.sessionId },
              h('td', null, entry.sessionId),
              h('td', null, h('button', {
                type: 'button', role: 'switch',
                className: `orch-sw${entry.enabled ? ' on' : ''}`,
                'aria-checked': entry.enabled ? 'true' : 'false',
                'aria-label': entry.sessionId,
                disabled: sessionsBusy,
                onClick: () => { void toggleSession(entry); },
              }, h('i'))),
              h('td', null, entry.route ? `${entry.route.provider}/${entry.route.model}` : '—'),
              h('td', null, entry.reasoningEffort ?? '—'),
              h('td', null, entry.maxParallel ?? '—'),
              h('td', null, entry.waitMode ?? '—'),
              h('td', null, entry.nativeGuard ?? '—'),
              h('td', null, entry.fallbacks ? String(entry.fallbacks.length) : '—'),
              h('td', null, h('button', { type: 'button', className: 'orch-btn', onClick: () => openEditor(entry) }, t('edit')))))));

        sessionsTab = h(React.Fragment, null,
          h('div', { className: 'orch-row' },
            h('span', { className: 'orch-note' }, t('editByIdLabel')),
            h('input', {
              type: 'text', className: 'orch-input', 'data-field': 'editByIdInput', placeholder: 'sessionId',
              value: editByIdInput,
              onChange: (event) => setEditByIdInput(event.target.value),
            }),
            plainBtn('openEditor', openEditorById),
            plainBtn('refresh', () => { void reloadSessions(); })),
          sessionsPayload?.storeError ? h('div', { className: 'orch-warn' }, `${t('storeErrorPrefix')}：${sessionsPayload.storeError}`) : null,
          editorCard,
          h('div', { className: 'orch-tablewrap' }, table),
          sessionsNotice !== '' ? h('div', { className: 'orch-ok' }, sessionsNotice) : null,
          sessionsError !== '' ? h('div', { className: 'orch-err' }, sessionsError) : null);
      }

      // ---- 运行 tab ----
      const live = runsPayload?.live ?? [];
      const finished = runsPayload?.finished ?? [];
      const journal = runsPayload?.journal ?? [];
      let runsTab = h('div', { className: 'orch-note' }, '…');
      if (runsPhase === 'error') {
        runsTab = h('div', { className: 'orch-err' },
          `${t('loadFailed')}：${runsError}`, ' ',
          h('button', { type: 'button', className: 'orch-btn', onClick: () => { setRunsError(''); setRunsPhase('idle'); } }, t('retry')));
      } else if (runsPhase === 'ready') {
        const runRow = (entry, options) => h('tr', { key: entry.id, className: 'orch-run-row', onClick: () => openRun(entry.id) },
          h('td', null, h('button', {
            type: 'button', className: 'orch-linkbtn',
            onClick: (event) => { stopPropagation(event); openRun(entry.id); },
          }, entry.id)),
          h('td', null, entry.status ?? '—'),
          h('td', null, truncText(entry.goal)),
          h('td', null, `${entry.tasksDone ?? 0}/${entry.tasksTotal ?? 0}`),
          h('td', null, formatAge(entry.ageMs)),
          options?.cancel ? h('td', null, h('button', {
            type: 'button', className: 'orch-btn', disabled: runsBusy,
            onClick: (event) => { stopPropagation(event); void cancelRun(entry.id); },
          }, t('cancel'))) : null);

        const journalRow = (entry) => h('tr', { key: entry.id, className: 'orch-run-row', onClick: () => openRun(entry.id) },
          h('td', null, h('button', {
            type: 'button', className: 'orch-linkbtn',
            onClick: (event) => { stopPropagation(event); openRun(entry.id); },
          }, entry.id)),
          h('td', null, entry.status ?? '—'),
          h('td', null, truncText(entry.goal)),
          h('td', null, entry.endedAt ? new Date(entry.endedAt).toLocaleString() : '—'),
          h('td', null, formatBytes(entry.bytes)));

        const detailCard = detail !== null ? h('div', { className: 'orch-card' },
          h('div', { className: 'orch-row' },
            h('span', { className: 'orch-group-title' }, `${t('detailTitle')}：${detail.runId}`),
            plainBtn('refreshDetail', () => openRun(detail.runId)),
            plainBtn('closeDetail', () => setDetail(null))),
          detail.phase === 'loading' ? h('div', { className: 'orch-note' }, '…')
            : detail.phase === 'error' ? h('div', { className: 'orch-err' }, `${t('loadFailed')}：${detail.error}`)
            : h('pre', { className: 'orch-pre' }, `status: ${detail.record?.status ?? '—'}\n\n${detail.report ?? ''}`)) : null;

        runsTab = h(React.Fragment, null,
          h('div', { className: 'orch-row' },
            plainBtn('refresh', () => { void reloadRuns(false); }),
            h('span', { className: 'orch-note' }, t('autoNote')),
            runsNotice !== '' ? h('span', { className: 'orch-ok' }, runsNotice) : null),
          h('div', { className: 'orch-note' },
            `${t('dataDirLabel')}：${runsPayload?.dataDir ?? '—'} · ${t('historyKept')} ${runsPayload?.historyLimit ?? '—'}`),
          h('div', { className: 'orch-run-head orch-row' },
            h('span', { className: 'orch-group-title' }, t('liveTitle')),
            h('button', {
              type: 'button', className: `orch-btn${cancelAllArmed ? ' orch-btn-armed' : ''}`,
              disabled: runsBusy || live.length === 0,
              onClick: () => { void cancelAllRuns(); },
            }, cancelAllArmed ? t('confirmCancelAll') : t('cancelAll')),
            cancelAllArmed ? h('button', { type: 'button', className: 'orch-btn', onClick: () => setCancelAllArmed(false) }, t('armNo')) : null),
          live.length === 0 ? h('div', { className: 'orch-tablewrap' }, h('div', { className: 'orch-note', style: { padding: '12px' } }, t('runsEmptyLive')))
            : h('div', { className: 'orch-tablewrap' }, h('table', { className: 'orch-table' },
              h('thead', null, h('tr', null,
                h('th', null, 'id'), h('th', null, t('colStatus')), h('th', null, t('colGoal')),
                h('th', null, t('colProgress')), h('th', null, t('colAge')), h('th', null, t('colActions')))),
              h('tbody', null, ...live.map((entry) => runRow(entry, { cancel: true }))))),
          h('div', { className: 'orch-group-title' }, t('finishedTitle')),
          finished.length === 0 ? h('div', { className: 'orch-tablewrap' }, h('div', { className: 'orch-note', style: { padding: '12px' } }, t('runsEmptyFinished')))
            : h('div', { className: 'orch-tablewrap' }, h('table', { className: 'orch-table' },
              h('thead', null, h('tr', null,
                h('th', null, 'id'), h('th', null, t('colStatus')), h('th', null, t('colGoal')),
                h('th', null, t('colProgress')), h('th', null, t('colAge')))),
              h('tbody', null, ...finished.map((entry) => runRow(entry, {}))))),
          h('div', { className: 'orch-group-title' }, t('journalTitle')),
          journal.length === 0 ? h('div', { className: 'orch-tablewrap' }, h('div', { className: 'orch-note', style: { padding: '12px' } }, t('runsEmptyJournal')))
            : h('div', { className: 'orch-tablewrap' }, h('table', { className: 'orch-table' },
              h('thead', null, h('tr', null,
                h('th', null, 'id'), h('th', null, t('colStatus')), h('th', null, t('colGoal')),
                h('th', null, t('colEnded')), h('th', null, t('colBytes')))),
              h('tbody', null, ...journal.map((entry) => journalRow(entry))))),
          detailCard,
          runsError !== '' ? h('div', { className: 'orch-err' }, runsError) : null);
      }

      return h(React.Fragment, null,
        h('style', { key: 'orch-style' }, CSS),
        h('div', { className: 'orch-page' },
          h('div', { className: 'orch-title' }, t('title')),
          h('div', { className: 'orch-desc' }, t('desc')),
          h('div', { className: 'orch-tabs' },
            h('button', { type: 'button', 'data-tab': 'global', className: `orch-tab${tab === 'global' ? ' orch-tab-on' : ''}`, onClick: () => switchTab('global') }, t('tabGlobal')),
            h('button', { type: 'button', 'data-tab': 'sessions', className: `orch-tab${tab === 'sessions' ? ' orch-tab-on' : ''}`, onClick: () => switchTab('sessions') }, t('tabSessions')),
            h('button', { type: 'button', 'data-tab': 'runs', className: `orch-tab${tab === 'runs' ? ' orch-tab-on' : ''}`, onClick: () => switchTab('runs') }, t('tabRuns'))),
          tab === 'global' ? globalTab : tab === 'sessions' ? sessionsTab : runsTab));
    }

    let pluginCtx = null;

    // locale 判定照 autoupdate：'' 或 zh* → 中文，其余英文
    function sectionLabel(ctx) {
      try {
        const locale = typeof ctx.get === 'function' ? ctx.get('locale') : undefined;
        if (locale !== undefined) {
          const active = String(locale.getLocale().active || '');
          if (active !== '' && !/^zh/i.test(active)) return EN.section;
        }
      } catch { /* 用中文 */ }
      return ZH.section;
    }

    function apply(ctx) {
      pluginCtx = ctx;
      ctx.slots.inject('settings.section', () => ctx.slots.register(
        { name: 'settings.section', id: 'orchestrator', order: 48, label: () => sectionLabel(ctx) },
        () => h(OrchestratorSettingsPage, { ctx: pluginCtx }),
      ));
    }

    const exports = { inject: ['slots'], apply };
    return exports;
  },
});
