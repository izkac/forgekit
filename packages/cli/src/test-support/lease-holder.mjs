import fs from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const MODULE_URL = pathToFileURL(fileURLToPath(new URL('../lib/lease.mjs', import.meta.url))).href;
/** A test that fails before calling release() must not hang its file forever. */
const SAFETY_RELEASE_MS = 60_000;

/**
 * Another process takes lease `name` through the module and holds it until the test calls
 * `release()` — never on a timer, so the test's own work after `held` (git and CLI spawns,
 * slow under load) cannot outlast the hold. `release()` is synchronous (it creates a file
 * the child polls for), so it also works from inside a blocking `acquireLease` notify
 * callback. With `releasedAt`, the child writes Date.now() there just before releasing.
 *
 * @param {{ cwd: string, name?: string, slug?: string, sessionId?: string, releasedAt?: string | null }} args
 */
export function holdLeaseInChild({ cwd, name = 'db', slug = 'child-holder', sessionId = 'child-sess', releasedAt = null }) {
  const go = path.join(fs.mkdtempSync(path.join(tmpdir(), 'forge-hold-')), 'go');
  const code = `
    const fs = require('node:fs');
    import(${JSON.stringify(MODULE_URL)}).then(({ acquireLease }) => {
      const release = acquireLease({ cwd: ${JSON.stringify(cwd)}, name: ${JSON.stringify(name)}, sessionId: ${JSON.stringify(sessionId)}, slug: ${JSON.stringify(slug)}, pollMs: 25, notify: () => {} });
      console.log('held');
      const t0 = Date.now();
      const timer = setInterval(() => {
        if (!fs.existsSync(${JSON.stringify(go)}) && Date.now() - t0 < ${SAFETY_RELEASE_MS}) return;
        clearInterval(timer);
        ${releasedAt ? `fs.writeFileSync(${JSON.stringify(releasedAt)}, String(Date.now()));` : ''}
        release();
      }, 10);
    });
  `;
  const child = spawn(process.execPath, ['-e', code], { stdio: ['ignore', 'pipe', 'inherit'] });
  const exited = new Promise((resolve) => child.on('exit', resolve));
  const held = new Promise((resolve, reject) => {
    child.stdout.on('data', (d) => {
      if (String(d).includes('held')) resolve();
    });
    child.on('exit', () => reject(new Error('child exited before holding the lease')));
  });
  const release = () => fs.writeFileSync(go, '');
  return { child, held, exited, release };
}

/**
 * Run `fn` and call `onWait` the moment it prints a lease "waiting" notice to stderr — i.e. once
 * a code path with the default notify is really blocked on a held lease.
 *
 * @template T
 * @param {() => void} onWait
 * @param {() => T} fn
 * @returns {{ result: T, waited: boolean }}
 */
export function onLeaseWait(onWait, fn) {
  const write = process.stderr.write;
  let waited = false;
  process.stderr.write = function (chunk, ...rest) {
    if (!waited && /\[forge\] lease \S+ held by .* — waiting;/.test(String(chunk))) {
      waited = true;
      onWait();
    }
    return write.call(this, chunk, ...rest);
  };
  try {
    return { result: fn(), waited };
  } finally {
    process.stderr.write = write;
  }
}
