// The TCP relay to the R host (and the Python host with KRASL_TRANSPORT=tcp) listens on a random
// 127.0.0.1 port. Any local process can connect to it, so the relay must only trust the host that
// presents its per-process token. These tests race rogue clients against the real host.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import net from 'node:net';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findRscript } from '../src/runtime/node/transport.js';

const here = dirname(fileURLToPath(import.meta.url));
const cli = join(here, '..', 'bin', 'krasl.js');
const has = (cmd: string, args: string[]) => { try { return spawnSync(cmd, args, { encoding: 'utf8' }).status === 0; } catch { return false; } };
const pythonOk = has(process.env.KRASL_PYTHON || (process.platform === 'win32' ? 'python' : 'python3'), ['-c', 'pass']);
const rOk = findRscript().some(([cmd]) => has(cmd, ['-e', 'if (!requireNamespace("jsonlite", quietly = TRUE)) quit(status = 1)']));

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function raceRogues(program: string, extraEnv?: NodeJS.ProcessEnv) {
  const dir = mkdtempSync(join(tmpdir(), 'krasl-auth-'));
  const portFile = join(dir, 'port');
  const marker = join(dir, 'pwned');
  const src = join(dir, 'main.krasl');
  writeFileSync(src, program);
  const child = spawn(process.execPath, [cli, src], {
    env: { ...process.env, ...extraEnv, KRASL_DEBUG_BRIDGE_PORT_FILE: portFile },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  const exited = new Promise((r) => child.on('exit', (code) => r(code)));
  try {
    const until = Date.now() + 60000;
    while (!existsSync(portFile) || !readFileSync(portFile, 'utf8')) {
      assert.ok(Date.now() < until, 'relay never published its port');
      await sleep(20);
    }
    const port = Number(readFileSync(portFile, 'utf8'));
    const payload = [
      JSON.stringify({ op: 'out', fd: 1, data: 'PWNED\n' }),
      JSON.stringify({ id: 1, op: 'eval', code: `require('fs').writeFileSync(${JSON.stringify(marker)}, 'x')` }),
    ].join('\n') + '\n';
    const rogue = (first: string) => new Promise((resolve) => {
      const s = net.connect(port, '127.0.0.1', () => s.write(first + payload));
      s.on('error', () => {});
      s.on('close', () => resolve('closed'));
      setTimeout(() => { s.destroy(); resolve('still open'); }, 8000);
    });
    // no token at all, and a wrong token of the right length
    const results = await Promise.all([rogue(''), rogue('0'.repeat(64) + '\n')]);
    assert.deepEqual(results, ['closed', 'closed'], 'the relay must drop unauthenticated clients');
    // a silent client must not keep the real host out either
    const silent = net.connect(port, '127.0.0.1');
    silent.on('error', () => {});
    await new Promise((r) => silent.on('connect', r));
    rmSync(portFile); // let the real host start
    const code = await exited;
    silent.destroy();
    return { code, out: out.replace(/\r\n/g, '\n'), pwned: existsSync(marker) };
  } finally {
    child.kill();
    rmSync(dir, { recursive: true, force: true });
  }
}

test('R bridge relay rejects clients without the host token', { skip: rOk ? false : 'R not installed', timeout: 120000 }, async () => {
  const r = await raceRogues('r> x <- 41\nprint("r:", r`x + 1`)\n', {});
  assert.equal(r.pwned, false);
  assert.ok(!r.out.includes('PWNED'), r.out);
  assert.equal(r.out, 'r: 42\n');
  assert.equal(r.code, 0);
});

test('Python TCP bridge relay rejects clients without the host token', { skip: pythonOk ? false : 'python not installed', timeout: 120000 }, async () => {
  const r = await raceRogues('py> x = 41\nprint("py:", py`x + 1`)\n', { KRASL_TRANSPORT: 'tcp' });
  assert.equal(r.pwned, false);
  assert.ok(!r.out.includes('PWNED'), r.out);
  assert.equal(r.out, 'py: 42\n');
  assert.equal(r.code, 0);
});
