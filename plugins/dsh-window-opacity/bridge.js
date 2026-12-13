import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

const waitLimit = 3000;
export const isOpacity = value => Number.isInteger(value) && value >= 55 && value <= 100;

export function createBridge(file, args, launch = spawn) {
  let worker;
  let pending;
  let closed = false;
  let restorationUnknown = false;

  function settle(value) {
    const job = pending;
    if (job) {
      pending = undefined;
      clearTimeout(job.timer);
      job.resolve(value);
    }
  }

  function stop(child) {
    if (!child) return Promise.resolve(true);
    if (child.stopping) return child.stopping;
    child.stopping = new Promise(resolve => {
      // EOF tells the helper to restore its original Win32 state.
      const timer = setTimeout(() => {
        if (child.wrote) restorationUnknown = true;
        child.kill();
        resolve(false);
      }, waitLimit);
      child.once('close', code => {
        clearTimeout(timer);
        resolve(code === 0);
      });
      child.stdin.end();
    });
    return child.stopping;
  }

  function start() {
    const child = launch(file, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    worker = child;
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    const lost = () => {
      if (worker !== child || child.stopping) return;
      if (pending) clearTimeout(pending.timer);
      void stop(child).then(() => {
        if (worker === child) settle(restorationUnknown ? 'restart' : 'failed');
      });
    };
    child.fail = lost;
    child.on('error', lost);
    child.stdin.on('error', lost);
    child.stdout.on('error', lost);
    lines.on('error', lost);
    child.once('close', code => {
      lines.close();
      if (worker !== child) return;
      worker = undefined;
      // Exit zero means the helper confirmed rollback; a crash or hard kill after
      // a possible write can otherwise leave the current window translucent.
      if (child.wrote && code !== 0) restorationUnknown = true;
      settle(restorationUnknown ? 'restart' : 'failed');
    });
    lines.on('line', line => {
      if (worker !== child || !pending || child.stopping) return;
      switch (line) {
        case 'OK':
          if (pending.value === 100) child.wrote = false;
          settle('ok');
          break;
        case 'ERR unavailable': settle('unavailable'); break;
        case 'ERR unsupported': settle('unsupported'); break;
        case 'ERR failed': settle('failed'); break;
        default: lost();
      }
    });
    return child;
  }

  return {
    set(value) {
      if (!isOpacity(value)) return Promise.resolve('invalid');
      if (closed) return Promise.resolve('unavailable');
      if (restorationUnknown) return Promise.resolve('restart');
      if (pending || worker?.stopping) return Promise.resolve('busy');
      let child;
      try { child = worker ?? start(); }
      catch { return Promise.resolve('failed'); }
      return new Promise(resolve => {
        const timer = setTimeout(child.fail, waitLimit);
        pending = { resolve, timer, value };
        if (value < 100) child.wrote = true;
        child.stdin.write(`${value}\n`, error => { if (error) child.fail(); });
      });
    },
    async close() {
      closed = true;
      settle('unavailable');
      const restored = worker ? await stop(worker) : !restorationUnknown;
      return restored && !restorationUnknown;
    },
  };
}
