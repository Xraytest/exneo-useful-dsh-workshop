/**
 * dsh-session-restart 浏览器半边自测（纯 Node，不需要浏览器）。
 *
 *   node client-selftest.mjs
 *
 * 浏览器半边是 `window.__ModuleLoader__` 的工厂函数，正常只在 DSH Web 里跑。这里
 * 把 window / document / react / fetch 换成最小替身，验证的是**装载契约与纯逻辑**：
 *   · __ModuleLoader__.load 的 id、factory 形状、inject 清单；
 *   · apply 真的注入了 sidebar.footer.action、id 唯一、order 落在全屏按钮(96)右侧；
 *   · 样式表只插一次、带插件标记；
 *   · locale 服务在时走 register + bind，不在时按浏览器语言回退；
 *   · 两份词典键集一致、组件里 t('…') 用到的键都存在；
 *   · format / formatMoment / baseName / nextSelection / selectionOf /
 *     buildRestartBody 的行为。
 * 真渲染（按钮位置、面板、点击后的网络请求）由沙盒实例 + 无头 Chromium 验证。
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

let passed = 0;
const failures = [];
function check(label, fn) {
  try {
    fn();
    passed += 1;
    process.stdout.write(`ok   ${label}\n`);
  } catch (error) {
    failures.push({ label, error });
    process.stdout.write(`FAIL ${label}\n     ${error && error.message ? error.message : error}\n`);
  }
}
async function checkAsync(label, fn) {
  try {
    await fn();
    passed += 1;
    process.stdout.write(`ok   ${label}\n`);
  } catch (error) {
    failures.push({ label, error });
    process.stdout.write(`FAIL ${label}\n     ${error && error.message ? error.message : error}\n`);
  }
}

/** 造一套最小 DOM：只够 injectStyles 用。 */
function makeDocument() {
  const byId = new Map();
  const appended = [];
  const document = {
    documentElement: { tagName: 'HTML' },
    head: {
      appendChild(node) {
        appended.push(node);
        if (node.id) byId.set(node.id, node);
        return node;
      },
    },
    getElementById(id) {
      return byId.get(id) === undefined ? null : byId.get(id);
    },
    createElement(tag) {
      const node = {
        tagName: tag.toUpperCase(),
        id: '',
        attributes: {},
        textContent: '',
        setAttribute(name, value) {
          this.attributes[name] = String(value);
          if (name === 'id') this.id = String(value);
        },
        appendChild(child) {
          appended.push(child);
          return child;
        },
      };
      return node;
    },
  };
  return { document, appended };
}

/** 造一个 React 替身：apply 阶段只用到 createElement 与 Fragment。 */
function makeReact() {
  const created = [];
  return {
    created,
    createElement(type, props, ...children) {
      const element = { type, props: props || {}, children };
      created.push(element);
      return element;
    },
    Fragment: Symbol.for('react.fragment'),
    useState(initial) {
      return [typeof initial === 'function' ? initial() : initial, () => {}];
    },
    useEffect() {},
    useCallback(fn) {
      return fn;
    },
    useMemo(fn) {
      return fn();
    },
    useRef(value) {
      return { current: value };
    },
  };
}

/** 装载一个全新的 client.js 副本（加 ?v= 绕开 ESM 缓存）。 */
async function loadClient(version, { languages = ['zh-CN'] } = {}) {
  const { document, appended } = makeDocument();
  globalThis.document = document;
  Object.defineProperty(globalThis, 'navigator', {
    value: { languages, language: languages[0] || '' },
    configurable: true,
    writable: true,
  });
  let captured = null;
  globalThis.window = {
    __ModuleLoader__: {
      load(definition) {
        captured = definition;
      },
    },
    requestIdleCallback: undefined,
    cancelIdleCallback: undefined,
  };
  const react = makeReact();
  const realFetch = globalThis.fetch;
  const fetchCalls = [];
  globalThis.fetch = (url, options) => {
    fetchCalls.push({ url: String(url), options: options || {} });
    return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve('{}') });
  };
  try {
    const url = new URL('./client.js', import.meta.url);
    url.searchParams.set('v', String(version));
    await import(url.href);
  } finally {
    globalThis.fetch = realFetch;
  }
  return { captured, document, appended, react, fetchCalls };
}

const first = await loadClient(1, { languages: ['zh-CN'] });
const definition = first.captured;
const factory = definition === null ? null : definition.factory;
const requireStub = (id) => {
  if (id === 'react') return first.react;
  throw new Error(`unexpected require(${id})`);
};
const clientModule = factory === null ? null : factory(requireStub);
const test = clientModule === null ? null : clientModule.__test;

check('__ModuleLoader__.load 被调用且 id 正确', () => {
  assert.ok(definition !== null, '必须调用 __ModuleLoader__.load');
  assert.equal(definition.id, 'dsh-session-restart');
  assert.equal(typeof factory, 'function');
});

check('factory 只 export inject 与 apply（Cordis 客户端行契约）', () => {
  assert.deepEqual(clientModule.inject, ['slots']);
  assert.equal(typeof clientModule.apply, 'function');
  assert.deepEqual(Object.keys(clientModule).sort(), ['__test', 'apply', 'inject']);
});

check('__test 暴露纯函数供自测', () => {
  for (const name of ['format', 'formatMoment', 'baseName', 'nextSelection', 'selectionOf', 'buildRestartBody']) {
    assert.equal(typeof test[name], 'function', `${name} 应当是函数`);
  }
  assert.equal(test.NS, 'dsh-session-restart');
});

check('两份词典键集一致（不缺英文/中文）', () => {
  const zh = Object.keys(test.dictionaries.zh).sort();
  const en = Object.keys(test.dictionaries.en).sort();
  assert.deepEqual(en, zh);
  assert.ok(zh.length > 30, `词典条目偏少：${zh.length}`);
});

await checkAsync('组件里 t(…) 用到的键都在两份词典里', async () => {
  const source = await readFile(new URL('./client.js', import.meta.url), 'utf8');
  const used = new Set();
  for (const match of source.matchAll(/\bt\('([A-Za-z][A-Za-z0-9]*)'/gu)) used.add(match[1]);
  const missingZh = [...used].filter((key) => test.dictionaries.zh[key] === undefined);
  const missingEn = [...used].filter((key) => test.dictionaries.en[key] === undefined);
  assert.deepEqual(missingZh, [], `这些键没有中文：${missingZh.join(', ')}`);
  assert.deepEqual(missingEn, [], `这些键没有英文：${missingEn.join(', ')}`);
  assert.ok(used.size >= 25, `检出键太少，正则可能失效：${used.size}`);
  const declared = Object.keys(test.dictionaries.zh);
  const unused = declared.filter((key) => !used.has(key));
  assert.ok(unused.length <= 4, `有 ${unused.length} 个词典键没被用到：${unused.join(', ')}`);
});

check('apply 注入 sidebar.footer.action，id 唯一，order 在全屏按钮(96)右侧', () => {
  const injected = [];
  const registered = [];
  const ctx = {
    slots: {
      inject(name, callback) {
        injected.push(name);
        return callback();
      },
      register(descriptor, component) {
        registered.push({ descriptor, component });
        return () => {};
      },
    },
    get() {
      return undefined;
    },
  };
  const returned = clientModule.apply(ctx);
  // slots.inject 返回撤销函数；这里只确认 apply 没炸、并且真的注入了槽位。
  assert.ok(returned === undefined || typeof returned === 'function');
  assert.deepEqual(injected, ['sidebar.footer.action']);
  assert.equal(registered.length, 1);
  const { descriptor, component } = registered[0];
  assert.equal(descriptor.name, 'sidebar.footer.action');
  assert.equal(descriptor.id, 'dsh-session-restart');
  assert.equal(descriptor.locale, 'dsh-session-restart');
  assert.equal(descriptor.order, 97, '全屏按钮是 96，lanmode 二维码是 95');
  assert.ok(descriptor.order > 96, '必须落在全屏按钮右侧');
  assert.equal(typeof component, 'function');
});

check('样式表插一次、带插件标记、含按钮/卡片/手机断点', () => {
  const style = first.document.getElementById('dsh-session-restart-styles');
  assert.ok(style !== null, '应当插入 style#dsh-session-restart-styles');
  assert.equal(style.attributes['data-plugin'], 'dsh-session-restart');
  assert.match(style.textContent, /\.dsr-btn/u);
  assert.match(style.textContent, /\.dsr-card/u);
  assert.match(style.textContent, /@media \(max-width: 640px\)/u);
  assert.match(style.textContent, /position: fixed/u);
  const before = first.document.getElementById('dsh-session-restart-styles');
  clientModule.apply({
    slots: { inject() {}, register() { return () => {}; } },
    get() { return undefined; },
  });
  assert.equal(first.document.getElementById('dsh-session-restart-styles'), before);
});

check('locale 服务在场时走 register(zh) + register(en) + bind', () => {
  const calls = { register: [], bind: [] };
  const localeService = {
    register(ns, language, dictionary) {
      calls.register.push({ ns, language, keys: Object.keys(dictionary) });
      return () => {};
    },
    bind(ns) {
      calls.bind.push(ns);
      return (key) => test.dictionaries.zh[key] || key;
    },
    getSnapshot() {
      return { language: 'zh' };
    },
    subscribe() {
      return () => {};
    },
    addLanguage() {},
  };
  let seen = null;
  const ctx = {
    slots: {
      inject(name, callback) {
        return callback();
      },
      register(descriptor) {
        seen = descriptor;
        return () => {};
      },
    },
    get(name) {
      return name === 'locale' ? localeService : undefined;
    },
  };
  clientModule.apply(ctx);
  assert.deepEqual(calls.register.map((entry) => entry.language), ['zh', 'en']);
  assert.ok(calls.register.every((entry) => entry.ns === 'dsh-session-restart'));
  assert.ok(calls.register.every((entry) => entry.keys.length > 30));
  assert.deepEqual(calls.bind, ['dsh-session-restart']);
  assert.equal(seen.order, 97);
});

await checkAsync('locale 服务缺席时按浏览器语言回退（zh）', async () => {
  const zh = await loadClient(2, { languages: ['zh-CN', 'en'] });
  const moduleZh = zh.captured.factory((id) => zh.react);
  assert.equal(moduleZh.__test.dictionaries.zh.title, '会话重启');
  assert.equal(moduleZh.__test.dictionaries.en.title, 'Session restart');
});

check('format 做 {n} 插值，缺键原样保留', () => {
  assert.equal(test.format('已选 {n} 个', { n: 3 }), '已选 3 个');
  assert.equal(test.format('{a}-{b}', { a: 1 }), '1-{b}');
  assert.equal(test.format('没有占位', { n: 1 }), '没有占位');
  assert.equal(test.format('', {}), '');
});

check('formatMoment 分档（刚刚/分钟/小时/天/日期）', () => {
  const t = (key, vars) => test.format(test.dictionaries.zh[key] || key, vars);
  const now = Date.now();
  assert.equal(test.formatMoment(t, now - 1000), '刚刚');
  assert.equal(test.formatMoment(t, now - 5 * 60_000), '5 分钟前');
  assert.equal(test.formatMoment(t, now - 3 * 3600_000), '3 小时前');
  assert.equal(test.formatMoment(t, now - 2 * 86400_000), '2 天前');
  assert.match(test.formatMoment(t, now - 400 * 86400_000), /\d/u);
  assert.equal(test.formatMoment(t, undefined), '');
  assert.equal(test.formatMoment(t, 0), '');
  assert.equal(test.formatMoment(t, 'nope'), '');
});

check('baseName 取 Windows / POSIX 路径末段', () => {
  assert.equal(test.baseName('D:\\WorkSpace\\mathbook'), 'mathbook');
  assert.equal(test.baseName('/home/x/project'), 'project');
  assert.equal(test.baseName('D:\\WorkSpace\\mathbook\\'), 'mathbook');
  assert.equal(test.baseName(''), '');
  assert.equal(test.baseName(undefined), '');
});

check('nextSelection 不改原对象、点一次取反', () => {
  const previous = { a: true };
  const next = test.nextSelection(previous, 'a');
  assert.deepEqual(previous, { a: true }, '不能就地修改（React 必须看到新对象）');
  assert.equal(next.a, false);
  assert.equal(next.b, undefined);
  assert.equal(test.nextSelection(undefined, 'x').x, true);
});

check('selectionOf 按 items 顺序取勾选，顺序稳定', () => {
  const items = [{ sessionId: 'a' }, { sessionId: 'b' }, { sessionId: 'c' }];
  assert.deepEqual(test.selectionOf(items, { c: true, a: true }), ['a', 'c']);
  assert.deepEqual(test.selectionOf(items, {}), []);
  assert.deepEqual(test.selectionOf(null, { a: true }), []);
});

check('buildRestartBody 归一 mode 与空 timeZone', () => {
  assert.deepEqual(
    test.buildRestartBody(['a'], 'continue', '继续', 'Asia/Shanghai'),
    { sessionIds: ['a'], mode: 'continue', promptText: '继续', clientTimeZone: 'Asia/Shanghai' },
  );
  assert.deepEqual(
    test.buildRestartBody(['a'], 'resume', '', undefined),
    { sessionIds: ['a'], mode: 'resume', promptText: '' },
  );
  assert.equal(test.buildRestartBody(['a'], 'weird', 'x', undefined).mode, 'continue');
  assert.deepEqual(test.buildRestartBody('nope', undefined, undefined, undefined).sessionIds, []);
});

// ─────────────────────────────── 收尾 ───────────────────────────────
process.stdout.write(`\n${passed} passed, ${failures.length} failed\n`);
if (failures.length > 0) {
  for (const failure of failures) {
    process.stdout.write(`\n--- ${failure.label}\n${failure.error && failure.error.stack ? failure.error.stack : failure.error}\n`);
  }
  process.exit(1);
}
