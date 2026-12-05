// CLI behavior: `krasl prog.krasl | head` must exit quietly when stdout is closed early.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const cli = join(here, '..', 'bin', 'krasl.js');
const has = (cmd, args) => { try { return spawnSync(cmd, args, { encoding: 'utf8' }).status === 0; } catch { return false; } };
const pythonOk = has(process.env.KRASL_PYTHON || (process.platform === 'win32' ? 'python' : 'python3'), ['-c', 'pass']);

async function closeEarly(program) {
  const dir = mkdtempSync(join(tmpdir(), 'krasl-epipe-'));
  try {
    writeFileSync(join(dir, 'main.krasl'), program);
    const child = spawn(process.execPath, [cli, join(dir, 'main.krasl')], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d; });
    const exited = new Promise((r) => child.on('exit', (code) => r(code)));
    await new Promise((r) => child.stdout.once('data', r)); // like `head`: read a bit, then hang up
    child.stdout.destroy();
    const code = await exited;
    return { code, stderr };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test('closing stdout early exits with code 0 and no EPIPE crash', { timeout: 60000 }, async () => {
  const r = await closeEarly('for i in range(2000000) { print("line", i) }\n');
  assert.equal(r.stderr, '');
  assert.equal(r.code, 0);
});

test('closing stdout early while Python output is forwarded', { skip: pythonOk ? false : 'python not installed', timeout: 60000 }, async () => {
  const r = await closeEarly('py {\nfor i in range(100000):\n    print("py line", i)\n}\n');
  assert.equal(r.stderr, '');
  assert.equal(r.code, 0);
});
