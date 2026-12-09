// Browser bundles only pay for the languages they use: the browser runtime loads each language
// backend on demand, and a bundled module that uses no foreign language carries none of them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';
import { compile } from '../src/compiler/index.js';

const src = (p: string) => fileURLToPath(new URL(`../src/${p}`, import.meta.url));
const GLUE_WASM = fileURLToPath(new URL('../../../../../node_modules/wasmoon/dist/glue.wasm', import.meta.url));

test('runtime/browser.js imports no language backend statically', () => {
  const code = readFileSync(src('runtime/browser.js'), 'utf8');
  const statics = [...code.matchAll(/^import\s.*?from\s+['"]([^'"]+)['"]/gm)].map((m) => m[1]);
  assert.deepEqual(statics.sort(), ['../config/normalize.js', './core.js']);
  for (const lang of ['python', 'r', 'lua']) assert.match(code, new RegExp(`import\\('\\./browser/${lang}\\.js'\\)`));
  // the core never needs the Python/R bridge
  assert.doesNotMatch(readFileSync(src('runtime/core.js'), 'utf8'), /from '\.\/remote\.js'/);
  // the in-browser compiler does not import sucrase statically
  const entry = readFileSync(src('browser.js'), 'utf8');
  assert.doesNotMatch(entry, /^import .*compiler\/(index|ts)\.js/m);
  assert.doesNotMatch(readFileSync(src('compiler/compile.js'), 'utf8'), /from '(sucrase|\.\/ts\.js)'/);
});

test('backends load on first use only; disabled languages never load', async () => {
  const rt: typeof import('../src/runtime/browser.js') = await import(pathToFileURL(src('runtime/browser.js')).href);
  assert.deepEqual(rt.loadedBackends(), { modules: [], started: [], fetched: [] });
  rt.configure({ wasmoonWasmUrl: GLUE_WASM, languages: { python: false } });
  assert.deepEqual(rt.config.disabled, ['py']);
  await rt.ready(['lua']);
  assert.deepEqual(rt.loadedBackends().fetched, ['lua']);
  assert.equal(rt.backend('lua').lang, 'lua');
  await assert.rejects(rt.ready(['py']), /Python is disabled by the Krasl configuration/);
  assert.deepEqual(rt.loadedBackends().fetched, ['lua']); // the Pyodide glue was never imported
  assert.throws(() => rt.backend('r'), /R is not loaded yet/);
  // preload() never throws, it reports
  const lines: string[] = [];
  rt.setOutput((s) => { lines.push(s); });
  await rt.preload(['py']);
  assert.match(lines.join(''), /could not preload Python/);
});

test('provideBackend() makes a backend available without a dynamic import (eager)', async () => {
  const rt = await import(pathToFileURL(src('runtime/browser.js')).href + '?eager');
  let created = 0;
  rt.provideBackend('r', { create: async () => { created++; return { lang: 'r', prepare: async () => {}, exec() {}, use() {}, evalSource() {} }; } });
  await rt.ready(['r'], rt.module('file:///test.krasl', []));
  await rt.ready(['r']);
  assert.equal(created, 1);
  assert.deepEqual(rt.loadedBackends().fetched, []);
  assert.deepEqual(rt.loadedBackends().started, ['r']);
});

async function bundleForBrowser(krasl: string) {
  const esbuild = await import('esbuild');
  const dir = mkdtempSync(join(tmpdir(), 'krasl-lazy-'));
  try {
    const file = join(dir, 'app.krasl');
    const { code } = compile(krasl, { file, runtimeUrl: pathToFileURL(src('runtime/browser.js')).pathname.replace(/^\/(\w:)/, '$1'), asyncLangs: ['r'] });
    writeFileSync(join(dir, 'app.js'), code);
    const res = await esbuild.build({
      entryPoints: [join(dir, 'app.js')], bundle: true, splitting: true, format: 'esm', platform: 'browser', target: 'es2022',
      minify: true, write: false, outdir: join(dir, 'out'), metafile: true, logLevel: 'silent',
      external: ['fs', 'path', 'child_process', 'crypto', 'url', 'module', 'node:*'],
    });
    const entry = res.outputFiles.find((f) => /app\.js$/.test(f.path));
    const statics = new Set<string>();
    const walk = (p: string): void => { const o = res.metafile.outputs[p]; for (const i of o.imports) if (i.kind === 'import-statement' && !statics.has(i.path)) { statics.add(i.path); if (res.metafile.outputs[i.path]) walk(i.path); } };
    const entryKey = Object.keys(res.metafile.outputs).find((k) => /app\.js$/.test(k));
    assert.ok(entry && entryKey);
    walk(entryKey);
    const initial = [entryKey, ...statics].filter((k) => res.metafile.outputs[k]);
    const inputsOf = (keys: string[]) => keys.flatMap((k) => Object.keys(res.metafile.outputs[k].inputs));
    const initialBytes = res.outputFiles.filter((f) => initial.some((k) => f.path.replace(/\\/g, '/').endsWith(k.replace(/^.*?out\//, 'out/')))).reduce((n, f) => n + gzipSync(f.contents).length, 0);
    return { entry: entry.text, initialInputs: inputsOf(initial), allInputs: Object.keys(res.metafile.inputs), initialBytes };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test('a bundled pure-Krasl module carries no language backend', async () => {
  const b = await bundleForBrowser('let xs = [1, 2, 3]\nprint(sum(xs))\n');
  const initial = b.initialInputs.join('\n');
  for (const heavy of ['hosts/sources.js', 'runtime/remote.js', 'runtime/lua.js', 'browser/python.js', 'browser/r.js', 'wasmoon', 'sucrase', 'compiler/']) {
    assert.ok(!initial.includes(heavy), `${heavy} must not be in the initial chunk`);
  }
  assert.doesNotMatch(b.entry, /start_inproc|LuaFactory/);
  assert.ok(b.initialBytes > 2000 && b.initialBytes < 14000, `initial JS should be small, got ${b.initialBytes} bytes gzipped`);
});

test('a bundled Lua module loads the Lua glue lazily and never includes Python/R', async () => {
  const b = await bundleForBrowser('let t = lua`1 + 1`\nprint(t)\n');
  assert.ok(!b.initialInputs.some((i) => /runtime\/lua\.js|wasmoon/.test(i)), 'Lua glue is a lazy chunk');
  assert.ok(b.allInputs.some((i) => /runtime\/lua\.js/.test(i)), 'Lua glue is still part of the bundle');
  assert.ok(!b.initialInputs.some((i) => /hosts\/sources\.js|runtime\/remote\.js/.test(i)), 'no Python bridge in the initial chunk');
});
