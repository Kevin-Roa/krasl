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
const has = (cmd: string, args: string[]) => { try { return spawnSync(cmd, args, { encoding: 'utf8' }).status === 0; } catch { return false; } };
const pythonOk = has(process.env.KRASL_PYTHON || (process.platform === 'win32' ? 'python' : 'python3'), ['-c', 'pass']);

async function closeEarly(program: string) {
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

function assertQuietBrokenPipe(code: string) {
  // Node can report a closed stdout reader as ECONNRESET or ENOTCONN on a socket-backed pipe.
  const preload = `process.stdout.write = function () {
    this.destroy(Object.assign(new Error('write ${code}'), { code: ${JSON.stringify(code)}, syscall: 'write' }));
    return false;
  };`;
  const args = ['--import', 'data:text/javascript,' + encodeURIComponent(preload),
    cli, '--no-config', 'eval', 'print("output")'];
  const result = spawnSync(process.execPath, args, { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
}

test('a reset on stdout also exits quietly', () => {
  assertQuietBrokenPipe('ECONNRESET');
});

test('a hangup reported as ENOTCONN also exits quietly', () => {
  assertQuietBrokenPipe('ENOTCONN');
});

test('krasl check reports type errors with their position and exits with 1', () => {
  const dir = mkdtempSync(join(tmpdir(), 'krasl-check-'));
  try {
    writeFileSync(join(dir, 'ok.krasl'), 'let n: int = 1\nprint(n)\n');
    writeFileSync(join(dir, 'bad.krasl'), 'fn area(w: num, h: num) -> num => w * h\nprint(area(2, "3"))\nlet p: Pointt = nil\n');
    const ok = spawnSync(process.execPath, [cli, '--no-config', 'check', join(dir, 'ok.krasl')], { encoding: 'utf8' });
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /ok\.krasl: ok/);
    const bad = spawnSync(process.execPath, [cli, '--no-config', 'check', join(dir, 'bad.krasl')], { encoding: 'utf8' });
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /bad\.krasl:2:15 .*error.* Argument of type 'str' is not assignable to parameter of type 'num'/);
    assert.match(bad.stderr, /bad\.krasl:3:8 .*warning.* Cannot find type 'Pointt'/);
    assert.match(bad.stderr, /1 error, 1 warning/);
    // --no-types only checks syntax; --strict turns unknown types into errors
    assert.equal(spawnSync(process.execPath, [cli, '--no-config', 'check', '--no-types', join(dir, 'bad.krasl')]).status, 0);
    const strict = spawnSync(process.execPath, [cli, '--no-config', 'check', '--strict', join(dir, 'bad.krasl')], { encoding: 'utf8' });
    assert.match(strict.stderr, /2 errors, 0 warnings/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
