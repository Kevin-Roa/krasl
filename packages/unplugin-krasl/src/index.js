// unplugin-krasl: compile .krasl modules inside any bundler supported by unplugin
// (Vite, Rollup, Rolldown, Rsbuild, Rspack, Webpack, esbuild, Farm, Bun).
//
//   // vite.config.js
//   import krasl from 'unplugin-krasl/vite'
//   export default { plugins: [krasl()] }
//
// Every .krasl file is compiled to an ES module. Foreign code keeps working exactly as it does on the
// command line: js/ts/jsx/tsx blocks are inlined (and seen by the rest of your toolchain), while
// py/r/lua blocks run on Pyodide, webR and wasmoon in the browser (or CPython, R and wasmoon in Node
// when the module is bundled for a server). Relative foreign files (`use lua "./physics.lua"`) are
// embedded into the bundle, so nothing has to be copied next to the output.
import { createUnplugin } from 'unplugin';
import { readFile } from 'node:fs/promises';
import { dirname, resolve, isAbsolute } from 'node:path';
import { compile } from 'krasl/compiler';

const RAW = '?krasl-raw';
const DEFAULT_INCLUDE = /\.krasl$/;

const stripQuery = (id) => id.replace(/[?#].*$/, '');

function toMatcher(pattern, fallback) {
  if (pattern == null) return fallback;
  const list = Array.isArray(pattern) ? pattern : [pattern];
  return (id) => list.some((p) => (p instanceof RegExp ? p.test(id) : typeof p === 'function' ? p(id) : id.includes(p)));
}

/**
 * @param {import('./index.d.ts').Options} [options]
 */
export const unpluginFactory = (options = {}, meta = {}) => {
  const include = toMatcher(options.include, (id) => DEFAULT_INCLUDE.test(id));
  const exclude = toMatcher(options.exclude, () => false);
  let forcedTarget = options.target && options.target !== 'auto' ? options.target : null;
  let frameworkTarget = null; // detected from the bundler config
  let sourcemap = options.sourceMap !== false;
  let projectRoot = process.cwd(); // some bundlers (Farm) report importers relative to their root

  const targetFor = (ctx, extra) => {
    if (forcedTarget) return forcedTarget;
    if (extra && typeof extra === 'object' && 'ssr' in extra) return extra.ssr ? 'node' : 'browser';
    const env = ctx && ctx.environment;
    if (env && env.config && env.config.consumer) return env.config.consumer === 'server' ? 'node' : 'browser';
    const native = ctx && typeof ctx.getNativeBuildContext === 'function' ? ctx.getNativeBuildContext() : null;
    const lc = native && native.loaderContext;
    if (lc && typeof lc.target === 'string') return /node|electron-main|async-node/.test(lc.target) ? 'node' : 'browser';
    return frameworkTarget || 'browser';
  };

  return {
    name: 'unplugin-krasl',
    enforce: 'pre',

    resolveId(id, importer) {
      if (!id.endsWith(RAW)) return null;
      const file = id.slice(0, -RAW.length);
      let imp = importer ? stripQuery(importer) : null;
      if (imp && !isAbsolute(imp)) imp = resolve(projectRoot, imp);
      const base = imp ? dirname(imp) : projectRoot;
      return (isAbsolute(file) ? file : resolve(base, file)) + RAW;
    },

    // Farm only hands modules it knows how to load to transform hooks, so load .krasl sources ourselves there
    loadInclude: (id) => id.endsWith(RAW) || (meta.framework === 'farm' && DEFAULT_INCLUDE.test(stripQuery(id))),
    async load(id) {
      if (!id.endsWith(RAW)) {
        const f = stripQuery(id);
        return { code: await readFile(isAbsolute(f) ? f : resolve(projectRoot, f), 'utf8'), moduleType: 'js' };
      }
      const file = id.slice(0, -RAW.length);
      if (this && typeof this.addWatchFile === 'function') this.addWatchFile(file);
      const text = await readFile(file, 'utf8');
      return { code: `export default ${JSON.stringify(text)};`, map: null };
    },

    transformInclude(id) {
      if (/[?&](raw|url|inline|worker|sharedworker)\b/.test(id)) return false; // asset imports of .krasl source text
      const clean = stripQuery(id);
      return include(clean) && !exclude(clean);
    },

    transform(src, id, extra) {
      let file = stripQuery(id);
      if (!isAbsolute(file)) file = resolve(projectRoot, file);
      const target = targetFor(this, extra);
      const browser = target === 'browser';
      try {
        const { code, map } = compile(src, {
          file,
          sourceUrl: file,
          runtimeUrl: options.runtime || (browser ? 'krasl/runtime/browser' : 'krasl/runtime'),
          asyncLangs: browser ? ['r'] : [],
          jsxImportSource: options.jsxImportSource || 'react',
          // absolute ids: some bundlers (Farm) resolve importers against the wrong base
          embedFiles: (spec) => resolve(dirname(file), spec).replace(/\\/g, '/') + RAW,
        });
        return { code, map: sourcemap ? map : null };
      } catch (e) {
        if (e && e.name === 'KraslSyntaxError') {
          const err = new Error(e.message);
          err.id = file;
          if (e.line) err.loc = { file, line: e.line, column: Math.max(0, (e.col || 1) - 1) };
          err.plugin = 'unplugin-krasl';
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
        const out = { optimizeDeps: { exclude: ['krasl'], esbuildOptions: { target: 'es2022' } }, ssr: { external: ['krasl'] } };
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
  };
};

export const unplugin = /* #__PURE__ */ createUnplugin(unpluginFactory);
export default unplugin;
