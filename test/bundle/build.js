// Bundle test/bundle/main.krasl with each supported bundler (Node target) using unplugin-krasl.
// Usage: node test/bundle/build.js [bundler...]   -> prints "<bundler> <outfile>" per success
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { rmSync, mkdirSync, readdirSync } from 'node:fs';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..', '..');
const entry = join(here, 'main.krasl');
const outRoot = join(root, 'scratch', 'bundle-out');
const isExternal = (id) => /^(krasl(\/|$)|react(\/|$)|node:)/.test(id);

const builders = {
  async esbuild(out) {
    const { build } = await import('esbuild');
    const { default: krasl } = await import('unplugin-krasl/esbuild');
    await build({
      entryPoints: [entry], bundle: true, format: 'esm', platform: 'node', outfile: join(out, 'out.mjs'),
      external: ['krasl', 'krasl/*', 'react'], logLevel: 'silent', plugins: [krasl()],
    });
  },
  async rollup(out) {
    const { rollup } = await import('rollup');
    const { default: krasl } = await import('unplugin-krasl/rollup');
    const b = await rollup({ input: entry, external: isExternal, plugins: [krasl({ target: 'node' })], onwarn() {} });
    await b.write({ file: join(out, 'out.mjs'), format: 'es' });
  },
  async rolldown(out) {
    const { rolldown } = await import('rolldown');
    const { default: krasl } = await import('unplugin-krasl/rolldown');
    const b = await rolldown({ input: entry, external: isExternal, platform: 'node', plugins: [krasl({ target: 'node' })], logLevel: 'silent' });
    await b.write({ file: join(out, 'out.mjs'), format: 'es' });
  },
  async vite(out) {
    const { build } = await import('vite');
    const { default: krasl } = await import('unplugin-krasl/vite');
    await build({
      configFile: false, root: here, logLevel: 'silent', plugins: [krasl()],
      build: { ssr: entry, outDir: out, emptyOutDir: true, rollupOptions: { output: { entryFileNames: 'out.mjs', format: 'es' } } },
    });
  },
  async webpack(out) {
    const { default: webpack } = await import('webpack');
    const { default: krasl } = await import('unplugin-krasl/webpack');
    await packWith(webpack, out, krasl());
  },
  async rspack(out) {
    const { rspack } = await import('@rspack/core');
    const { default: krasl } = await import('unplugin-krasl/rspack');
    await packWith(rspack, out, krasl());
  },
  async rsbuild(out) {
    const { createRsbuild } = await import('@rsbuild/core');
    const { default: krasl } = await import('unplugin-krasl/rsbuild');
    const rsbuild = await createRsbuild({
      cwd: here,
      rsbuildConfig: {
        logLevel: 'silent',
        plugins: [krasl({ target: 'node' })],
        source: { entry: { out: entry } },
        output: {
          target: 'node', module: true, distPath: { root: out, js: '.' }, filename: { js: '[name].mjs' },
          externals: [({ request }, cb) => (isExternal(request) ? cb(null, `module ${request}`) : cb())],
          minify: false, cleanDistPath: true,
        },
      },
    });
    await rsbuild.build();
  },
  async farm(out) {
    const { build } = await import('@farmfe/core');
    const { default: krasl } = await import('unplugin-krasl/farm');
    await build({
      root: here, configFile: false, clearScreen: false,
      compilation: {
        input: { out: entry },
        output: { path: out, targetEnv: 'node', format: 'esm', entryFilename: '[entryName].mjs' },
        external: ['^krasl', '^react', '^node:'], minify: false, persistentCache: false, presetEnv: false,
      },
      plugins: [krasl({ target: 'node' })],
    });
  },
};

function packWith(pack, out, plugin) {
  return new Promise((ok, fail) => {
    pack({
      mode: 'none', context: here, entry, target: 'node', devtool: false,
      experiments: { outputModule: true },
      output: { path: out, filename: 'out.mjs', module: true, chunkFormat: 'module', library: { type: 'module' } },
      externalsType: 'module',
      externals: [({ request }, cb) => (isExternal(request) ? cb(null, `module ${request}`) : cb())],
      optimization: { minimize: false },
      plugins: [plugin],
    }, (err, stats) => {
      if (err) return fail(err);
      if (stats.hasErrors()) return fail(new Error(stats.toString({ all: false, errors: true })));
      ok();
    });
  });
}

const names = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(builders);
let failed = 0;
for (const name of names) {
  const out = join(outRoot, name);
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  try {
    await builders[name](out);
    const file = readdirSync(out).find((f) => /\.m?js$/.test(f) && /out|index/.test(f));
    console.log(`${name} ${join(out, file)}`);
  } catch (e) {
    failed++;
    console.log(`${name} FAILED ${String(e && (e.stack || e.message) || e).split('\n').slice(0, 6).join(' | ')}`);
  }
}
process.exitCode = failed ? 1 : 0;
