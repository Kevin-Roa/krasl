// Bundle test/bundle/main.krasl with each supported bundler (Node target) using the @krasl/plugin-* packages.
// Usage: node dist/test/bundle/build.js [bundler...]   -> prints "<bundler> <outfile>" per success
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { rmSync, mkdirSync, readdirSync } from 'node:fs';
import type { Options } from '../../src/options.js';
import type { RspackOptions } from '@rspack/core';
import type { Configuration as WebpackConfiguration } from 'webpack';

const here = fileURLToPath(new URL('../../../test/bundle/', import.meta.url));
const root = resolve(here, '..', '..', '..', '..');
const entry = join(here, 'main.krasl');
// KRASL_PLUGIN_OPTIONS (JSON) is merged into every plugin's options; such builds go to their own folder
const extraOptions = JSON.parse(process.env.KRASL_PLUGIN_OPTIONS || 'null') as Options | null;
const opts = (o: Options = {}) => ({ ...o, ...extraOptions });
const outRoot = join(root, 'scratch', extraOptions ? 'bundle-out-options' : 'bundle-out');
const isExternal = (id: string | undefined) => id !== undefined && /^(@krasl\/krasl(\/|$)|react(\/|$)|node:)/.test(id);

const builders: Record<string, (out: string) => Promise<void>> = {
  async esbuild(out) {
    const { build } = await import('esbuild');
    const { default: krasl } = await import('@krasl/plugin-esbuild');
    await build({
      entryPoints: [entry], bundle: true, format: 'esm', platform: 'node', outfile: join(out, 'out.mjs'),
      external: ['@krasl/krasl', '@krasl/krasl/*', 'react'], logLevel: 'silent', plugins: [krasl(opts())],
    });
  },
  async rollup(out) {
    const { rollup } = await import('rollup');
    const { default: krasl } = await import('@krasl/plugin-rollup');
    const b = await rollup({ input: entry, external: isExternal, plugins: [krasl(opts({ target: 'node' }))], onwarn() {} });
    await b.write({ file: join(out, 'out.mjs'), format: 'es' });
  },
  async rolldown(out) {
    const { rolldown } = await import('rolldown');
    const { default: krasl } = await import('@krasl/plugin-rolldown');
    const b = await rolldown({ input: entry, external: isExternal, platform: 'node', plugins: [krasl(opts({ target: 'node' }))], logLevel: 'silent' });
    await b.write({ file: join(out, 'out.mjs'), format: 'es' });
  },
  async vite(out) {
    const { build } = await import('vite');
    const { default: krasl } = await import('@krasl/plugin-vite');
    await build({
      configFile: false, root: here, logLevel: 'silent', plugins: [krasl(opts())],
      build: { ssr: entry, outDir: out, emptyOutDir: true, rollupOptions: { output: { entryFileNames: 'out.mjs', format: 'es' } } },
    });
  },
  async webpack(out) {
    const { default: webpack } = await import('webpack');
    const { default: krasl } = await import('@krasl/plugin-webpack');
    await packWith(out, (config, done) => webpack({ ...config, plugins: [krasl(opts())] }, done));
  },
  async rspack(out) {
    const { rspack } = await import('@rspack/core');
    const { default: krasl } = await import('@krasl/plugin-rspack');
    await packWith(out, (config, done) => rspack({ ...config, plugins: [krasl(opts())] }, done));
  },
  async rsbuild(out) {
    const { createRsbuild } = await import('@rsbuild/core');
    const { default: krasl } = await import('@krasl/plugin-rsbuild');
    const rsbuild = await createRsbuild({
      cwd: here,
      rsbuildConfig: {
        logLevel: 'silent',
        plugins: [krasl(opts({ target: 'node' }))],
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
    const { default: krasl } = await import('@krasl/plugin-farm');
    await build({
      root: here, configFile: false, clearScreen: false,
      compilation: {
        input: { out: entry },
        output: { path: out, targetEnv: 'node', format: 'esm', entryFilename: '[entryName].mjs' },
        external: ['^@krasl/krasl', '^react', '^node:'], minify: false, persistentCache: false, presetEnv: false,
      },
      plugins: [krasl(opts({ target: 'node' }))],
    });
  },
};

interface BundleStats {
  hasErrors(): boolean;
  toString(options: { all: false; errors: true }): string;
}

type Pack = (options: WebpackConfiguration & RspackOptions, done: (error?: Error | null, stats?: BundleStats) => void) => void;

function packWith(out: string, pack: Pack) {
  return new Promise<void>((ok, fail) => {
    pack({
      mode: 'none', context: here, entry, target: 'node', devtool: false,
      experiments: { outputModule: true },
      output: { path: out, filename: 'out.mjs', module: true, chunkFormat: 'module', library: { type: 'module' } },
      externalsType: 'module',
      externals: [({ request }: { request?: string }, cb: (error?: Error | null, result?: string) => void) =>
        (isExternal(request) ? cb(null, `module ${request}`) : cb())],
      optimization: { minimize: false },
    }, (err, stats) => {
      if (err) return fail(err);
      if (!stats) return fail(new Error('Bundler returned no stats'));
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
    if (!Object.hasOwn(builders, name)) throw new Error(`Unknown bundler: ${name}`);
    await builders[name](out);
    const file = readdirSync(out).find((f) => /\.m?js$/.test(f) && /out|index/.test(f));
    if (!file) throw new Error(`No JavaScript bundle in ${out}`);
    console.log(`${name} ${join(out, file)}`);
  } catch (e) {
    failed++;
    const failure = e instanceof Error ? e.stack ?? e.message : String(e);
    console.log(`${name} FAILED ${failure.split('\n').slice(0, 6).join(' | ')}`);
  }
}
process.exitCode = failed ? 1 : 0;
