// End-to-end tests: every test/fixtures/*.krasl program must print exactly its .out file.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findRscript } from '../src/runtime/node/transport.js';

const here = dirname(fileURLToPath(import.meta.url));
const cli = join(here, '..', 'bin', 'krasl.js');
const dir = join(here, '../../../test/fixtures');

const has = (cmd: string, args: string[]) => { try { return spawnSync(cmd, args, { encoding: 'utf8' }).status === 0; } catch { return false; } };
const pythonOk = has(process.env.KRASL_PYTHON || (process.platform === 'win32' ? 'python' : 'python3'), ['-c', 'import numpy']);
const rOk = findRscript().some(([cmd]) => has(cmd, ['-e', 'if (!requireNamespace("jsonlite", quietly = TRUE)) quit(status = 1)']));
const needs: Partial<Record<string, boolean>> = { python: pythonOk, r: rOk, polyglot: pythonOk && rOk, edge: pythonOk && rOk };

for (const f of readdirSync(dir).filter((x) => x.endsWith('.krasl')).sort()) {
  const name = f.replace(/\.krasl$/, '');
  const skip = needs[name] === false ? `${name} toolchain not installed` : false;
  test(`fixture ${name}`, { skip, timeout: 120000 }, () => {
    const r = spawnSync(process.execPath, [cli, join(dir, f)], { encoding: 'utf8', cwd: dir });
    const expected = readFileSync(join(dir, name + '.out'), 'utf8').replace(/\r\n/g, '\n');
    const actual = (r.stdout + r.stderr).replace(/\r\n/g, '\n');
    assert.equal(actual, expected);
    assert.equal(r.status, 0);
  });
}
