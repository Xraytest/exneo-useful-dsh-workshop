import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough, Readable } from 'node:stream';
import { readFile } from 'node:fs/promises';
import { createBridge, isOpacity } from '../bridge.js';
import { isDesktopHost, makeHandler, inject } from '../index.js';

const desktop = {
  platform: 'win32', connected: true, versions: { electron: '44.7.0' }, ppid: 123,
  execPath: 'C:\\Apps\\DeepSeek Harness.exe',
  argv: ['', 'C:\\Apps\\resources\\app.asar\\dsh\\node_modules\\@deepseek-ai\\dsh-desktop-host\\lib\\index.js'],
};

test('the host gate accepts only the desktop child', () => {
  assert.deepEqual(inject, ['connection', 'webServer']);
  assert.equal(isDesktopHost(desktop), true);
  for (const delta of [{ platform: 'linux' }, { ppid: 0 }, { connected: false }, { versions: {} }, { execPath: 'C:\\Apps\\node.exe' }, { argv: ['', 'C:\\Apps\\web.js'] }]) {
    assert.equal(isDesktopHost({ ...desktop, ...delta }), false);
  }
});

test('opacity bounds reject fractional, out-of-range and non-number values', () => {
  for (const value of [55, 75, 100]) assert.ok(isOpacity(value));
  for (const value of ['75', 54, 101, 99.5, null, [], NaN, Infinity, true]) assert.equal(isOpacity(value), false);
});

function transport(run) {
  const calls = [];
  const browserPeer = {};
  const handler = makeHandler({ browserPeer, admit(req) { return req.admission ?? { peer: browserPeer }; } }, {
    set(opacity) { calls.push(opacity); return Promise.resolve(run ?? 'ok'); },
  });
  async function request({ ip = '127.0.0.1', headers, admission, method = 'POST', content = '75' } = {}) {
    const req = Object.assign(Readable.from([Buffer.from(content)]), {
      socket: { remoteAddress: ip }, method, admission,
      headers: { 'x-dsh-window-opacity': '1', 'content-type': 'application/json', ...headers },
    });
    const response = {};
    await handler(req, {
      writeHead(status, fields) { Object.assign(response, { status, fields }); },
      end(body) { response.body = JSON.parse(body); },
    });
    return response;
  }
  return { calls, request };
}

test('handler rejects unauthenticated, cross-boundary and ordinary browser requests before touching the bridge', async () => {
  const { request, calls } = transport();
  const denied = [
    [{ ip: '192.0.2.8' }, 403], [{ admission: { rejection: 401 } }, 401],
    [{ admission: { peer: {} } }, 403], [{ headers: { origin: 'http://127.0.0.1:11772' } }, 403],
    [{ headers: { 'sec-fetch-site': 'same-origin' } }, 403], [{ headers: { 'x-dsh-window-opacity': undefined } }, 403],
    [{ method: 'GET' }, 405], [{ headers: { 'content-type': 'text/plain' } }, 415],
  ];
  for (const [options, code] of denied) assert.equal((await request(options)).status, code);
  assert.deepEqual(calls, []);
});

test('handler validates a bounded numeric body and only acknowledges actual bridge success', async () => {
  const { request, calls } = transport();
  for (const content of ['54', '101', '55.5', '"75"', '{"pid":23}', 'x', ' '.repeat(65) + '75']) {
    assert.equal((await request({ content })).status, 400);
  }
  assert.deepEqual(calls, []);
  const result = await request({ content: '67' });
  assert.equal(result.status, 200);
  assert.equal(result.fields['Cache-Control'], 'no-store');
  assert.deepEqual(result.body, { opacity: 67 });
  assert.deepEqual(calls, [67]);
  const busy = await transport('busy').request();
  assert.equal(busy.status, 409);
  const unsupported = await transport('unsupported').request();
  assert.equal(unsupported.status, 503);
  assert.deepEqual(unsupported.body, { code: 'unsupported' });
});

function fakeLauncher() {
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill() { this.emit('close'); } });
  const calls = [];
  let eof = false;
  child.stdin.on('data', chunk => calls.push(String(chunk)));
  child.stdin.once('end', () => { eof = true; child.emit('close', 0); });
  const launch = (file, args, options) => {
    assert.equal(file, 'absolute-helper');
    assert.deepEqual(args, ['123', 'app.exe']);
    assert.equal(options.windowsHide, true);
    assert.equal(options.shell, undefined);
    return child;
  };
  return { child, calls, launch, get eof() { return eof; } };
}

test('native bridge is lazy, validates values, serializes writes and requests EOF on disposal', async () => {
  const fake = fakeLauncher();
  const bridge = createBridge('absolute-helper', ['123', 'app.exe'], fake.launch);
  try {
    assert.equal(await bridge.set(40), 'invalid');
    assert.deepEqual(fake.calls, []);
    const set = bridge.set(70);
    assert.equal(await bridge.set(80), 'busy');
    assert.deepEqual(fake.calls, ['70\n']);
    fake.child.stdout.write('OK\r\n');
    assert.equal(await set, 'ok');
    const reset = bridge.set(100);
    fake.child.stdout.write('OK\n');
    assert.equal(await reset, 'ok');
    assert.deepEqual(fake.calls, ['70\n', '100\n']);
  } finally { await bridge.close(); }
  assert.equal(fake.eof, true);
  assert.equal(await bridge.set(70), 'unavailable');
});

test('native bridge does not acknowledge helper failures or out-of-protocol output', async () => {
  const fake = fakeLauncher();
  const bridge = createBridge('absolute-helper', ['123', 'app.exe'], fake.launch);
  try {
    const set = bridge.set(70);
    fake.child.stdout.write('ERR failed\n');
    assert.equal(await set, 'failed');
    const set2 = bridge.set(80);
    fake.child.stdout.write('Unexpected output\n');
    assert.equal(await set2, 'failed');
  } finally { await bridge.close(); }
  assert.equal(fake.eof, true);
});

test('a helper crash after a possible write blocks unverified reset and reports failed rollback', async () => {
  const fake = fakeLauncher();
  const bridge = createBridge('absolute-helper', ['123', 'app.exe'], fake.launch);
  const written = bridge.set(70);
  fake.child.emit('close', 1);
  assert.equal(await written, 'restart');
  assert.equal(await bridge.set(100), 'restart');
  assert.equal(await bridge.close(), false);
});

test('a fresh reset still checks the native helper for a stranded window lease', async () => {
  const fake = fakeLauncher();
  const bridge = createBridge('absolute-helper', ['123', 'app.exe'], fake.launch);
  const reset = bridge.set(100);
  assert.deepEqual(fake.calls, ['100\n']);
  fake.child.stdout.write('ERR failed\n');
  assert.equal(await reset, 'failed');
  assert.equal(await bridge.close(), true);
});

test('metadata is bilingual and packed entry ids match', async () => {
  const load = path => readFile(new URL(path, import.meta.url), 'utf8');
  const manifest = JSON.parse(await load('../package.json'));
  const [patch, client, zh, en] = await Promise.all(['../cordis.patch.yml', '../client.js', '../locale/zh.json', '../locale/en.json'].map(load));
  assert.equal(manifest.dsh.bundle.patch, './cordis.patch.yml');
  assert.ok(patch.includes(manifest.name));
  assert.ok(client.includes(`id: '${manifest.name}'`));
  for (const contents of [en, zh]) {
    const { meta } = JSON.parse(contents);
    assert.ok(meta.title && meta.description.includes('55–100%'));
  }
});
