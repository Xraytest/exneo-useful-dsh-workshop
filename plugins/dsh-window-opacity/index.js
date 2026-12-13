import { win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBridge, isOpacity } from './bridge.js';

export const inject = ['connection', 'webServer'];
const endpoint = '/local-dsh-window-opacity';
const program = fileURLToPath(new URL('./native/WindowOpacity.exe', import.meta.url));
const isLoopback = ip => ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';

export function isDesktopHost(proc = process) {
  return proc.platform === 'win32' && proc.connected && !!proc.versions.electron
    && proc.ppid > 0 && win32.basename(proc.execPath).toLowerCase() === 'deepseek harness.exe'
    && /[\\/]@deepseek-ai[\\/]dsh-desktop-host[\\/]lib[\\/]index\.js$/i.test(proc.argv[1] ?? '');
}

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function readOpacity(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > 64) { req.resume(); return undefined; }
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (isOpacity(value)) return value;
  } catch { /* malformed value */ }
}

export function makeHandler(connection, bridge) {
  return async (req, res) => {
    if (!isLoopback(req.socket.remoteAddress)) return json(res, 403, { code: 'unavailable' });
    const admission = connection.admit(req);
    if ('rejection' in admission) return json(res, admission.rejection, { code: 'unavailable' });
    // Desktop's dsh-app://app carrier strips Origin and Sec-Fetch-Site in the
    // Electron main process. Ordinary browser POSTs carry one or both. This
    // is defense in depth, never a substitute for Connection authentication.
    if (admission.peer !== connection.browserPeer || req.headers.origin !== undefined
      || req.headers['sec-fetch-site'] !== undefined || req.headers['x-dsh-window-opacity'] !== '1') {
      return json(res, 403, { code: 'unavailable' });
    }
    if (req.method !== 'POST') return json(res, 405, { code: 'invalid' });
    if (req.headers['content-type'] !== 'application/json') return json(res, 415, { code: 'invalid' });
    const value = await readOpacity(req);
    if (value === undefined) return json(res, 400, { code: 'invalid' });
    if (res.destroyed) return;
    const code = await bridge.set(value);
    return code === 'ok' ? json(res, 200, { opacity: value }) : json(res, code === 'busy' ? 409 : 503, { code });
  };
}

export function apply(ctx) {
  if (!isDesktopHost()) return;
  ctx.effect(() => {
    const bridge = createBridge(program, [String(process.ppid), process.execPath]);
    const unregister = ctx.webServer.register({
      kind: 'exact', path: endpoint, handler: makeHandler(ctx.connection, bridge),
    });
    return async () => {
      try { unregister(); }
      finally {
        if (!await bridge.close()) console.warn('[window-opacity] Native restoration was not confirmed. Fully exit DSH to reset the window.');
      }
    };
  });
}
