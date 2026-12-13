/**
 * dsh-memory-hub —— 浏览器半边：右侧边栏「记忆中枢」标签页。
 *
 * 注册路径（照 documentpreview 的公开注册面，不碰 sidebar 内部状态）：
 *   ① tab 类型 → ctx.sidebarRightTabs.register（page 类型，无地址，guide 入口）；
 *   ② tab 本体 → keyed 座位 sidebar.right.pane.tab（key = 类型 id）。
 *
 * 面板四个分页：
 *   待裁定：pending 条目 + 疑似矛盾对（取代/并存/合并/作废，裁定权全在人）；
 *   生效中：active 条目（每轮重放的正是这些）；
 *   全部需求：完整账本（append-only，可全文看）；
 *   历史裁定：adjudications 留痕。
 *
 * 网络：同源 fetch（host 半边 /dsh-memory-hub/state|entry|adjudicate）。
 * host 行没生效时路由 404，这里给人话提示，不把 404 糊在面板上。
 *
 * 语言：自带 zh/en 词典（按 document.documentElement.lang 取），不依赖 locale
 * 服务——少一个可选依赖，UI 就少一块会整体消失的面。
 *
 * 降级：若 keyed 座位注册契约不符（当前版本 slots 运行时不接受），自动回退到
 * 侧栏底部按钮 + 全屏浮层，同一套面板组件。
 *
 * @module dsh-memory-hub/client
 */

window.__ModuleLoader__.load({
  id: 'dsh-memory-hub',
  factory: function (require) {
    var React = require('react');
    var h = React.createElement;
    var ReactDOM = null;
    try { ReactDOM = require('react-dom'); } catch (e) { ReactDOM = null; }

    var NS = 'dsh-memory-hub';
    var STATE_PATH = '/dsh-memory-hub/state';
    var ENTRY_PATH = '/dsh-memory-hub/entry';
    var ADJUDICATE_PATH = '/dsh-memory-hub/adjudicate';
    var CWD_STORAGE_KEY = 'dsh.memoryHub.cwd.v1';

    // ── 词典（zh 为键集来源；en 覆盖同一批键）────────────────────────────
    var ZH = {
      'tab.title': '记忆中枢',
      'guide.title': '记忆中枢',
      'guide.desc': '资源台账与需求台账：重放治遗忘，裁定在人',
      'loading': '正在读台账…',
      'noRoutes': 'host 半边还没生效（/dsh-memory-hub/state 不可达）。新装插件需重启 DSH 后生效。',
      'error.load': '读台账失败',
      'error.save': '保存失败',
      'empty': '这个工作区还没有任何条目。在下面登记第一条。',
      'noLedger': '该工作区还没有台账：登记第一条时自动建账。',
      'workspaces': '工作区',
      'tab.pending': '待裁定',
      'tab.active': '生效中',
      'tab.all': '全部需求',
      'tab.history': '历史裁定',
      'conflict.title': '疑似矛盾（不影响就攒着，影响就让智能体当面问）',
      'conflict.supersedeA': '用 A 顶替 B',
      'conflict.supersedeB': '用 B 顶替 A',
      'conflict.coexist': '并存（分场景都真）',
      'conflict.merge': '合并成一条',
      'conflict.retireAll': '全部作废',
      'conflict.mergePrompt': '合并后的内容：',
      'conflict.empty': '没有待裁定的矛盾。',
      'btn.confirm': '批准生效',
      'btn.edit': '编辑',
      'btn.retire': '移出重放',
      'btn.revive': '放回重放',
      'btn.save': '保存',
      'btn.cancel': '取消',
      'btn.add': '登记',
      'btn.refresh': '刷新',
      'form.title': '登记新条目',
      'form.kind': '类型',
      'form.kind.requirement': '用户需求',
      'form.kind.resource': '资源',
      'form.scope': '作用域',
      'form.scope.workspace': '长期（本工作区）',
      'form.scope.session': '仅本会话',
      'form.text': '内容（需求尽量引用原话；资源写"是什么+什么时候用+文档路径"）',
      'form.summary': '一句话归纳（可选）',
      'form.trigger': '适用场景（可选）',
      'form.textRequired': '内容不能为空',
      'status.pending': '待确认',
      'status.active': '生效中',
      'status.superseded': '已顶替',
      'status.merged': '已合并',
      'status.retired': '已作废',
      'kind.requirement': '需求',
      'kind.resource': '资源',
      'scope.workspace': '长期',
      'scope.session': '会话',
      'meta.pendingNote': '模型捕获的工作区级需求：批准后才会进入每轮重放。',
      'history.empty': '还没有裁定记录。',
      'history.by': '裁定人',
      'saved': '已保存',
      'entryCount': '{n} 条',
    };
    var EN = {
      'tab.title': 'Memory Hub',
      'guide.title': 'Memory Hub',
      'guide.desc': 'Resource & requirement ledger: replay beats forgetting, humans adjudicate',
      'loading': 'Loading ledger…',
      'noRoutes': 'Host half not active (/dsh-memory-hub/state unreachable). Restart DSH after installing.',
      'error.load': 'Failed to load ledger',
      'error.save': 'Save failed',
      'empty': 'No entries yet for this workspace. Register the first one below.',
      'noLedger': 'No ledger for this workspace yet: the first entry creates it.',
      'workspaces': 'Workspace',
      'tab.pending': 'Pending',
      'tab.active': 'Active',
      'tab.all': 'All entries',
      'tab.history': 'Adjudications',
      'conflict.title': 'Suspected conflicts (batch them, or let the agent ask when they matter)',
      'conflict.supersedeA': 'A supersedes B',
      'conflict.supersedeB': 'B supersedes A',
      'conflict.coexist': 'Coexist (both true)',
      'conflict.merge': 'Merge into one',
      'conflict.retireAll': 'Retire both',
      'conflict.mergePrompt': 'Merged text:',
      'conflict.empty': 'No pending conflicts.',
      'btn.confirm': 'Approve',
      'btn.edit': 'Edit',
      'btn.retire': 'Retire',
      'btn.revive': 'Reactivate',
      'btn.save': 'Save',
      'btn.cancel': 'Cancel',
      'btn.add': 'Register',
      'btn.refresh': 'Refresh',
      'form.title': 'Register an entry',
      'form.kind': 'Kind',
      'form.kind.requirement': 'User requirement',
      'form.kind.resource': 'Resource',
      'form.scope': 'Scope',
      'form.scope.workspace': 'Workspace (standing)',
      'form.scope.session': 'This session only',
      'form.text': 'Text (quote the user for requirements; for resources: what it is + when to use + doc path)',
      'form.summary': 'One-line summary (optional)',
      'form.trigger': 'Applies to (optional)',
      'form.textRequired': 'Text cannot be empty',
      'status.pending': 'pending',
      'status.active': 'active',
      'status.superseded': 'superseded',
      'status.merged': 'merged',
      'status.retired': 'retired',
      'kind.requirement': 'req',
      'kind.resource': 'res',
      'scope.workspace': 'standing',
      'scope.session': 'session',
      'meta.pendingNote': 'Workspace-scope entry captured by the model: it replays only after approval.',
      'history.empty': 'No adjudications yet.',
      'history.by': 'by',
      'saved': 'Saved',
      'entryCount': '{n} entries',
    };

    var LANG = (function () {
      try {
        var tag = document.documentElement.lang || '';
        return /^en/i.test(tag) ? EN : ZH;
      } catch (e) { return ZH; }
    })();

    function t(key, params) {
      var text = LANG[key] ?? ZH[key] ?? key;
      if (params) {
        Object.keys(params).forEach(function (name) {
          text = text.split('{' + name + '}').join(String(params[name]));
        });
      }
      return text;
    }

    // ── 网络 ───────────────────────────────────────────────────────────
    function api(path, body) {
      var init = body === undefined
        ? { headers: { accept: 'application/json' } }
        : {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify(body),
          };
      return fetch(path, init).then(function (res) {
        if (res.status === 404) {
          var err = new Error('no-routes');
          err.noRoutes = true;
          throw err;
        }
        if (!res.ok) {
          return res.json().catch(function () { return {}; }).then(function (data) {
            throw new Error(data.error || ('HTTP ' + res.status));
          });
        }
        return res.json();
      });
    }

    function fetchState(cwd) {
      var query = cwd ? ('?cwd=' + encodeURIComponent(cwd)) : '';
      return api(STATE_PATH + query);
    }

    // ── 面板本体 ───────────────────────────────────────────────────────
    function MemoryHubBody(props) {
      var cwdState = React.useState(function () {
        try { return window.localStorage.getItem(CWD_STORAGE_KEY) || ''; } catch (e) { return ''; }
      });
      var cwd = cwdState[0];
      var setCwd = function (value) {
        try { window.localStorage.setItem(CWD_STORAGE_KEY, value); } catch (e) { /* 私密模式 */ }
        cwdState[1](value);
      };

      var dataState = React.useState(null);
      var data = dataState[0];
      var setData = dataState[1];
      var errorState = React.useState(null);
      var busyState = React.useState(false);

      var viewState = React.useState('pending');
      var view = viewState[0];
      var setView = viewState[1];
      var editState = React.useState(null);
      var editing = editState[0];
      var setEditing = editState[1];
      var flashState = React.useState('');
      var formState = React.useState({ kind: 'requirement', scope: 'workspace', text: '', summary: '', trigger: '' });
      var form = formState[0];
      var setForm = function (patch) {
        formState[1](Object.assign({}, form, patch));
      };
      var mergeState = React.useState(null);
      var merging = mergeState[0];
      var setMerging = mergeState[1];
      // 编辑/合并的草稿全部上提到这里：hEntry/hConflict 是普通函数（非组件），
      // 内部不许有 hook——否则视图切换会改变 hook 数量，React 直接崩。
      var draftsState = React.useState({});
      var drafts = draftsState[0];
      var seedDraft = function (id, entry) {
        draftsState[1](function (prev) {
          if (prev[id]) return prev;
          var next = Object.assign({}, prev);
          next[id] = { text: entry.text, summary: entry.summary || '', trigger: entry.trigger || '' };
          return next;
        });
      };
      var setDraft = function (id, patch) {
        draftsState[1](function (prev) {
          var next = Object.assign({}, prev);
          next[id] = Object.assign({}, next[id] || {}, patch);
          return next;
        });
      };
      var mergeTextsState = React.useState({});
      var mergeTexts = mergeTextsState[0];
      var setMergeText = function (key, value) {
        mergeTextsState[1](function (prev) {
          var next = Object.assign({}, prev);
          next[key] = value;
          return next;
        });
      };

      var load = React.useCallback(function (target) {
        errorState[1](null);
        return fetchState(target || undefined).then(function (payload) {
          setData(payload);
          // 没有记忆路径时默认挑第一个已知工作区。
          if (!(target || undefined) && (!cwd) && payload && Array.isArray(payload.workspaces) && payload.workspaces.length > 0) {
            setCwd(payload.workspaces[0].path || '');
          }
        }).catch(function (err) {
          errorState[1](err);
        });
      }, [cwd]);

      React.useEffect(function () { load(cwd); }, [cwd]);

      var current = (data && data.current) || { exists: false };
      var entries = current.exists && Array.isArray(current.entries) ? current.entries : [];
      var adjudications = current.exists && Array.isArray(current.adjudications) ? current.adjudications : [];
      var conflicts = current.exists && Array.isArray(current.conflicts) ? current.conflicts : [];

      var entryById = function (id) {
        for (var i = 0; i < entries.length; i += 1) if (entries[i].id === id) return entries[i];
        return null;
      };

      var post = function (path, body) {
        busyState[1](true);
        flashState[1]('');
        return api(path, Object.assign({ cwd: cwd || undefined }, body)).then(function (payload) {
          if (payload && payload.current) setData(function (prev) {
            return prev && Object.assign({}, prev, { current: payload.current });
          } || payload);
          else load(cwd);
          if (payload && payload.entry) flashState[1](t('saved'));
          return payload;
        }).catch(function (err) {
          errorState[1](err);
          return null;
        }).finally(function () { busyState[1](false); });
      };

      var adjudicate = function (decision) {
        return post(ADJUDICATE_PATH, decision).then(function (payload) {
          if (payload) load(cwd);
          return payload;
        });
      };

      var saveEntry = function (entry, patch) {
        return post(ENTRY_PATH, Object.assign({ id: entry.id }, patch));
      };

      var addEntry = function () {
        if (!form.text.trim()) { flashState[1](t('form.textRequired')); return; }
        post(ENTRY_PATH, {
          kind: form.kind,
          scope: form.scope,
          text: form.text,
          summary: form.summary || undefined,
          trigger: form.trigger || undefined,
        }).then(function (payload) {
          if (payload) {
            formState[1]({ kind: form.kind, scope: form.scope, text: '', summary: '', trigger: '' });
          }
        });
      };

      // ── 渲染 ─────────────────────────────────────────────────────────
      var pendingEntries = entries.filter(function (e) { return e.status === 'pending'; });
      var activeEntries = entries.filter(function (e) { return e.status === 'active'; });

      var tabs = [
        ['pending', t('tab.pending') + (pendingEntries.length + conflicts.length > 0 ? ' · ' + (pendingEntries.length + conflicts.length) : '')],
        ['active', t('tab.active') + (activeEntries.length > 0 ? ' · ' + activeEntries.length : '')],
        ['all', t('tab.all') + (entries.length > 0 ? ' · ' + entries.length : '')],
        ['history', t('tab.history')],
      ];

      var header = h('div', { className: 'dsmh-head' },
        h('div', { className: 'dsmh-title' }, t('tab.title')),
        h('select', {
          className: 'dsmh-select',
          value: cwd,
          onChange: function (event) { setCwd(event.target.value); },
        }, ((data && data.workspaces) || []).map(function (w, index) {
          return h('option', { key: w.path + ':' + index, value: w.path }, w.title || w.path || '(未命名)');
        })),
        h('button', {
          type: 'button',
          className: 'dsmh-btn',
          onClick: function () { load(cwd); },
        }, '↻'),
      );

      var tabBar = h('div', { className: 'dsmh-tabs' }, tabs.map(function (pair) {
        return h('button', {
          key: pair[0],
          type: 'button',
          className: 'dsmh-tab' + (view === pair[0] ? ' dsmh-tab-on' : ''),
          onClick: function () { setView(pair[0]); },
        }, pair[1]);
      }));

      var flash = flashState[0]
        ? h('div', { className: 'dsmh-flash' }, flashState[0])
        : null;

      var body;
      if (errorState[0]) {
        body = h('div', { className: 'dsmh-note' },
          errorState[0].noRoutes ? t('noRoutes') : (t('error.load') + '：' + (errorState[0].message || '')));
      } else if (data === null) {
        body = h('div', { className: 'dsmh-note' }, t('loading'));
      } else if (view === 'pending') {
        body = h('div', null,
          conflicts.length > 0
            ? h('div', { className: 'dsmh-block' },
                h('div', { className: 'dsmh-blocktitle' }, t('conflict.title')),
                conflicts.map(function (pair) {
                  return hConflict(pair, entryById, adjudicate, merging, setMerging, busyState[0], mergeTexts, setMergeText);
                }))
            : h('div', { className: 'dsmh-note' }, t('conflict.empty')),
          pendingEntries.length > 0
            ? pendingEntries.map(function (e) { return hEntry(e, saveEntry, adjudicate, editing, setEditing, busyState[0], drafts, seedDraft, setDraft); })
            : (conflicts.length === 0 ? h('div', { className: 'dsmh-note' }, current.exists ? t('empty') : t('noLedger')) : null),
        );
      } else if (view === 'active') {
        body = activeEntries.length > 0
          ? activeEntries.map(function (e) { return hEntry(e, saveEntry, adjudicate, editing, setEditing, busyState[0], drafts, seedDraft, setDraft); })
          : h('div', { className: 'dsmh-note' }, current.exists ? t('empty') : t('noLedger'));
      } else if (view === 'all') {
        body = entries.length > 0
          ? entries.map(function (e) { return hEntry(e, saveEntry, adjudicate, editing, setEditing, busyState[0], drafts, seedDraft, setDraft); })
          : h('div', { className: 'dsmh-note' }, current.exists ? t('empty') : t('noLedger'));
      } else {
        body = adjudications.length > 0
          ? adjudications.slice().reverse().map(function (record, index) {
              return h('div', { key: record.at + ':' + index, className: 'dsmh-row dsmh-row-plain' },
                h('div', { className: 'dsmh-meta' },
                  `${record.at ? record.at.slice(0, 16).replace('T', ' ') : ''} · ${t('history.by')} ${record.by || '?'} · ${record.action} → ${(record.ids || []).join(', ')}`),
                record.note ? h('div', { className: 'dsmh-text' }, record.note) : null,
              );
            })
          : h('div', { className: 'dsmh-note' }, t('history.empty'));
      }

      var addForm = h('div', { className: 'dsmh-block dsmh-addform' },
        h('div', { className: 'dsmh-blocktitle' }, t('form.title')),
        h('div', { className: 'dsmh-formrow' },
          h('label', null,
            t('form.kind'),
            h('select', {
              value: form.kind,
              onChange: function (event) { setForm({ kind: event.target.value }); },
            },
              h('option', { value: 'requirement' }, t('form.kind.requirement')),
              h('option', { value: 'resource' }, t('form.kind.resource')))),
          h('label', null,
            t('form.scope'),
            h('select', {
              value: form.scope,
              onChange: function (event) { setForm({ scope: event.target.value }); },
            },
              h('option', { value: 'workspace' }, t('form.scope.workspace')),
              h('option', { value: 'session' }, t('form.scope.session')))),
        ),
        h('textarea', {
          className: 'dsmh-input',
          rows: 2,
          placeholder: t('form.text'),
          value: form.text,
          onChange: function (event) { setForm({ text: event.target.value }); },
        }),
        h('input', {
          className: 'dsmh-input',
          type: 'text',
          placeholder: t('form.summary'),
          value: form.summary,
          onChange: function (event) { setForm({ summary: event.target.value }); },
        }),
        h('input', {
          className: 'dsmh-input',
          type: 'text',
          placeholder: t('form.trigger'),
          value: form.trigger,
          onChange: function (event) { setForm({ trigger: event.target.value }); },
        }),
        h('button', {
          type: 'button',
          className: 'dsmh-btn dsmh-btn-primary',
          disabled: busyState[0],
          onClick: addEntry,
        }, t('btn.add')),
      );

      return h('div', { className: 'dsmh-root' }, header, flash, tabBar, body, addForm);
    }

    /** 一条台账记录（普通函数，内部无 hook；草稿从父组件传入）。 */
    function hEntry(entry, saveEntry, adjudicate, editing, setEditing, busy, drafts, seedDraft, setDraft) {
      var isEditing = editing === entry.id;
      var editValue = drafts[entry.id] || { text: entry.text, summary: entry.summary || '', trigger: entry.trigger || '' };

      var buttons = [];
      if (entry.status === 'pending') {
        buttons.push(h('button', {
          type: 'button', className: 'dsmh-btn dsmh-btn-primary', disabled: busy,
          onClick: function () { adjudicate({ action: 'confirm', id: entry.id }); },
        }, t('btn.confirm')));
      }
      if (entry.status === 'active' || entry.status === 'pending') {
        buttons.push(h('button', {
          type: 'button', className: 'dsmh-btn', disabled: busy,
          onClick: function () { adjudicate({ action: 'retire', ids: [entry.id] }); },
        }, t('btn.retire')));
      } else {
        buttons.push(h('button', {
          type: 'button', className: 'dsmh-btn', disabled: busy,
          onClick: function () { adjudicate({ action: 'coexist', ids: [entry.id] }); },
        }, t('btn.revive')));
      }
      buttons.push(h('button', {
        type: 'button', className: 'dsmh-btn',
        onClick: function () {
          if (isEditing) { setEditing(null); return; }
          seedDraft(entry.id, entry);
          setEditing(entry.id);
        },
      }, isEditing ? t('btn.cancel') : t('btn.edit')));

      return h('div', { key: entry.id, className: 'dsmh-row' + (entry.status !== 'active' && entry.status !== 'pending' ? ' dsmh-row-dim' : '') },
        h('div', { className: 'dsmh-meta' },
          `${entry.id} · ${t('kind.' + entry.kind)} · ${t('scope.' + entry.scope)} · ${t('status.' + entry.status)} · ${entry.ageText || ''}`),
        isEditing
          ? h('div', { className: 'dsmh-editform' },
              h('textarea', {
                className: 'dsmh-input', rows: 3, value: editValue.text,
                onChange: function (event) { setDraft(entry.id, { text: event.target.value }); },
              }),
              h('input', {
                className: 'dsmh-input', type: 'text', placeholder: t('form.summary'), value: editValue.summary,
                onChange: function (event) { setDraft(entry.id, { summary: event.target.value }); },
              }),
              h('input', {
                className: 'dsmh-input', type: 'text', placeholder: t('form.trigger'), value: editValue.trigger,
                onChange: function (event) { setDraft(entry.id, { trigger: event.target.value }); },
              }),
              h('div', { className: 'dsmh-btnrow' },
                h('button', {
                  type: 'button', className: 'dsmh-btn dsmh-btn-primary', disabled: busy,
                  onClick: function () {
                    saveEntry(entry, {
                      text: editValue.text,
                      summary: editValue.summary || undefined,
                      trigger: editValue.trigger || undefined,
                    }).then(function (ok) { if (ok) setEditing(null); });
                  },
                }, t('btn.save')),
                h('button', {
                  type: 'button', className: 'dsmh-btn',
                  onClick: function () { setEditing(null); },
                }, t('btn.cancel'))))
          : h('div', { className: 'dsmh-text' }, entry.text),
        !isEditing && entry.summary && entry.summary !== entry.text
          ? h('div', { className: 'dsmh-summary' }, entry.summary)
          : null,
        !isEditing && entry.trigger
          ? h('div', { className: 'dsmh-summary' }, '▸ ' + entry.trigger)
          : null,
        entry.status === 'pending'
          ? h('div', { className: 'dsmh-note-inline' }, t('meta.pendingNote'))
          : null,
        h('div', { className: 'dsmh-btnrow' }, buttons),
      );
    }

    /** 一对疑似矛盾 + 裁定按钮（普通函数，内部无 hook）。 */
    function hConflict(pair, entryById, adjudicate, merging, setMerging, busy, mergeTexts, setMergeText) {
      var a = entryById(pair[0]);
      var b = entryById(pair[1]);
      if (a === null || b === null) return null;
      var key = pair[0] + '~' + pair[1];
      var text = mergeTexts[key] || '';

      var card = function (entry, label) {
        return h('div', { className: 'dsmh-conflict-card' },
          h('div', { className: 'dsmh-meta' }, `${label}（${entry.id}）`),
          h('div', { className: 'dsmh-text' }, entry.text),
        );
      };

      return h('div', { key: key, className: 'dsmh-conflict' },
        card(a, 'A'),
        card(b, 'B'),
        h('div', { className: 'dsmh-btnrow' },
          h('button', {
            type: 'button', className: 'dsmh-btn', disabled: busy,
            onClick: function () { adjudicate({ action: 'supersede', winner: a.id, losers: [b.id] }); },
          }, t('conflict.supersedeA')),
          h('button', {
            type: 'button', className: 'dsmh-btn', disabled: busy,
            onClick: function () { adjudicate({ action: 'supersede', winner: b.id, losers: [a.id] }); },
          }, t('conflict.supersedeB')),
          h('button', {
            type: 'button', className: 'dsmh-btn', disabled: busy,
            onClick: function () { adjudicate({ action: 'coexist', ids: [a.id, b.id] }); },
          }, t('conflict.coexist')),
          h('button', {
            type: 'button', className: 'dsmh-btn', disabled: busy,
            onClick: function () { adjudicate({ action: 'retire', ids: [a.id, b.id] }); },
          }, t('conflict.retireAll')),
          h('button', {
            type: 'button', className: 'dsmh-btn',
            onClick: function () { setMerging(merging === key ? null : key); },
          }, t('conflict.merge'))),
        merging === key
          ? h('div', { className: 'dsmh-editform' },
              h('div', { className: 'dsmh-summary' }, t('conflict.mergePrompt')),
              h('textarea', {
                className: 'dsmh-input', rows: 3, value: text,
                onChange: function (event) { setMergeText(key, event.target.value); },
              }),
              h('button', {
                type: 'button', className: 'dsmh-btn dsmh-btn-primary', disabled: busy || !text.trim(),
                onClick: function () {
                  adjudicate({ action: 'merge', ids: [a.id, b.id], text: text }).then(function (ok) {
                    if (ok) { setMerging(null); setMergeText(key, ''); }
                  });
                },
              }, t('btn.save())))
          : null,
      );
    }

    // ── 样式（作用域类名 dsmh-*，主题变量带兜底）──────────────────────────
    function injectStyles() {
      if (typeof document === 'undefined') return;
      if (document.getElementById('dsh-memory-hub-style')) return;
      var style = document.createElement('style');
      style.id = 'dsh-memory-hub-style';
      style.textContent = [
        '.dsmh-root{display:flex;flex-direction:column;gap:8px;padding:12px;height:100%;overflow:auto;font-size:12.5px;color:var(--dsw-alias-fg-default,#ddd);background:var(--dsw-alias-bg-default,#1e1e1e)}',
        '.dsmh-head{display:flex;align-items:center;gap:8px}',
        '.dsmh-title{font-weight:600;font-size:13px;white-space:nowrap}',
        '.dsmh-select{flex:1;min-width:0;font-size:12px;padding:2px 4px;border-radius:6px;border:1px solid var(--dsw-alias-border-default,#444);background:var(--dsw-alias-bg-element,#2a2a2a);color:inherit}',
        '.dsmh-tabs{display:flex;gap:4px;flex-wrap:wrap}',
        '.dsmh-tab{font-size:12px;padding:3px 10px;border-radius:999px;border:1px solid var(--dsw-alias-border-default,#444);background:transparent;color:inherit;cursor:pointer}',
        '.dsmh-tab-on{background:var(--dsw-alias-accent-default,#3b82f6);border-color:transparent;color:#fff}',
        '.dsmh-block{display:flex;flex-direction:column;gap:6px;padding:8px;border-radius:8px;border:1px dashed var(--dsw-alias-border-default,#555)}',
        '.dsmh-blocktitle{font-size:12px;opacity:.8}',
        '.dsmh-row{display:flex;flex-direction:column;gap:4px;padding:8px;border-radius:8px;background:var(--dsw-alias-bg-element,#252525);border:1px solid var(--dsw-alias-border-default,#333)}',
        '.dsmh-row-plain{background:transparent;border:none;padding:2px 8px}',
        '.dsmh-row-dim{opacity:.55}',
        '.dsmh-meta{font-size:11px;opacity:.65}',
        '.dsmh-text{white-space:pre-wrap;word-break:break-word;line-height:1.45}',
        '.dsmh-summary{font-size:12px;opacity:.75}',
        '.dsmh-note{opacity:.6;padding:4px 2px;line-height:1.5}',
        '.dsmh-note-inline{font-size:11px;opacity:.55}',
        '.dsmh-btnrow{display:flex;gap:6px;flex-wrap:wrap}',
        '.dsmh-btn{font-size:12px;padding:3px 10px;border-radius:6px;border:1px solid var(--dsw-alias-border-default,#555);background:var(--dsw-alias-bg-element,#2f2f2f);color:inherit;cursor:pointer}',
        '.dsmh-btn:hover{filter:brightness(1.2)}',
        '.dsmh-btn:disabled{opacity:.5;cursor:default}',
        '.dsmh-btn-primary{background:var(--dsw-alias-accent-default,#3b82f6);border-color:transparent;color:#fff}',
        '.dsmh-input{font-size:12px;padding:4px 6px;border-radius:6px;border:1px solid var(--dsw-alias-border-default,#444);background:var(--dsw-alias-bg-element,#1b1b1b);color:inherit;width:100%;box-sizing:border-box}',
        '.dsmh-formrow{display:flex;gap:12px;flex-wrap:wrap;font-size:12px}',
        '.dsmh-formrow label{display:flex;gap:4px;align-items:center}',
        '.dsmh-editform{display:flex;flex-direction:column;gap:6px}',
        '.dsmh-conflict{display:flex;flex-direction:column;gap:6px;padding:8px;border-radius:8px;border:1px solid var(--dsw-alias-warning,#b8860b);background:rgba(184,134,11,.06)}',
        '.dsmh-conflict-card{padding:6px;border-radius:6px;background:var(--dsw-alias-bg-element,#252525)}',
        '.dsmh-addform{margin-top:auto}',
        '.dsmh-flash{font-size:12px;opacity:.7}',
        '.dsmh-overlay{position:fixed;inset:0;z-index:2000;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,.45)}',
        '.dsmh-overlay-card{position:relative;width:min(680px,92vw);height:min(560px,86vh);border-radius:12px;overflow:hidden;background:var(--dsw-alias-bg-default,#1e1e1e);box-shadow:0 12px 40px rgba(0,0,0,.5)}',
        '.dsmh-overlay-close{position:absolute;top:6px;right:8px;z-index:1}',
      ].join('\n');
      document.head.appendChild(style);
    }

    // ── 模块导出：client cordis 插件面 ───────────────────────────────────
    var module = { exports: {} };
    module.exports.inject = ['slots', 'sidebarRightTabs'];
    module.exports.__test = {
      dictionaries: { zh: ZH, en: EN },
      NS: NS,
      pickLang: function (tag) { return /^en/i.test(tag || '') ? EN : ZH; },
    };

    module.exports.apply = function apply(ctx) {
      injectStyles();

      var registered = false;

      // 主路径：右侧边栏 page 类型 tab（照 documentpreview 的公开注册面）。
      try {
        ctx.effect(function () {
          return ctx.sidebarRightTabs.register({
            id: 'dsh-memory-hub',
            kind: 'memory-hub',
            priority: 'extension',
            keepMounted: true,
            title: function () { return t('tab.title'); },
            guide: [{
              id: 'memory-hub',
              order: 60,
              title: function () { return t('guide.title'); },
              description: function () { return t('guide.desc'); },
            }],
          });
        }, 'dsh-memory-hub: tab type');

        ctx.effect(function () {
          return ctx.slots.inject('sidebar.right.pane.tab', function () {
            return ctx.slots.register(
              {
                name: 'sidebar.right.pane.tab',
                key: 'dsh-memory-hub',
                locale: NS,
                inject: function (sessionId, actions) {
                  return { hooks: (actions && actions.hooks) || {} };
                },
              },
              MemoryHubBody,
            );
          });
        }, 'dsh-memory-hub: tab body');
        registered = true;
      } catch (error) {
        try { ctx.logger?.warning?.('[dsh-memory-hub] 侧栏 tab 注册失败，回退底部按钮：' + (error && error.message)); } catch (e) { /* 非关键 */ }
      }

      // 回退路径：侧栏底部按钮 + 浮层（session-restart 同款槽位，契约最简）。
      if (registered !== true) {
        ctx.effect(function () {
          return ctx.slots.inject('sidebar.footer.action', function () {
            return ctx.slots.register(
              {
                name: 'sidebar.footer.action',
                id: 'dsh-memory-hub',
                locale: NS,
                order: 98,
              },
              MemoryFooterButton,
            );
          });
        }, 'dsh-memory-hub: footer fallback');
      }
    };

    /** 底部按钮 + 浮层面板（回退路径用）。 */
    function MemoryFooterButton() {
      var openState = React.useState(false);
      var open = openState[0];
      var setOpen = openState[1];
      var button = h('button', {
        type: 'button',
        className: 'dsmh-btn',
        title: t('tab.title'),
        onClick: function () { setOpen(!open); },
      }, '❖');

      if (!open) return button;
      var card = h('div', { className: 'dsmh-overlay-card' },
        h('div', { className: 'dsmh-overlay-close' },
          h('button', { type: 'button', className: 'dsmh-btn', onClick: function () { setOpen(false); } }, '×')),
        h(MemoryHubBody, null));
      var layer = h('div', {
        className: 'dsmh-overlay',
        onClick: function (event) { if (event.target === event.currentTarget) setOpen(false); },
      }, card);
      if (ReactDOM && typeof ReactDOM.createPortal === 'function') {
        return h(React.Fragment, null, button, ReactDOM.createPortal(layer, document.body));
      }
      return h(React.Fragment, null, button, layer);
    }

    return module.exports;
  },
});
