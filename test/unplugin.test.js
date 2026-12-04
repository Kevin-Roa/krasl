// unplugin-krasl: bundle test/bundle/main.krasl with every supported bundler, then run each bundle.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const expected = 'BUNDLED! 20\nlua: A F\npy: 4.472\njs: c.txt\njsx: p 20\n';
const pythonOk = spawnSync(process.env.KRASL_PYTHON || (process.platform === 'win32' ? 'python' : 'python3'), ['-c', 'pass']).status === 0;
const bundlers = ['esbuild', 'rollup', 'rolldown', 'vite', 'webpack', 'rspack', 'rsbuild', 'farm'];

for (const name of bundlers) {
  test(`unplugin-krasl ${name}`, { skip: pythonOk ? false : 'python not installed', timeout: 180000 }, () => {
    const b = spawnSync(process.execPath, [join(here, 'bundle', 'build.js'), name], { encoding: 'utf8' });
    const line = b.stdout.split('\n').find((l) => l.startsWith(name + ' '));
    assert.ok(line && !line.includes('FAILED'), `${name} build failed:\n${b.stdout}\n${b.stderr}`);
    const out = line.slice(name.length + 1).trim();
    const r = spawnSync(process.execPath, [out], { encoding: 'utf8' });
    assert.equal((r.stdout + r.stderr).replace(/\r\n/g, '\n'), expected);
  });
}
