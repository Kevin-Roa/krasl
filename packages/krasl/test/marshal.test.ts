// Marshalling foreign data into JS must never let a "__proto__" key replace an object's prototype
// (prototype pollution): it has to arrive as an ordinary own property.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findRscript } from '../src/runtime/node/transport.js';
import { setOwn } from '../src/runtime/shared.js';

const here = dirname(fileURLToPath(import.meta.url));
const cli = join(here, '..', 'bin', 'krasl.js');
const has = (cmd: string, args: string[]) => { try { return spawnSync(cmd, args, { encoding: 'utf8' }).status === 0; } catch { return false; } };
const pythonOk = has(process.env.KRASL_PYTHON || (process.platform === 'win32' ? 'python' : 'python3'), ['-c', 'pass']);
const rOk = findRscript().some(([cmd]) => has(cmd, ['-e', 'if (!requireNamespace("jsonlite", quietly = TRUE)) quit(status = 1)']));

const CHECK = 'let check = js`(name, d) => console.log(name, Object.hasOwn(d, "__proto__"), Object.getPrototypeOf(d) === Object.prototype, JSON.stringify(d.__proto__), d.polluted === undefined, ({}).polluted === undefined)`\n';

function run(lines: string[]) {
  const dir = mkdtempSync(join(tmpdir(), 'krasl-proto-'));
  try {
    writeFileSync(join(dir, 'main.krasl'), CHECK + lines.join('\n') + '\n');
    const r = spawnSync(process.execPath, [cli, join(dir, 'main.krasl')], { encoding: 'utf8', timeout: 60000 });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.replace(/\r\n/g, '\n');
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

const ok = (name: string) => `${name} true true {"polluted":1} true true\n`;

test('setOwn defines "__proto__" as an own property', () => {
  const o = setOwn({}, '__proto__', { polluted: 1 });
  assert.equal(Object.getPrototypeOf(o), Object.prototype);
  assert.ok(Object.hasOwn(o, '__proto__'));
  assert.ok(!('polluted' in o));
  assert.deepEqual(Object.keys(o), ['__proto__']);
});

test('Lua tables and Krasl copies with a "__proto__" key', () => {
  const out = run([
    'check("lua", tojs(lua`{["__proto__"] = {polluted = 1}, a = 1}`))',
    'check("copy", deepcopy(tojs(lua`{["__proto__"] = {polluted = 1}}`)))',
  ]);
  assert.equal(out, ok('lua') + ok('copy'));
});

test('Python dicts with a "__proto__" key', { skip: pythonOk ? false : 'python not installed', timeout: 60000 }, () => {
  const out = run([
    'check("py", tojs(py`{"__proto__": {"polluted": 1}, "a": 1}`))',
    'check("py$", tojs(py`{"__proto__": {"polluted": 1}, "$a": 1}`))',
  ]);
  assert.equal(out, ok('py') + ok('py$'));
});

test('R named lists with a "__proto__" name', { skip: rOk ? false : 'R not installed', timeout: 60000 }, () => {
  assert.equal(run(['check("r", tojs(r`list("__proto__" = list(polluted = 1), a = 1)`))']), ok('r'));
});
