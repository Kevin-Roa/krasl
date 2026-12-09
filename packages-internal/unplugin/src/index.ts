// @krasl/unplugin (internal, re-exported by the @krasl/plugin-* packages): compile .krasl modules inside any bundler supported by unplugin
// (Vite, Rollup, Rolldown, Rsbuild, Rspack, Webpack, esbuild, Farm, Bun).
//
//   // vite.config.js
//   import krasl from '@krasl/plugin-vite'
//   export default { plugins: [krasl()] }
//
// Every .krasl file is compiled to an ES module. Foreign code keeps working exactly as it does on the
// command line: js/ts/jsx/tsx blocks are inlined (and seen by the rest of your toolchain), while
// py/r/lua blocks run on Pyodide, webR and wasmoon in the browser (or CPython, R and wasmoon in Node
// when the module is bundled for a server). Relative foreign files (`use lua "./physics.lua"`) are
// embedded into the bundle, so nothing has to be copied next to the output.
//
// Language settings come from krasl.config.* / package.json "krasl" (searched upward from the project
// root, like the CLI does) merged with the plugin's own `languages` / `npmCdn` options.
import { createUnplugin } from 'unplugin';
import type { UnpluginBuildContext, UnpluginContextMeta, UnpluginOptions } from 'unplugin';
import { readFile } from 'node:fs/promises';
import { dirname, resolve, isAbsolute, relative } from 'node:path';
import { compileAsync, KraslSyntaxError } from '@krasl/krasl/compiler';
import { loadConfig, mergeConfig, compileOptions, browserRuntimeOptions, nodeRuntimeOptions, eagerLanguages } from '@krasl/krasl/config';
import type { KraslConfig, NormalizedConfig } from '@krasl/krasl/config';
import type { FilterPattern, Options } from './options.js';

export type { FilterPattern, Options } from './options.js';

interface TransformContext extends Partial<Pick<UnpluginBuildContext, 'addWatchFile' | 'getNativeBuildContext'>> {
  environment?: { config?: { consumer?: string } };
}

const RAW = '?krasl-raw';
const DEFAULT_INCLUDE = /\.krasl$/;

const stripQuery = (id: string) => id.replace(/[?#].*$/, '');

const BROWSER_RUNTIME = '@krasl/krasl/runtime/browser';
const NODE_RUNTIME = '@krasl/krasl/runtime';
const BACKEND_MODULE = { py: 'python', r: 'r', lua: 'lua' };

/** Lines that compiled modules run right after importing the runtime: apply the runtime part of the
 * config (engine URLs, packages, disabled languages) and bundle + start eager language backends.
 * Empty for a default config, so default output is unchanged. */
export function runtimePrelude(config: KraslConfig | NormalizedConfig, browser: boolean): string[] {
  const lines = [];
  if (browser) {
    const opts = browserRuntimeOptions(config);
    delete opts.tsTransform; // compile-time only
    const eager = eagerLanguages(config).filter((l) => !opts.disabled?.includes(l));
    for (const l of eager) lines.push(`import * as __k_${l} from ${JSON.stringify(`${BROWSER_RUNTIME}/${BACKEND_MODULE[l]}`)};`);
    if (Object.keys(opts).length) lines.push(`__k.configure(${JSON.stringify(opts)});`);
    for (const l of eager) lines.push(`__k.provideBackend(${JSON.stringify(l)}, __k_${l});`);
    if (eager.length) lines.push(`__k.preload(${JSON.stringify(eager)});`);
  } else {
    const opts = nodeRuntimeOptions(config);
    if (Object.keys(opts).length) lines.push(`__k.configure(${JSON.stringify(opts)});`);
  }
  return lines;
}

function toMatcher(pattern: FilterPattern | undefined, fallback: (id: string) => boolean): (id: string) => boolean {
  if (pattern == null) return fallback;
  const list = Array.isArray(pattern) ? pattern : [pattern];
  return (id) => list.some((p) => (p instanceof RegExp ? p.test(id) : typeof p === 'function' ? p(id) : id.includes(p)));
}

export function unpluginFactory(options: Options = {}, meta: Partial<UnpluginContextMeta> = {}) {
  const include = toMatcher(options.include, (id) => DEFAULT_INCLUDE.test(id));
  const exclude = toMatcher(options.exclude, () => false);
  const forcedTarget = options.target && options.target !== 'auto' ? options.target : null;
  let frameworkTarget: 'node' | 'browser' | null = null; // detected from the bundler config
  let sourcemap = options.sourceMap !== false;
  let projectRoot = process.cwd(); // some bundlers (Farm) report importers relative to their root
  let configPromise: Promise<{ config: NormalizedConfig, file: string | null }> | null = null;
  const pluginConfig = { languages: options.languages, npmCdn: options.npmCdn, languagePlugins: options.languagePlugins };
  // krasl.config.* (unless `config: false`) < plugin options; loaded once per build
  // Absolute paths of the foreign files that compiled .krasl modules embed (`use lua "./x.lua"`).
  // Only these may be resolved / loaded as `?krasl-raw`: anything else would let a dev server
  // (e.g. `GET /etc/passwd?krasl-raw`) read arbitrary files. A module's transform always runs
  // before its imports are resolved, so the set is filled before it is consulted.
  const embedded = new Set<string>();
  const absPath = (f: string) => (isAbsolute(f) ? resolve(f) : resolve(projectRoot, f));
  const rawKey = (f: string) => {
    const p = absPath(f).replace(/\\/g, '/');
    return process.platform === 'win32' ? p.toLowerCase() : p;
  };
  const isKraslModule = (id: string) => {
    const clean = stripQuery(id);
    return include(clean) && !exclude(clean);
  };
  const getConfig = () => (configPromise ||= (async () => {
    const file = options.config === false ? { config: {}, file: null }
      : await loadConfig({ cwd: projectRoot, configFile: typeof options.config === 'string' ? resolve(projectRoot, options.config) : undefined });
    return { config: mergeConfig(file.config, pluginConfig), file: file.file };
  })());

  /** @param extra Vite's transform options (`{ ssr }`) */
  const targetFor = (ctx: TransformContext | undefined, extra?: unknown): 'node' | 'browser' => {
    if (forcedTarget) return forcedTarget;
    if (extra && typeof extra === 'object' && 'ssr' in extra) return extra.ssr ? 'node' : 'browser';
    const consumer = ctx?.environment?.config?.consumer;
    if (consumer) return consumer === 'server' ? 'node' : 'browser';
    const native = ctx?.getNativeBuildContext?.();
    const lc = native && 'loaderContext' in native ? native.loaderContext : undefined;
    if (lc && typeof lc.target === 'string') return /node|electron-main|async-node/.test(lc.target) ? 'node' : 'browser';
    return frameworkTarget || 'browser';
  };

  return {
    name: '@krasl/unplugin',
    enforce: 'pre',

    resolveId(id: string, importer?: string) {
      if (!id.endsWith(RAW)) return null;
      // only .krasl modules import raw foreign files, and only the ones their transform embedded
      if (!importer || !isKraslModule(importer)) return null;
      const file = id.slice(0, -RAW.length);
      const imp = absPath(stripQuery(importer));
      const abs = isAbsolute(file) ? resolve(file) : resolve(dirname(imp), file);
      if (!embedded.has(rawKey(abs))) return null;
      return abs.replace(/\\/g, '/') + RAW;
    },

    // Farm only hands modules it knows how to load to transform hooks, so load .krasl sources ourselves there
    loadInclude: (id) => id.endsWith(RAW) || (meta.framework === 'farm' && DEFAULT_INCLUDE.test(stripQuery(id))),
    async load(this: TransformContext | undefined, id: string) {
      if (!id.endsWith(RAW)) {
        const f = stripQuery(id);
        return { code: await readFile(isAbsolute(f) ? f : resolve(projectRoot, f), 'utf8'), moduleType: 'js' };
      }
      const file = absPath(stripQuery(id.slice(0, -RAW.length)));
      if (!embedded.has(rawKey(file))) {
        throw new Error(`@krasl/unplugin: refusing to load ${JSON.stringify(id)}: not a foreign file embedded by a .krasl module`);
      }
      if (this && typeof this.addWatchFile === 'function') this.addWatchFile(file);
      const text = await readFile(file, 'utf8');
      return { code: `export default ${JSON.stringify(text)};`, map: null };
    },

    transformInclude(id) {
      if (/[?&](raw|url|inline|worker|sharedworker)\b/.test(id)) return false; // asset imports of .krasl source text
      const clean = stripQuery(id);
      return include(clean) && !exclude(clean);
    },

    /** @param extra Vite's transform options (`{ ssr }`) */
    async transform(this: TransformContext | undefined, src: string, id: string, extra?: unknown) {
      let file = stripQuery(id);
      if (!isAbsolute(file)) file = resolve(projectRoot, file);
      const target = targetFor(this, extra);
      const browser = target === 'browser';
      const { config, file: configFile } = await getConfig();
      if (configFile && this && typeof this.addWatchFile === 'function') this.addWatchFile(configFile);
      try {
        let { code, map, dependencies } = await compileAsync(src, {
          ...compileOptions(config),
          file,
          target,
          sourceUrl: file,
          runtimeUrl: options.runtime || (browser ? BROWSER_RUNTIME : NODE_RUNTIME),
          asyncLangs: browser ? ['r'] : [],
          jsxImportSource: options.jsxImportSource || 'react',
          // absolute ids: some bundlers (Farm) resolve importers against the wrong base
          embedFiles: (spec: string) => {
            const abs = resolve(dirname(file), spec);
            embedded.add(rawKey(abs));
            return abs.replace(/\\/g, '/') + RAW;
          },
        });
        for (const dependency of dependencies) this?.addWatchFile?.(dependency);
        // keep absolute paths out of shipped source maps: bundlers resolve relative `sources` of a
        // transform's map against the module's own directory, so the file name is all that is needed
        if (map && Array.isArray(map.sources)) {
          map = { ...map, sources: map.sources.map((s) => (s && isAbsolute(s) ? relative(dirname(file), s).replace(/\\/g, '/') : s)) };
        }
        // runtime settings (only with the built-in runtimes; a custom `runtime` configures itself)
        const prelude = options.runtime ? [] : runtimePrelude(config, browser);
        if (prelude.length) {
          const nl = code.indexOf('\n');
          code = code.slice(0, nl + 1) + prelude.join('\n') + '\n' + code.slice(nl + 1);
          map = { ...map, mappings: ';'.repeat(prelude.length) + map.mappings };
        }
        return { code, map: sourcemap ? map : null };
      } catch (e) {
        if (e instanceof KraslSyntaxError) {
          const err: Error & { id?: string, loc?: { file: string, line: number, column: number }, plugin?: string } = new Error(e.message);
          err.id = file;
          if (e.line) err.loc = { file, line: e.line, column: Math.max(0, (e.col || 1) - 1) };
          err.plugin = '@krasl/unplugin';
          throw err;
        }
        throw e;
      }
    },

    // ---------- bundler-specific wiring ----------
    vite: {
      config(config) {
        // Krasl modules that use py/r/lua blocks wait for their runtime with top-level await
        // the Node runtime locates its interpreter hosts next to itself, so it must stay external in SSR bundles
        const out: import('vite').UserConfig = { optimizeDeps: { exclude: ['@krasl/krasl'], esbuildOptions: { target: 'es2022' } }, ssr: { external: ['@krasl/krasl'] } };
        if (!config.build || !config.build.target) out.build = { target: 'es2022' };
        return out;
      },
      configResolved(config) {
        projectRoot = config.root;
        if (config.build && config.build.sourcemap === false && options.sourceMap == null) sourcemap = true;
      },
    },
    esbuild: {
      loader: 'js',
      config(initialOptions) {
        if (initialOptions.platform === 'node') frameworkTarget = 'node';
      },
    },
    webpack(compiler) {
      const t = compiler.options.target;
      if (typeof t === 'string' && /node/.test(t)) frameworkTarget = 'node';
    },
    rspack(compiler) {
      const t = compiler.options.target;
      if (typeof t === 'string' && /node/.test(t)) frameworkTarget = 'node';
    },
    farm: {
      config(config) {
        if (config && config.root) projectRoot = resolve(config.root);
        const env = config && config.compilation && config.compilation.output && config.compilation.output.targetEnv;
        if (env && /node/.test(env)) frameworkTarget = 'node';
        return config;
      },
    },
  } satisfies UnpluginOptions;
}

export const unplugin = /* #__PURE__ */ createUnplugin<Options | undefined, false>(unpluginFactory);
export default unplugin;
