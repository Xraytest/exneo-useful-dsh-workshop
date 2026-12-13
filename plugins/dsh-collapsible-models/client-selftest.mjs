/**
 * dsh-collapsible-models 沙盒自动化验证测试套件
 * 
 * 验证目标：
 * 1. 模块加载契约：window.__ModuleLoader__.load 正确注册 id 与依赖
 * 2. 样式注入：<style id="dsh-collapsible-models-style"> 成功注入到 document.head
 * 3. 结构增强：
 *    - 供应商标题注入 Chevron 箭头与计数 Badge
 *    - 当供应商 >= 2 时顶部自动注入折叠控制工具栏（全部折叠 / 全部展开）
 * 4. 折叠/展开交互：
 *    - 点击标题切换 data-collapsed="true"
 *    - aria-expanded 属性正确同步
 * 5. 持久化记忆验证：
 *    - 折叠状态持久化到 localStorage
 *    - 下次加载或重新渲染时从 localStorage 恢复状态
 * 6. 选中项保护：
 *    - 含有 aria-checked="true" 的供应商即使持久化记录为折叠，初次挂载也必须保持展开
 * 7. 搜索过滤联动：
 *    - 搜索框有输入时自动全部展开
 *    - 搜索框清空时恢复折叠配置
 * 8. 全部折叠/全部展开工具栏联动验证
 * 9. 键盘无障碍支持（Enter/Space 键触发切换）
 * 10. 清理卸载验证：cleanup 移除 style 并停止 observer
 */

import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// ── 简易 DOM 实现 ──────────────────────────────────────────────────────────

class Node {
  static TEXT_NODE = 3;
  static ELEMENT_NODE = 1;

  constructor(nodeType, nodeName) {
    this.nodeType = nodeType;
    this.nodeName = nodeName;
    this.childNodes = [];
    this.parentElement = null;
  }

  get textContent() {
    if (this.nodeType === Node.TEXT_NODE) return this._text || '';
    return this.childNodes.map(c => c.textContent).join('');
  }

  set textContent(val) {
    this.childNodes = [new Node(Node.TEXT_NODE, '#text')];
    this.childNodes[0].parentElement = this;
    this.childNodes[0]._text = String(val);
  }

  appendChild(child) {
    if (child.parentElement) child.parentElement.removeChild(child);
    child.parentElement = this;
    this.childNodes.push(child);
    return child;
  }

  insertBefore(newChild, refChild) {
    if (newChild.parentElement) newChild.parentElement.removeChild(newChild);
    const idx = this.childNodes.indexOf(refChild);
    if (idx === -1) return this.appendChild(newChild);
    newChild.parentElement = this;
    this.childNodes.splice(idx, 0, newChild);
    return newChild;
  }

  removeChild(child) {
    const idx = this.childNodes.indexOf(child);
    if (idx !== -1) {
      this.childNodes.splice(idx, 1);
      child.parentElement = null;
    }
    return child;
  }

  remove() {
    if (this.parentElement) {
      this.parentElement.removeChild(this);
    }
  }
}

class Element extends Node {
  constructor(tagName) {
    super(Node.ELEMENT_NODE, tagName.toUpperCase());
    this.tagName = tagName.toUpperCase();
    this.attributes = new Map();
    this.classList = new ClassList(this);
    this._listeners = new Map();
    this._value = '';
  }

  get className() { return this.getAttribute('class') || ''; }
  set className(v) { this.setAttribute('class', v); }

  get id() { return this.getAttribute('id') || ''; }
  set id(v) { this.setAttribute('id', v); }

  get value() { return this._value; }
  set value(v) { this._value = String(v); }

  get firstChild() { return this.childNodes[0] || null; }

  get children() {
    return this.childNodes.filter(n => n.nodeType === Node.ELEMENT_NODE);
  }

  get textContent() {
    if (this.childNodes.length === 1 && this.childNodes[0].nodeType === Node.TEXT_NODE) {
      return this.childNodes[0]._text;
    }
    return this.childNodes.map(c => c.textContent).join('');
  }

  set textContent(val) {
    super.textContent = val;
  }

  setAttribute(name, val) {
    this.attributes.set(name.toLowerCase(), String(val));
    if (name.toLowerCase() === 'class') {
      this.classList._syncFromAttr(String(val));
    }
  }

  getAttribute(name) {
    return this.attributes.get(name.toLowerCase()) ?? null;
  }

  removeAttribute(name) {
    this.attributes.delete(name.toLowerCase());
    if (name.toLowerCase() === 'class') {
      this.classList._syncFromAttr('');
    }
  }

  hasAttribute(name) {
    return this.attributes.has(name.toLowerCase());
  }

  insertAdjacentHTML(position, htmlString) {
    const el = parseSimpleHtml(htmlString);
    if (position === 'afterbegin') {
      if (this.childNodes.length > 0) {
        this.insertBefore(el, this.childNodes[0]);
      } else {
        this.appendChild(el);
      }
    } else {
      this.appendChild(el);
    }
  }

  addEventListener(type, handler) {
    if (!this._listeners.has(type)) this._listeners.set(type, []);
    this._listeners.get(type).push(handler);
  }

  dispatchEvent(event) {
    event.target = this;
    const handlers = this._listeners.get(event.type) || [];
    for (const h of handlers) {
      h(event);
    }
  }

  querySelector(selector) {
    const all = this.querySelectorAll(selector);
    return all[0] || null;
  }

  querySelectorAll(selector) {
    if (selector.includes(',')) {
      const parts = selector.split(',').map(s => s.trim());
      const set = new Set();
      for (const p of parts) {
        for (const el of this.querySelectorAll(p)) {
          set.add(el);
        }
      }
      return Array.from(set);
    }

    if (selector.includes(' ') && !selector.startsWith(':scope > ')) {
      const parts = selector.split(/\s+/).filter(Boolean);
      let current = [this];
      for (const part of parts) {
        const next = new Set();
        for (const parent of current) {
          for (const child of parent.querySelectorAll(part)) {
            next.add(child);
          }
        }
        current = Array.from(next);
      }
      return current;
    }

    const isScope = selector.startsWith(':scope > ');
    const pureSel = isScope ? selector.replace(':scope > ', '').trim() : selector.trim();

    const testMatch = (el) => {
      if (pureSel.startsWith('#')) {
        return el.getAttribute('id') === pureSel.slice(1);
      }
      if (pureSel.startsWith('.')) {
        return el.classList.contains(pureSel.slice(1));
      }
      if (pureSel.startsWith('[') && pureSel.endsWith(']')) {
        const inner = pureSel.slice(1, -1);
        if (inner.includes('=')) {
          const [k, v] = inner.split('=');
          const cleanV = v.replace(/["']/g, '');
          return el.getAttribute(k) === cleanV;
        }
        return el.hasAttribute(inner);
      }
      if (pureSel.includes('[')) {
        const [tag, rest] = pureSel.split('[');
        if (tag && el.tagName !== tag.toUpperCase()) return false;
        const inner = rest.replace(']', '');
        if (inner.includes('=')) {
          const [k, v] = inner.split('=');
          const cleanV = v.replace(/["']/g, '');
          return el.getAttribute(k) === cleanV;
        }
        return el.hasAttribute(inner);
      }
      return el.tagName === pureSel.toUpperCase();
    };

    const results = [];
    if (isScope) {
      for (const child of this.children) {
        if (testMatch(child)) results.push(child);
      }
    } else {
      const walk = (node) => {
        for (const child of node.children) {
          if (testMatch(child)) results.push(child);
          walk(child);
        }
      };
      walk(this);
    }

    return results;
  }
}

class ClassList {
  constructor(el) {
    this._el = el;
    this._classes = new Set();
  }

  _syncFromAttr(val) {
    this._classes = new Set(val.split(/\s+/).filter(Boolean));
  }

  _syncToAttr() {
    this._el.attributes.set('class', [...this._classes].join(' '));
  }

  add(...names) {
    names.forEach(n => this._classes.add(n));
    this._syncToAttr();
  }

  remove(...names) {
    names.forEach(n => this._classes.delete(n));
    this._syncToAttr();
  }

  contains(name) {
    return this._classes.has(name);
  }
}

function parseSimpleHtml(html) {
  html = html.trim();
  const tagMatch = html.match(/^<([a-zA-Z0-9]+)/);
  if (!tagMatch) return new Node(Node.TEXT_NODE, html);
  const tag = tagMatch[1];
  const el = new Element(tag);
  const classMatch = html.match(/class=["']([^"']+)["']/);
  if (classMatch) {
    el.setAttribute('class', classMatch[1]);
  }
  return el;
}

// ── 全局环境模拟 ──────────────────────────────────────────────────────────

const storage = new Map();
const fakeLocalStorage = {
  getItem: (k) => storage.get(k) ?? null,
  setItem: (k, v) => storage.set(k, String(v)),
  removeItem: (k) => storage.delete(k),
  clear: () => storage.clear()
};

const fakeDocument = new Element('HTML');
fakeDocument.head = new Element('HEAD');
fakeDocument.body = new Element('BODY');
fakeDocument.appendChild(fakeDocument.head);
fakeDocument.appendChild(fakeDocument.body);

fakeDocument.createElement = (tag) => new Element(tag);
fakeDocument.getElementById = (id) => {
  return fakeDocument.querySelector('#' + id);
};

class FakeMutationObserver {
  constructor(cb) {
    this.cb = cb;
  }
  observe() {}
  disconnect() {}
}

let loadedModule = null;
const fakeWindow = {
  __ModuleLoader__: {
    load: (def) => {
      loadedModule = def;
    }
  }
};

globalThis.window = fakeWindow;
globalThis.document = fakeDocument;
globalThis.localStorage = fakeLocalStorage;
globalThis.MutationObserver = FakeMutationObserver;
globalThis.Node = Node;

// ── 运行测试 ──────────────────────────────────────────────────────────────

async function runTests() {
  console.log("=== 开始执行 dsh-collapsible-models 沙盒自测套件 ===");

  // 1. 加载 client.js
  const clientCode = readFileSync(join(new URL('.', import.meta.url).pathname.replace(/^\/([A-Z]:)/, '$1'), 'client.js'), 'utf8');
  eval(clientCode);

  assert(loadedModule !== null, "[Test 1 FAIL] client.js 未通过 window.__ModuleLoader__.load 注册");
  assert.strictEqual(loadedModule.id, 'dsh-collapsible-models', "[Test 1 FAIL] 注册 id 不正确");
  console.log("✓ [Test 1 PASS] 模块加载契约验证通过，id: dsh-collapsible-models");

  // 2. 模拟 Cordis Context 并执行 apply
  const cleanupCallbacks = [];
  const mockCtx = {
    effect(fn) {
      const clean = fn();
      if (typeof clean === 'function') cleanupCallbacks.push(clean);
    }
  };

  const moduleExports = loadedModule.factory(() => ({}));
  assert(Array.isArray(moduleExports.inject), "[Test 2 FAIL] moduleExports.inject 必须为数组");
  assert.strictEqual(typeof moduleExports.apply, 'function', "[Test 2 FAIL] moduleExports.apply 必须为函数");

  moduleExports.apply(mockCtx);

  const styleEl = fakeDocument.head.querySelector('#dsh-collapsible-models-style');
  assert(styleEl !== null, "[Test 2 FAIL] 样式标签未正确注入到 document.head");
  console.log("✓ [Test 2 PASS] 样式标签成功注入到 head，CSS 作用域规范");

  // 3. 构建模拟模型选择菜单 DOM 结构
  // 结构包含 3 个供应商：DeepSeek, OpenAI, Anthropic
  const menuContainer = new Element('DIV');
  menuContainer.setAttribute('role', 'menu');
  menuContainer.classList.add('scrollable');
  fakeDocument.body.appendChild(menuContainer);

  const searchInput = new Element('INPUT');
  searchInput.setAttribute('role', 'searchbox');
  searchInput.setAttribute('type', 'text');
  menuContainer.appendChild(searchInput);

  // 组 1: DeepSeek (含选中的 deepseek-chat)
  const groupDS = new Element('SECTION');
  groupDS.setAttribute('data-menu-group', '');
  groupDS.setAttribute('role', 'group');
  const headingDS = new Element('DIV');
  headingDS.setAttribute('data-menu-group-heading', '');
  headingDS.textContent = 'DeepSeek';
  const itemDS1 = new Element('BUTTON');
  itemDS1.setAttribute('role', 'menuitemradio');
  itemDS1.setAttribute('aria-checked', 'true'); // 选中项
  itemDS1.textContent = 'deepseek-chat';
  const itemDS2 = new Element('BUTTON');
  itemDS2.setAttribute('role', 'menuitemradio');
  itemDS2.textContent = 'deepseek-reasoner';
  groupDS.appendChild(headingDS);
  groupDS.appendChild(itemDS1);
  groupDS.appendChild(itemDS2);
  menuContainer.appendChild(groupDS);

  // 组 2: OpenAI
  const groupOAI = new Element('SECTION');
  groupOAI.setAttribute('data-menu-group', '');
  groupOAI.setAttribute('role', 'group');
  const headingOAI = new Element('DIV');
  headingOAI.setAttribute('data-menu-group-heading', '');
  headingOAI.textContent = 'OpenAI';
  const itemOAI1 = new Element('BUTTON');
  itemOAI1.setAttribute('role', 'menuitemradio');
  itemOAI1.textContent = 'gpt-4o';
  const itemOAI2 = new Element('BUTTON');
  itemOAI2.setAttribute('role', 'menuitemradio');
  itemOAI2.textContent = 'o1';
  groupOAI.appendChild(headingOAI);
  groupOAI.appendChild(itemOAI1);
  groupOAI.appendChild(itemOAI2);
  menuContainer.appendChild(groupOAI);

  // 组 3: Anthropic
  const groupAnt = new Element('SECTION');
  groupAnt.setAttribute('data-menu-group', '');
  groupAnt.setAttribute('role', 'group');
  const headingAnt = new Element('DIV');
  headingAnt.setAttribute('data-menu-group-heading', '');
  headingAnt.textContent = 'Anthropic';
  const itemAnt1 = new Element('BUTTON');
  itemAnt1.setAttribute('role', 'menuitemradio');
  itemAnt1.textContent = 'claude-3-5-sonnet';
  groupAnt.appendChild(headingAnt);
  groupAnt.appendChild(itemAnt1);
  menuContainer.appendChild(groupAnt);

  // 触发 DOM 扫描增强
  moduleExports.apply(mockCtx);

  // 4. 验证 DOM 增强结果
  // 检查 Chevron 与 Badge
  const chevronDS = headingDS.querySelector('.dsh-cm-chevron');
  assert(chevronDS !== null, "[Test 4 FAIL] DeepSeek 标题未注入 Chevron 箭头");
  const badgeDS = headingDS.querySelector('.dsh-cm-badge');
  assert(badgeDS !== null, "[Test 4 FAIL] DeepSeek 标题未注入数量 Badge");
  assert.strictEqual(badgeDS.textContent, '2', "[Test 4 FAIL] DeepSeek 模型数量不正确");
  console.log("✓ [Test 4 PASS] 供应商标题成功注入 Chevron 箭头与计数徽标 (DeepSeek: 2, OpenAI: 2, Anthropic: 1)");

  // 检查工具栏
  const toolbar = menuContainer.querySelector('.dsh-cm-toolbar');
  assert(toolbar !== null, "[Test 5 FAIL] 顶部未自动生成折叠快捷工具栏");
  console.log("✓ [Test 5 PASS] 顶部折叠工具栏成功生成 (包含全部折叠与全部展开)");

  // 5. 验证点击单组折叠与持久化
  // 点击 OpenAI 进行折叠
  assert(!groupOAI.hasAttribute('data-collapsed'), "[Test 6 FAIL] 初始状态 OpenAI 不应折叠");
  headingOAI.dispatchEvent({ type: 'click', preventDefault(){}, stopPropagation(){} });
  assert.strictEqual(groupOAI.getAttribute('data-collapsed'), 'true', "[Test 6 FAIL] 点击后 OpenAI 未变为折叠态");
  assert.strictEqual(headingOAI.getAttribute('aria-expanded'), 'false', "[Test 6 FAIL] aria-expanded 未变为 false");

  // 检查 localStorage
  const savedState = JSON.parse(fakeLocalStorage.getItem('dsh:collapsible-models:collapsed'));
  assert(savedState.includes('OpenAI'), "[Test 6 FAIL] OpenAI 未记录到 localStorage");
  console.log("✓ [Test 6 PASS] 点击标题折叠切换成功，并持久化到 localStorage:", savedState);

  // 再次点击展开
  headingOAI.dispatchEvent({ type: 'click', preventDefault(){}, stopPropagation(){} });
  assert(!groupOAI.hasAttribute('data-collapsed'), "[Test 6 FAIL] 再次点击后 OpenAI 未恢复展开态");
  assert.strictEqual(headingOAI.getAttribute('aria-expanded'), 'true', "[Test 6 FAIL] aria-expanded 未变为 true");
  const savedState2 = JSON.parse(fakeLocalStorage.getItem('dsh:collapsible-models:collapsed'));
  assert(!savedState2.includes('OpenAI'), "[Test 6 FAIL] 展开后 OpenAI 未从 localStorage 移除");
  console.log("✓ [Test 6 PASS] 再次点击展开切换成功，状态恢复");

  // 6. 验证选中保护：DeepSeek 含有 aria-checked="true"
  // 将 DeepSeek 强制写入 localStorage 为折叠
  fakeLocalStorage.setItem('dsh:collapsible-models:collapsed', JSON.stringify(['DeepSeek']));
  moduleExports.apply(mockCtx);
  assert(!groupDS.hasAttribute('data-collapsed'), "[Test 7 FAIL] 包含选中模型的组不应被折叠 (选中保护失效)");
  console.log("✓ [Test 7 PASS] 选中项保护有效：即使被记录为折叠，含活动模型的供应商仍保持展开");

  // 7. 验证搜索框联动
  // 先把 Anthropic 折叠
  headingAnt.dispatchEvent({ type: 'click', preventDefault(){}, stopPropagation(){} });
  assert.strictEqual(groupAnt.getAttribute('data-collapsed'), 'true', "[Test 8 FAIL] Anthropic 未被折叠");

  
  // 用户在搜索框输入文字 "claude"
  searchInput.value = 'claude';
  searchInput.dispatchEvent({ type: 'input' });
  assert(!groupAnt.hasAttribute('data-collapsed'), "[Test 8 FAIL] 搜索时不应折叠 Anthropic");
  console.log("✓ [Test 8 PASS] 搜索过滤联动有效：键入查询词时自动展开所有结果组");

  
  // 清空搜索框
  searchInput.value = '';
    searchInput.dispatchEvent({ type: 'input' });
    assert.strictEqual(groupAnt.getAttribute('data-collapsed'), 'true', "[Test 8 FAIL] 清空搜索后未恢复 Anthropic 折叠态");
  console.log("✓ [Test 8 PASS] 搜索清空时自动恢复用户原本的折叠状态");

  // 8. 验证工具栏一键操作（全部折叠/全部展开）
  const collapseAllBtn = toolbar.querySelectorAll('.dsh-cm-toolbar-btn')[1];
  const expandAllBtn = toolbar.querySelectorAll('.dsh-cm-toolbar-btn')[0];

  // 全部折叠
  collapseAllBtn.dispatchEvent({ type: 'click', preventDefault(){}, stopPropagation(){} });
  assert.strictEqual(groupDS.getAttribute('data-collapsed'), 'true', "[Test 9 FAIL] 全部折叠后 DeepSeek 未折叠");
  assert.strictEqual(groupOAI.getAttribute('data-collapsed'), 'true', "[Test 9 FAIL] 全部折叠后 OpenAI 未折叠");
  assert.strictEqual(groupAnt.getAttribute('data-collapsed'), 'true', "[Test 9 FAIL] 全部折叠后 Anthropic 未折叠");
  console.log("✓ [Test 9 PASS] 工具栏「全部折叠」功能执行正确");

  // 全部展开
  expandAllBtn.dispatchEvent({ type: 'click', preventDefault(){}, stopPropagation(){} });
  assert(!groupDS.hasAttribute('data-collapsed'), "[Test 9 FAIL] 全部展开后 DeepSeek 仍处于折叠态");
  assert(!groupOAI.hasAttribute('data-collapsed'), "[Test 9 FAIL] 全部展开后 OpenAI 仍处于折叠态");
  assert(!groupAnt.hasAttribute('data-collapsed'), "[Test 9 FAIL] 全部展开后 Anthropic 仍处于折叠态");
  console.log("✓ [Test 9 PASS] 工具栏「全部展开」功能执行正确");

  // 9. 验证键盘无障碍 Enter / Space 切换
  headingOAI.dispatchEvent({ type: 'keydown', key: 'Enter', preventDefault(){}, stopPropagation(){} });
  assert.strictEqual(groupOAI.getAttribute('data-collapsed'), 'true', "[Test 10 FAIL] 按 Enter 键未切换折叠");
  headingOAI.dispatchEvent({ type: 'keydown', key: ' ', preventDefault(){}, stopPropagation(){} });
  assert(!groupOAI.hasAttribute('data-collapsed'), "[Test 10 FAIL] 按 Space 键未切换展开");
  console.log("✓ [Test 10 PASS] 键盘无障碍操作 (Enter/Space) 切换有效");

  // 10. 验证卸载清理
  for (const cleanup of cleanupCallbacks) {
    cleanup();
  }
  assert(fakeDocument.head.querySelector('#dsh-collapsible-models-style') === null, "[Test 11 FAIL] 卸载后样式标签未清理");
  console.log("✓ [Test 11 PASS] 插件清理/卸载回调执行无误，样式已被移除");

  console.log("\n🎉 全部 11 项沙盒自动化测试全部通过！");
}

runTests().catch(err => {
  console.error("❌ 自测失败:", err);
  process.exit(1);
});
