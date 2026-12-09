// Every program in examples/ must run to completion (needs Python with numpy and matplotlib, and R).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findRscript } from '../src/runtime/node/transport.js';

const here = dirname(fileURLToPath(import.meta.url));
const dir = join(here, '..', '..', '..', '..', '..', 'examples');
const cli = join(here, '..', 'bin', 'krasl.js');
const has = (cmd: string, args: string[]) => { try { return spawnSync(cmd, args, { encoding: 'utf8' }).status === 0; } catch { return false; } };
const ok = has(process.env.KRASL_PYTHON || (process.platform === 'win32' ? 'python' : 'python3'), ['-c', 'import numpy, matplotlib']) &&
  findRscript().some(([cmd]) => has(cmd, ['-e', 'if (!requireNamespace("jsonlite", quietly = TRUE)) quit(status = 1)']));

for (const f of readdirSync(dir).filter((x) => x.endsWith('.krasl')).sort()) {
  test(`example ${f}`, { skip: ok ? false : 'python+numpy+matplotlib and R required', timeout: 120000 }, () => {
    const r = spawnSync(process.execPath, [cli, join(dir, f)], { encoding: 'utf8', cwd: dir });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(r.stdout.length > 0);
  });
}
