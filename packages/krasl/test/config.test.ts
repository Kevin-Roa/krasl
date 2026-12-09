// Krasl configuration: normalization, krasl.config.* discovery, disabled languages, CLI integration.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { CompileOptions } from '../src/compiler/index.js';
import type { KraslConfig, TsTransform } from '../src/config-types.js';
import { compile, KraslSyntaxError } from '../src/compiler/index.js';
import { compile as compileCore } from '../src/compiler/compile.js';
import { defineConfig } from '../src/config.js';
import { normalizeConfig, mergeConfig, browserRuntimeOptions, nodeRuntimeOptions, compileOptions, eagerLanguages, DEFAULTS } from '../src/config/normalize.js';
import { loadConfig, loadConfigSync, findConfigFile, unsafeConfigReason } from '../src/config/load.js';

const CLI = fileURLToPath(new URL('../bin/krasl.js', import.meta.url));
const tmp = () => mkdtempSync(join(tmpdir(), 'krasl-config-'));

// ---------------------------------------------------------------- normalization
test('normalizeConfig maps language aliases and boolean shorthands', () => {
  const n = normalizeConfig({ languages: { python: false, typescript: { transform: 'none' }, R: { packages: ['dplyr'] }, javascript: true } });
  assert.deepEqual(n.languages, { py: { enabled: false }, ts: { transform: 'none' }, r: { packages: ['dplyr'] }, js: { enabled: true } });
});

test('normalizeConfig rejects unknown languages and bad load values', () => {
  assert.throws(() => normalizeConfig({ languages: { cobol: true } } as unknown as KraslConfig), /unknown language 'cobol'/);
  assert.throws(() => normalizeConfig({ languages: { lua: { load: 'sometimes' } } } as unknown as KraslConfig), /'lazy' or 'eager'/);
  assert.throws(() => normalizeConfig({ languages: [] } as unknown as KraslConfig), /must be an object/);
});

test('mergeConfig merges per language (later wins) and keeps other keys', () => {
  const m = mergeConfig(
    { languages: { python: { packages: ['numpy'], pyodide: { version: '1' } } }, npmCdn: 'https://a/' },
    { languages: { py: { load: 'eager', pyodide: { indexURL: '/py/' } } } },
  );
  assert.deepEqual(m.languages.py, { packages: ['numpy'], load: 'eager', pyodide: { version: '1', indexURL: '/py/' } });
  assert.equal(m.npmCdn, 'https://a/');
});

test('defineConfig is the identity', () => {
  const c = { languages: { r: false } };
  assert.equal(defineConfig(c), c);
});

test('browserRuntimeOptions derives engine URLs and flags', () => {
  assert.deepEqual(browserRuntimeOptions({}), {});
  assert.deepEqual(browserRuntimeOptions({ languages: { python: { pyodide: { version: '0.27.0' } } } }), { pyodideUrl: 'https://cdn.jsdelivr.net/pyodide/v0.27.0/full/pyodide.mjs' });
  const o = browserRuntimeOptions({
    npmCdn: 'https://cdn.jsdelivr.net/npm',
    languages: {
      python: { pyodide: { indexURL: '/pyodide' }, packages: ['numpy'], autoInstall: false },
      r: { webr: { baseUrl: '/webr/' }, packages: ['dplyr'] },
      lua: { wasmUrl: '/glue.wasm' },
      javascript: false,
    },
  });
  assert.equal(o.pyodideUrl, '/pyodide/pyodide.mjs');
  assert.deepEqual(o.pyodideOptions, { indexURL: '/pyodide/' });
  assert.deepEqual(o.pythonPackages, ['numpy']);
  assert.equal(o.pythonAutoInstall, false);
  assert.equal(o.webrUrl, '/webr/webr.mjs');
  assert.deepEqual(o.webrOptions, { baseUrl: '/webr/' });
  assert.deepEqual(o.rPackages, ['dplyr']);
  assert.equal(o.wasmoonWasmUrl, '/glue.wasm');
  assert.equal(o.esmCdn, 'https://cdn.jsdelivr.net/npm/');
  assert.deepEqual(o.disabled, ['js']);
  assert.match(DEFAULTS.pyodideUrl, /^https:\/\/cdn\.jsdelivr\.net\/pyodide\//);
});

test('nodeRuntimeOptions, compileOptions and eagerLanguages', () => {
  assert.deepEqual(nodeRuntimeOptions({ languages: { python: { executable: '/usr/bin/python3.12', transport: 'tcp' }, r: { rscript: 'C:/R/Rscript.exe' }, lua: false } }),
    { pythonExecutable: '/usr/bin/python3.12', pythonTransport: 'tcp', rscript: 'C:/R/Rscript.exe', disabled: ['lua'] });
  assert.deepEqual(compileOptions({}), {});
  assert.deepEqual(compileOptions({ languages: { r: false, ts: { transform: 'none' } } }), { disabledLangs: ['r'], tsTransform: false });
  assert.deepEqual(eagerLanguages({ languages: { python: { load: 'eager' }, lua: { load: 'lazy' }, r: { load: 'eager' } } }), ['py', 'r']);
});

// ---------------------------------------------------------------- compile-time checks
const PROGRAM = [
  'let xs = [1, 2, 3]',
  'print(len(xs))',
  'let m = py`sum(xs)`',
  'lua> print(1)',
  'ts> const n: number = 1',
  'use r "stats"',
].join('\n');

test('compile reports the languages a module uses', () => {
  assert.deepEqual(compile(PROGRAM, { file: 't.krasl' }).langs.sort(), ['lua', 'py', 'r', 'ts']);
  assert.deepEqual(compile('print(1)', { file: 't.krasl' }).langs, []);
});

test('a disabled language is a compile error at its first use', () => {
  const err = (opts: CompileOptions): KraslSyntaxError => {
    try { compile(PROGRAM, { file: 't.krasl', ...opts }); }
    catch (e) { assert.ok(e instanceof KraslSyntaxError); return e; }
    assert.fail('expected a syntax error');
  };
  let e = err({ languages: { python: false } });
  assert.equal(e.name, 'KraslSyntaxError');
  assert.equal(e.line, 3);
  assert.match(e.message, /Python is disabled by the Krasl config \(languages\.python\.enabled = false\)/);
  e = err({ disabledLangs: ['lua'] });
  assert.equal(e.line, 4);
  assert.match(e.message, /Lua is disabled/);
  e = err({ languages: { r: { enabled: false } } });
  assert.equal(e.line, 6);
  assert.match(e.message, /cannot 'use r'/);
  // enabled languages and unrelated programs are unaffected
  assert.doesNotThrow(() => compile('print(1)', { file: 't.krasl', languages: { python: false, r: false, lua: false, js: false, ts: false } }));
});

test('disabled languages are found inside functions and foreign-bodied functions', () => {
  assert.throws(() => compile('fn f() {\n  if true {\n    return py`1`\n  }\n}', { file: 't.krasl', disabledLangs: ['py'] }), /t\.krasl:3:/);
  assert.throws(() => compile('fn g(x) lua { return x }', { file: 't.krasl', disabledLangs: ['lua'] }), /Lua is disabled/);
});

test('TypeScript transform: disabled, custom function, sucrase default', () => {
  assert.throws(() => compile('ts> const n: number = 1', { file: 't.krasl', languages: { typescript: { transform: 'none' } } }), /languages\.typescript\.transform is disabled/);
  assert.throws(() => compile('let el = jsx`<b/>`', { file: 't.krasl', tsTransform: false }), /jsx blocks need a TypeScript\/JSX transform/);
  const seen: Parameters<TsTransform>[1][] = [];
  const custom: TsTransform = (code, o) => { seen.push(o); return code.replace(': number', ''); };
  const out = compile('ts> const n: number = 1\nprint(n)', { file: 't.krasl', tsTransform: custom }).code;
  assert.match(out, /const n = 1$/m);
  assert.deepEqual(seen, [{ ts: true, jsx: false }]);
  assert.match(compile('ts> const n: number = 1', { file: 't.krasl' }).code, /const n = 1/);
  // the sucrase-free core rejects TS unless a transform is passed
  assert.throws(() => compileCore('ts> const n: number = 1', { file: 't.krasl' }), /need a TypeScript\/JSX transform/);
  assert.doesNotThrow(() => compileCore('js> const n = 1', { file: 't.krasl' }));
});

// ---------------------------------------------------------------- discovery
test('config discovery walks up from cwd: js beats json, package.json "krasl" as fallback', async () => {
  const dir = tmp();
  try {
    const deep = join(dir, 'a', 'b', 'c');
    mkdirSync(deep, { recursive: true });
    assert.doesNotThrow(() => findConfigFile(deep)); // may find an unrelated outer config; must not throw
    writeFileSync(join(dir, 'a', 'package.json'), JSON.stringify({ name: 'x', krasl: { languages: { lua: false } } }));
    let r = await loadConfig({ cwd: deep });
    assert.equal(r.file, join(dir, 'a', 'package.json'));
    assert.deepEqual(r.config.languages, { lua: { enabled: false } });

    writeFileSync(join(dir, 'a', 'b', 'krasl.config.json'), JSON.stringify({ languages: { python: { executable: 'py3' } } }));
    r = await loadConfig({ cwd: deep });
    assert.equal(r.file, join(dir, 'a', 'b', 'krasl.config.json'));
    assert.deepEqual(r.config.languages, { py: { executable: 'py3' } });

    writeFileSync(join(dir, 'a', 'b', 'krasl.config.mjs'),
      "import { defineConfig } from " + JSON.stringify(new URL('../src/config.js', import.meta.url).href) + ";\n" +
      "export default defineConfig({ languages: { r: false }, npmCdn: 'https://esm.run/' });\n");
    r = await loadConfig({ cwd: deep });
    assert.equal(r.file, join(dir, 'a', 'b', 'krasl.config.mjs'));
    assert.deepEqual(r.config.languages, { r: { enabled: false } });
    assert.equal(r.config.npmCdn, 'https://esm.run/');
    // the synchronous loader (used by the Node module hooks) reads the same ESM file
    const s = loadConfigSync({ cwd: deep });
    assert.equal(s.file, r.file);
    assert.deepEqual(s.config.languages, { r: { enabled: false } });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('config discovery stops at the project root (package.json or .git)', async () => {
  const dir = tmp();
  try {
    writeFileSync(join(dir, 'krasl.config.json'), JSON.stringify({ languages: { lua: false } }));
    const proj = join(dir, 'proj');
    mkdirSync(join(proj, 'src'), { recursive: true });
    writeFileSync(join(proj, 'package.json'), JSON.stringify({ name: 'proj' })); // no "krasl" key
    assert.equal(findConfigFile(join(proj, 'src')), null, 'the config above the project is not used');
    assert.equal((await loadConfig({ cwd: join(proj, 'src') })).file, null);
    // the boundary directory itself is still searched
    writeFileSync(join(proj, 'krasl.config.json'), JSON.stringify({ languages: { r: false } }));
    assert.equal(findConfigFile(join(proj, 'src'))?.file, join(proj, 'krasl.config.json'));
    // a .git directory is a boundary too
    const repo = join(dir, 'repo');
    mkdirSync(join(repo, '.git'), { recursive: true });
    mkdirSync(join(repo, 'a', 'b'), { recursive: true });
    assert.equal(findConfigFile(join(repo, 'a', 'b')), null);
    // without a boundary the walk continues upward
    mkdirSync(join(dir, 'loose', 'x'), { recursive: true });
    assert.equal(findConfigFile(join(dir, 'loose', 'x'))?.file, join(dir, 'krasl.config.json'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('allowJs: false never runs a discovered JS config; explicit files still load', async () => {
  const dir = tmp();
  try {
    writeFileSync(join(dir, 'package.json'), '{}');
    writeFileSync(join(dir, 'krasl.config.mjs'), 'export default { languages: { lua: false } };\n');
    const warnings: string[] = [];
    const warn = (m: string) => warnings.push(m);
    assert.equal(findConfigFile(dir, { allowJs: false, warn }), null);
    assert.match(warnings[0], /not running .*krasl\.config\.mjs/);
    assert.equal((await loadConfig({ cwd: dir, allowJs: false, warn })).file, null);
    const r = await loadConfig({ cwd: dir, allowJs: false, configFile: 'krasl.config.mjs', warn });
    assert.deepEqual(r.config.languages, { lua: { enabled: false } });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('allowJs: false falls back to krasl.config.json, then the package.json key, before defaults', async () => {
  const dir = tmp();
  try {
    const warn = () => {};
    writeFileSync(join(dir, 'krasl.config.mjs'), 'export default { languages: { lua: false } };\n');
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ krasl: { languages: { r: false } } }));
    let r = await loadConfig({ cwd: dir, allowJs: false, warn });
    assert.equal(r.file, join(dir, 'package.json'));
    assert.deepEqual(r.config.languages, { r: { enabled: false } });
    writeFileSync(join(dir, 'krasl.config.json'), JSON.stringify({ languages: { python: false } }));
    r = await loadConfig({ cwd: dir, allowJs: false, warn });
    assert.equal(r.file, join(dir, 'krasl.config.json'));
    assert.deepEqual(r.config.languages, { py: { enabled: false } });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('unsafeConfigReason flags world-writable files and files of other users', () => {
  assert.equal(unsafeConfigReason({ mode: 0o100644, uid: 1000 }, 1000), null);
  assert.equal(unsafeConfigReason({ mode: 0o100644, uid: 0 }, 1000), null); // root-owned is fine
  assert.match(unsafeConfigReason({ mode: 0o100666, uid: 1000 }, 1000) ?? '', /world-writable/);
  assert.match(unsafeConfigReason({ mode: 0o100644, uid: 1001 }, 1000) ?? '', /another user/);
});

test('discovered configs that are world-writable are skipped on POSIX', { skip: process.platform === 'win32' ? 'POSIX permissions only' : false }, async () => {
  const { chmodSync } = await import('node:fs');
  const dir = tmp();
  try {
    writeFileSync(join(dir, 'package.json'), '{}');
    writeFileSync(join(dir, 'krasl.config.json'), JSON.stringify({ languages: { lua: false } }));
    chmodSync(join(dir, 'krasl.config.json'), 0o666);
    const warnings: string[] = [];
    assert.equal(findConfigFile(dir, { warn: (m) => warnings.push(m) }), null);
    assert.match(warnings[0], /world-writable/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('async config factories, explicit files and KRASL_CONFIG', async () => {
  const dir = tmp();
  const prev = process.env.KRASL_CONFIG;
  try {
    writeFileSync(join(dir, 'krasl.config.mjs'), 'export default async () => ({ languages: { lua: { load: "eager" } } });\n');
    writeFileSync(join(dir, 'other.json'), JSON.stringify({ languages: { ts: false } }));
    let r = await loadConfig({ cwd: dir });
    assert.deepEqual(r.config.languages, { lua: { load: 'eager' } });
    assert.throws(() => loadConfigSync({ cwd: dir }), /async config/);
    r = await loadConfig({ cwd: dir, configFile: 'other.json' });
    assert.deepEqual(r.config.languages, { ts: { enabled: false } });
    r = await loadConfig({ cwd: dir, configFile: false });
    assert.equal(r.file, null);
    assert.deepEqual(r.config.languages, {});
    process.env.KRASL_CONFIG = 'false';
    assert.equal((await loadConfig({ cwd: dir })).file, null);
    process.env.KRASL_CONFIG = join(dir, 'other.json');
    assert.equal((await loadConfig({ cwd: dir })).file, join(dir, 'other.json'));
    process.env.KRASL_CONFIG = join(dir, 'missing.json');
    await assert.rejects(loadConfig({ cwd: dir }), /config file not found/);
  } finally {
    if (prev === undefined) delete process.env.KRASL_CONFIG; else process.env.KRASL_CONFIG = prev;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a broken config file fails loudly', async () => {
  const dir = tmp();
  try {
    writeFileSync(join(dir, 'krasl.config.json'), '{ nope');
    await assert.rejects(loadConfig({ cwd: dir }), (e: unknown) => e instanceof Error && e.name === 'KraslConfigError' && /failed to load/.test(e.message));
    writeFileSync(join(dir, 'krasl.config.json'), JSON.stringify({ languages: { fortran: true } }));
    await assert.rejects(loadConfig({ cwd: dir }), /unknown language 'fortran'/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------- CLI
const cli = (cwd: string, ...args: string[]) => spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: 'utf8', env: { ...process.env, KRASL_CONFIG: '', NO_COLOR: '1' }, timeout: 60000 });

test('CLI honours krasl.config.json (disabled language), --no-config and `krasl config`', () => {
  const dir = tmp();
  try {
    mkdirSync(join(dir, 'src'));
    writeFileSync(join(dir, 'krasl.config.json'), JSON.stringify({ languages: { lua: false } }));
    writeFileSync(join(dir, 'src', 'app.krasl'), 'print("start")\nlet x = lua`1 + 2`\nprint(x)\n');
    let r = cli(join(dir, 'src'), 'app.krasl');
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /app\.krasl:2:\d+: cannot use lua code: Lua is disabled by the Krasl config/);
    assert.doesNotMatch(r.stdout, /start/); // compile error: nothing ran
    r = cli(join(dir, 'src'), 'check', 'app.krasl');
    assert.equal(r.status, 1);
    r = cli(join(dir, 'src'), '--no-config', 'app.krasl');
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /start\s+3/);
    r = cli(join(dir, 'src'), 'config');
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /krasl\.config\.json/);
    assert.match(r.stdout, /"lua": \{\s+"enabled": false/);
    r = cli(join(dir, 'src'), 'eval', 'print(lua`2 * 21`)');
    assert.equal(r.status, 1);
    assert.match(r.stderr, /Lua is disabled/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('CLI --config selects a file; the Node runtime refuses disabled languages', () => {
  const dir = tmp();
  try {
    writeFileSync(join(dir, 'strict.json'), JSON.stringify({ languages: { typescript: { transform: 'none' } } }));
    writeFileSync(join(dir, 'app.krasl'), 'ts> const n: number = 40\nprint(n + 2)\n');
    let r = cli(dir, 'app.krasl');
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /42/);
    r = cli(dir, '--config', 'strict.json', 'app.krasl');
    assert.equal(r.status, 1);
    assert.match(r.stderr, /languages\.typescript\.transform is disabled/);
    // runtime-level guard (e.g. code compiled elsewhere): ready() rejects a disabled language
    writeFileSync(join(dir, 'rt.mjs'),
      `import * as rt from ${JSON.stringify(new URL('../src/runtime/node.js', import.meta.url).href)};\n` +
      "rt.configure({ languages: { lua: false } });\n" +
      "try { await rt.ready(['lua']); console.log('loaded'); } catch (e) { console.log(e.message); }\n");
    r = spawnSync(process.execPath, [join(dir, 'rt.mjs')], { cwd: dir, encoding: 'utf8', timeout: 60000 });
    assert.match(r.stdout, /Lua is disabled by the Krasl configuration/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('CLI: check / compile never run a discovered JS config; version / help read no config', () => {
  const dir = tmp();
  try {
    const marker = join(dir, 'config-ran');
    writeFileSync(join(dir, 'package.json'), '{}');
    writeFileSync(join(dir, 'krasl.config.mjs'),
      `import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(marker)}, 'x');
export default { languages: { lua: false } };
`);
    writeFileSync(join(dir, 'app.krasl'), 'print(lua`1 + 2`)\n');
    for (const args of [['check', 'app.krasl'], ['compile', 'app.krasl'], ['version'], ['help']]) {
      const r = cli(dir, ...args);
      assert.equal(r.status, 0, `${args.join(' ')}: ${r.stderr}`);
      assert.equal(existsSync(marker), false, `${args.join(' ')} must not run krasl.config.mjs`);
    }
    assert.match(cli(dir, 'check', 'app.krasl').stderr, /not running .*krasl\.config\.mjs/);
    // explicitly requested: loaded (and the disabled language is enforced)
    let r = cli(dir, '--config', 'krasl.config.mjs', 'check', 'app.krasl');
    assert.equal(r.status, 1);
    assert.match(r.stderr, /Lua is disabled/);
    assert.equal(existsSync(marker), true);
    rmSync(marker);
    r = cli(dir, 'app.krasl'); // running a program loads the project config as before
    assert.equal(r.status, 1);
    assert.equal(existsSync(marker), true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
