import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { apply as applyHost } from '../index.js';

const read = relative => readFileSync(new URL(relative, import.meta.url), 'utf8');
const clientSource = read('../client.js');
const packageId = '@local/dsh-background-transparency';
const rowId = 'local-dsh-background-transparency';
const slot = 'settings.general.item';
const storageKey = 'dsh:local-dsh-background-transparency:v1';
const legacyStorageKey = 'dsh:local-dsh-window-opacity:v1';

// Exercise the browser artifact's actual lifecycle and injected controller. No
// React rendering, browser, DOM, or visual output is simulated here.
function load({ saved, initial = 100, available = true, storageDenied = false, setFails, bridgeOverride } = {}) {
  const storage = new Map([[legacyStorageKey, '61']]);
  if (saved !== undefined) storage.set(storageKey, saved);
  const getCalls = [];
  const writes = [];
  const saves = [];
  const effects = [];
  let actual = initial;
  let plugin;
  let registration;
  let dictionaries;
  let remountSlot;
  let dropSlot;

  const bridge = {
    getOpacity() { assert.equal(this, bridge); getCalls.push(actual); return actual; },
    setOpacity(value) {
      assert.equal(this, bridge);
      writes.push(value);
      if (setFails?.(value)) return false;
      actual = value;
      return true;
    },
  };
  const window = {
    dshWorkspaceBackdrop: available ? bridgeOverride ?? bridge : undefined,
    __ModuleLoader__: {
      load({ id, factory }) {
        assert.equal(id, packageId);
        plugin = factory(name => { assert.equal(name, 'react'); return {}; });
      },
    },
    get localStorage() {
      if (storageDenied) throw new Error('storage denied');
      return {
        getItem: key => storage.get(key) ?? null,
        setItem(key, value) { saves.push([key, value]); storage.set(key, value); },
      };
    },
  };
  runInNewContext(clientSource, { window });
  assert.deepEqual([...plugin.inject], ['slots', 'locale']);
  assert.deepEqual(writes, []);
  assert.deepEqual(getCalls, []);
  plugin.apply({
    effect(activate) { effects.push(activate()); },
    locale: {
      register(ns, entries) {
        assert.equal(ns, rowId);
        dictionaries = entries;
        return () => { dictionaries = undefined; };
      },
      getSnapshot: () => ({ active: 'en' }),
    },
    slots: {
      inject(name, register) {
        assert.equal(name, slot);
        remountSlot = () => { dropSlot = register(); };
        remountSlot();
        effects.push(() => dropSlot());
      },
      register(options, row) {
        assert.equal(typeof row, 'function');
        registration = options;
        return () => { registration = undefined; };
      },
    },
  });
  return {
    actual: () => actual, getCalls, writes, saves, storage,
    get registration() { return registration; },
    get dictionaries() { return dictionaries; },
    get injected() { return registration.inject(); },
    closeSlot() { dropSlot(); dropSlot = () => {}; },
    openSlot() { remountSlot(); },
    dispose() { for (const cleanup of effects.splice(0).reverse()) cleanup(); },
  };
}

function snapshot(addon) {
  return { ...addon.injected.hooks.opacity.getSnapshot() };
}

test('normal Host glue, exact rc.5 pin, exports, and localized metadata', () => {
  const pkg = JSON.parse(read('../package.json'));
  assert.equal(pkg.name, packageId);
  assert.equal(pkg.version, '1.0.0');
  assert.equal(pkg.engines.dsh, '0.2.2-rc.5');
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml');
  assert.equal(pkg.dsh.client.platform, 'web');
  assert.equal(pkg.dsh.client.immediately, true);
  assert.deepEqual(pkg.dsh.client.inject, ['@deepseek-ai/dsh-client-locale', '@deepseek-ai/dsh-client-ui-settings-general']);
  assert.equal(read('../cordis.patch.yml'), `- insert:\n    - id: ${rowId}\n      name: '${packageId}'\n      config: {}\n`);
  for (const [key, path] of Object.entries(pkg.exports)) {
    if (!key.includes('*')) assert.ok(read(`../${path}`));
  }
  assert.equal(pkg.exports['./locale/*.json'], './locale/*.json');
  for (const lang of ['en', 'zh']) {
    const { meta } = JSON.parse(read(`../locale/${lang}.json`));
    assert.ok(meta.title && meta.description);
  }
  assert.equal(applyHost(), undefined);
});

test('registers the General row at 12, defaulting to 100% and independent of legacy storage', () => {
  const addon = load();
  const { name, id, order, locale } = addon.registration;
  assert.deepEqual({ name, id, order, locale }, { name: slot, id: rowId, order: 12, locale: rowId });
  for (const lang of ['zh', 'ja', 'es', 'fr', 'de', 'ru', 'pt']) {
    assert.deepEqual(Object.keys(addon.dictionaries[lang]), Object.keys(addon.dictionaries.en));
  }
  assert.match(addon.dictionaries.en.unavailable, /custom Windows desktop shell/);
  assert.match(addon.dictionaries.zh.unavailable, /Windows/);
  assert.deepEqual(snapshot(addon), { value: 100, status: 'ready' });
  assert.deepEqual(addon.getCalls, [100]);
  assert.deepEqual(addon.writes, []);
  assert.deepEqual(addon.saves, []);
  addon.dispose();
  assert.deepEqual(addon.writes, [100]);
  assert.equal(addon.registration, undefined);
  assert.equal(addon.dictionaries, undefined);
  assert.equal(addon.storage.get(legacyStorageKey), '61');
});

test('restores a valid saved value, changes it synchronously, and keeps it after teardown', () => {
  const addon = load({ saved: '80' });
  assert.deepEqual(addon.writes, [80]);
  assert.deepEqual(snapshot(addon), { value: 80, status: 'ready' });
  const injected = addon.injected;
  let notifications = 0;
  const unlisten = injected.hooks.opacity.subscribe(() => notifications++);
  for (const invalid of [54, 101, 55.1, '55', NaN, Infinity, null]) injected.setOpacity(invalid);
  assert.deepEqual(addon.writes, [80]);
  assert.equal(notifications, 0);
  injected.setOpacity(55);
  assert.equal(addon.actual(), 55);
  assert.deepEqual(snapshot(addon), { value: 55, status: 'ready' });
  assert.equal(notifications, 1);
  unlisten();
  addon.dispose();
  assert.deepEqual(addon.writes, [80, 55, 100]);
  assert.deepEqual(addon.saves, [[storageKey, '55']]);
  assert.equal(addon.storage.get(storageKey), '55');
  injected.setOpacity(75);
  addon.dispose();
  assert.deepEqual(addon.writes, [80, 55, 100]);
});

test('100% is an ordinary persisted preference, while slot withdrawal does not reset it', () => {
  const addon = load({ saved: '76' });
  addon.closeSlot();
  assert.equal(addon.registration, undefined);
  assert.equal(addon.actual(), 76);
  addon.openSlot();
  assert.deepEqual(snapshot(addon), { value: 76, status: 'ready' });
  addon.injected.setOpacity(100);
  assert.equal(addon.actual(), 100);
  assert.equal(addon.storage.get(storageKey), '100');
  addon.dispose();
  assert.deepEqual(addon.saves, [[storageKey, '100']]);
});

test('malformed and out-of-range saved values are not applied or overwritten on load', () => {
  for (const invalid of ['54', '101', '55.5', '', '0x50', ' 69', 'NaN']) {
    const addon = load({ saved: invalid, initial: 62 });
    assert.deepEqual(snapshot(addon), { value: 100, status: 'ready' });
    assert.deepEqual(addon.writes, [100]);
    assert.deepEqual(addon.saves, []);
    addon.dispose();
  }
});

test('absent, partial, throwing, and non-numeric bridges leave the hint state and perform no writes', () => {
  for (const config of [
    { available: false, saved: '73' },
    { bridgeOverride: { getOpacity: () => 100 } },
    { bridgeOverride: { getOpacity() { throw new Error('unavailable'); }, setOpacity: assert.fail } },
    { bridgeOverride: { getOpacity: () => '100', setOpacity: assert.fail } },
  ]) {
    const addon = load(config);
    assert.deepEqual(snapshot(addon), { value: 100, status: 'unavailable' });
    addon.injected.setOpacity(57);
    addon.dispose();
    assert.deepEqual(addon.writes, []);
    assert.deepEqual(addon.saves, []);
  }
});

test('a bridge rejection or exception keeps the accepted value and does not overwrite storage', () => {
  const addon = load({ saved: '70', initial: 80, setFails(value) {
    if (value === 66) throw new Error('could not set');
    return value === 70;
  } });
  assert.deepEqual(snapshot(addon), { value: 80, status: 'rejected' });
  addon.injected.setOpacity(66);
  assert.deepEqual(snapshot(addon), { value: 80, status: 'rejected' });
  assert.deepEqual(addon.saves, []);
  addon.injected.setOpacity(75);
  assert.deepEqual(snapshot(addon), { value: 75, status: 'ready' });
  assert.deepEqual(addon.saves, [[storageKey, '75']]);
  addon.dispose();
});

test('storage failure is nonfatal and cleanup still restores 100%', () => {
  const addon = load({ storageDenied: true });
  addon.injected.setOpacity(60);
  assert.deepEqual(snapshot(addon), { value: 60, status: 'unsaved' });
  addon.dispose();
  assert.deepEqual(addon.writes, [60, 100]);
});
