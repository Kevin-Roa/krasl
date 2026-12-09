// Krasl config in the bundler plugins: krasl.config.* discovery, `languages` options, disabled
// languages, the injected runtime prelude (engine settings, eager backends) and lazy chunks.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, rmSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runtimePrelude, unpluginFactory } from '../src/index.js';
import scss from '@krasl/lang-scss';
import type { Options } from '../src/options.js';

const here = dirname(fileURLToPath(import.meta.url));
// temp projects live in the repo's (gitignored) scratch/ folder so they resolve @krasl/* from the workspace
const scratch = join(here, '..', '..', '..', '..', 'scratch');
const pythonOk = spawnSync(process.env.KRASL_PYTHON || (process.platform === 'win32' ? 'python' : 'python3'), ['-c', 'pass']).status === 0;

test('runtimePrelude is empty for a default config (unchanged output)', () => {
  assert.deepEqual(runtimePrelude({}, true), []);
  assert.deepEqual(runtimePrelude({}, false), []);
  assert.deepEqual(runtimePrelude({ languages: { typescript: { transform: 'sucrase' } } }, true), []); // compile-time only
});

test('runtimePrelude configures the runtime and bundles eager backends', () => {
  const lines = runtimePrelude({ languages: { python: { load: 'eager', packages: ['numpy'] }, r: false, lua: { load: 'eager', enabled: false } } }, true);
  assert.deepEqual(lines, [
    'import * as __k_py from "@krasl/krasl/runtime/browser/python";',
    '__k.configure({"pythonPackages":["numpy"],"disabled":["r","lua"]});',
    '__k.provideBackend("py", __k_py);',
    '__k.preload(["py"]);',
  ]);
  assert.deepEqual(runtimePrelude({ languages: { python: { executable: '/opt/py/bin/python3', pyodide: { version: '1.0.0' } } } }, false),
    ['__k.configure({"pythonExecutable":"/opt/py/bin/python3"});']);
});

async function viteBuild(root: string, entry: string, pluginOptions: Options = {}) {
  const { build } = await import('vite');
  const { default: krasl } = await import('@krasl/plugin-vite');
  const outDir = join(root, 'dist');
  await build({
    configFile: false, root, logLevel: 'silent', plugins: [krasl(pluginOptions)],
    build: { outDir, emptyOutDir: true, minify: false, rollupOptions: { input: join(root, entry) } },
  });
  const files = readdirSync(join(outDir, 'assets')).filter((f) => f.endsWith('.js'));
  const entryFile = files.find((file) => file.startsWith('main'));
  assert.ok(entryFile, 'Vite wrote the main entry');
  return { files, entry: readFileSync(join(outDir, 'assets', entryFile), 'utf8') };
}

function project(files: Record<string, string>) {
  mkdirSync(scratch, { recursive: true });
  const dir = mkdtempSync(join(scratch, 'plugin-test-'));
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  return dir;
}

test('vite: default build has lazy language chunks and no injected configuration', { timeout: 120000 }, async () => {
  const dir = project({ 'main.js': "import './app.krasl'\n", 'app.krasl': 'let t = lua`1 + 1`\nprint(t)\n' });
  try {
    const b = await viteBuild(dir, 'main.js');
    assert.doesNotMatch(b.entry, /__k\.configure|provideBackend\(/);
    assert.doesNotMatch(b.entry, /start_inproc|PY_HOST|LuaFactory/); // no backend in the entry chunk
    assert.ok(b.files.some((f) => /^lua-/.test(f)), 'Lua glue is its own chunk');
    assert.ok(b.files.some((f) => /^python-/.test(f)), 'Python glue is its own (never requested) chunk');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('vite: krasl.config.json is discovered from the project root and applied', { timeout: 120000 }, async () => {
  const dir = project({
    'krasl.config.json': JSON.stringify({ languages: { python: { load: 'eager', pyodide: { indexURL: '/pyodide/' } }, lua: { wasmUrl: '/glue.wasm' } } }),
    'main.js': "import './app.krasl'\n",
    'app.krasl': 'print(1 + 1)\n',
  });
  try {
    const b = await viteBuild(dir, 'main.js');
    // (the bundler rewrites `__k.configure({...})` into a direct call with an object literal)
    const flat = b.entry.replace(/\s+/g, '').replace(/"(\w+)":/g, '$1:');
    assert.match(flat, /configure\(\{pyodideUrl:"\/pyodide\/pyodide\.mjs",pyodideOptions:\{indexURL:"\/pyodide\/"\},wasmoonWasmUrl:"\/glue\.wasm"\}\)/);
    assert.match(flat, /preload\(\["py"\]\)/);
    assert.match(b.entry, /start_inproc/); // eager: the Pyodide glue is bundled into the entry
    // plugin options override the file per language; `config: false` ignores the file
    const c = await viteBuild(dir, 'main.js', { languages: { python: { load: 'lazy' } } });
    assert.doesNotMatch(c.entry, /start_inproc|preload\(\["py"\]\)/);
    assert.match(c.entry, /"?pyodideUrl"?:\s*"\/pyodide\/pyodide\.mjs"/);
    const d = await viteBuild(dir, 'main.js', { config: false });
    assert.doesNotMatch(d.entry, /pyodideUrl"?:\s*"\/pyodide/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('vite: language plugins compile on the build host and register their file dependencies', async () => {
  const source = "let styles = scss'''\n@use 'palette'; p { color: palette.$ink; }\n'''\nprint(styles)";
  const dir = project({
    'main.js': "import './app.krasl'\n",
    'app.krasl': source,
    '_palette.scss': '$ink: blue;',
  });
  try {
    const result = await viteBuild(dir, 'main.js', { languagePlugins: [scss] });
    assert.match(result.entry, /color: blue/);
    assert.doesNotMatch(result.entry, /compileString|sass-embedded/);
    const watched: string[] = [];
    const plugin = unpluginFactory({ config: false, languagePlugins: [scss] });
    await plugin.transform.call({ addWatchFile: (file) => watched.push(file) }, source, join(dir, 'app.krasl'));
    assert.deepEqual(watched, [join(dir, '_palette.scss')]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('vite: a disabled language fails the build with a located error', { timeout: 120000 }, async () => {
  const dir = project({ 'main.js': "import './app.krasl'\n", 'app.krasl': 'print("ok")\nlet x = py`40 + 2`\n' });
  try {
    await assert.rejects(viteBuild(dir, 'main.js', { languages: { python: false } }), (e) => {
      assert.ok(e instanceof Error);
      assert.match(e.message, /app\.krasl:2:\d+: cannot use py code: Python is disabled by the Krasl config/);
      return true;
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the runtime prelude works with every bundler (node target)', { skip: pythonOk ? false : 'python not installed', timeout: 300000 }, () => {
  const env = { ...process.env, KRASL_PLUGIN_OPTIONS: JSON.stringify({ languages: { python: { transport: 'pipe' } } }) };
  const b = spawnSync(process.execPath, [join(here, 'bundle', 'build.js')], { encoding: 'utf8', env });
  const expected = 'BUNDLED! 20\nlua: A F\npy: 4.472\njs: c.txt\njsx: p 20\n';
  const bundlers = ['esbuild', 'rollup', 'rolldown', 'vite', 'webpack', 'rspack', 'rsbuild', 'farm'];
  const lines = b.stdout.split('\n').filter((l) => bundlers.some((n) => l.startsWith(n + ' ')) && !l.includes('FAILED'));
  assert.equal(lines.length, 8, `some bundlers failed:\n${b.stdout}\n${b.stderr}`);
  for (const line of lines) {
    const out = line.slice(line.indexOf(' ') + 1).trim();
    assert.match(readFileSync(out, 'utf8'), /configure\(\{\s*"?pythonTransport"?:\s*"pipe"\s*\}\)/, line);
    const r = spawnSync(process.execPath, [out], { encoding: 'utf8' });
    assert.equal((r.stdout + r.stderr).replace(/\r\n/g, '\n'), expected, line);
  }
});
