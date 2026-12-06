// Krasl for the browser: compile and run Krasl source directly in a web page.
//
//   <script type="module" src="krasl.browser.js"></script>
//   <script type="text/krasl">
//     let xs = [1, 2, 3]
//     py> import numpy as np
//     print(py> np.mean(xs))
//   </script>
//
// or programmatically:  import { run } from './krasl.browser.js'; await run(source)
import { compile as compileCore, compileAsync as compileCoreAsync, parse } from './compiler/compile.js';
import { registryFor } from './language.js';
import * as runtime from './runtime/browser.js';

globalThis.__krasl_runtime = runtime;

export { parse, runtime };
export const { setOutput, ready, preload } = runtime;

let languageRegistry;
let compiled = new Map(); // url -> blob url within the current compiler configuration
/** @param {import('./browser.js').BrowserRuntimeOptions} [opts] */
export function configure({ languagePlugins, ...opts } = {}) {
  if (languagePlugins !== undefined) {
    const registry = registryFor(languagePlugins);
    if (registry !== languageRegistry) compiled = new Map();
    languageRegistry = registry;
  }
  return runtime.configure(opts);
}

// TypeScript/JSX transform for ts, tsx and jsx blocks: sucrase, fetched (as a separate chunk) only
// when a program contains such blocks. `configure({ languages: { typescript: { transform } } })`
// can replace it with your own function, or `false` to reject those blocks.
/** @type {import('./config-types.js').TsTransform | null} */
let sucrase = null;
/** Fetch the TypeScript/JSX transform (sucrase) now, so that synchronous compile() handles ts blocks. */
export async function loadTsTransform() {
  if (!sucrase) sucrase = (await import('./compiler/ts.js')).tsTransform;
  return sucrase;
}
function tsSetting() {
  const t = runtime.config.tsTransform;
  return t === undefined || t === 'sucrase' || t === true ? 'sucrase' : t === 'none' ? false : t;
}
function needsTs(ast) {
  let found = false;
  const seen = new Set();
  const visit = (n) => {
    if (found || !n || typeof n !== 'object' || seen.has(n)) return;
    seen.add(n);
    if (Array.isArray(n)) { n.forEach(visit); return; }
    if ((n.lang === 'ts' || n.jsx) && n.type !== 'Use') { found = true; return; }
    for (const k in n) if (k !== 'type' && n[k] && typeof n[k] === 'object') visit(n[k]);
  };
  visit(ast);
  return found;
}

/**
 * Compile Krasl source synchronously. ts/tsx/jsx blocks need the TS transform to be loaded first:
 * `await compileAsync(...)` (or one prior `run`) takes care of that.
 */
export function compile(src, opts = {}) {
  const t = tsSetting();
  if (t === 'sucrase' && !sucrase && opts.tsTransform === undefined) {
    const ast = opts.ast || parse(src, opts.file || '<krasl>', { languageRegistry, ...opts });
    if (needsTs(ast)) throw new Error('krasl: this program has ts/tsx/jsx blocks and the TypeScript transform is loaded on demand: use `await compileAsync(...)` (or `await loadTsTransform()` once before compile)');
    opts = { ...opts, ast };
  }
  return compileCore(src, browserCompileOptions(opts));
}

/** Compile Krasl source, loading the TypeScript/JSX transform on demand. */
export async function compileAsync(src, opts = {}) {
  const options = browserCompileOptions(opts);
  const ast = opts.ast || parse(src, opts.file || '<krasl>', options);
  if (opts.tsTransform === undefined && tsSetting() === 'sucrase' && needsTs(ast)) options.tsTransform = await loadTsTransform();
  return compileCoreAsync(src, { ...options, ast });
}

/** @returns {import('./compiler/index.js').CompileOptions} */
function browserCompileOptions(opts) {
  const t = tsSetting();
  return { disabledLangs: runtime.config.disabled, tsTransform: t === 'sucrase' ? sucrase : t, languageRegistry, ...opts, host: 'browser', target: 'browser' };
}

function collectKraslImports(ast) {
  const out = [];
  for (const s of ast.body) {
    const u = s.type === 'Use' ? s : null;
    if (u && u.lang === 'krasl') out.push(u.spec);
  }
  return out;
}

function normalizeKraslSpec(spec) {
  let s = spec;
  if (!/\.[a-z]+$/i.test(s)) s += '.krasl';
  if (!/^(\.|\/|[a-z]+:)/i.test(s)) s = './' + s;
  return s;
}

/** Compile Krasl source (and, recursively, the .krasl modules it uses) to a JS module URL. */
export async function compileToUrl(src, url = (typeof location !== 'undefined' ? location.href : 'file:///main.krasl')) {
  return compileModuleUrl(src, url, languageRegistry, compiled);
}

async function compileModuleUrl(src, url, registry, cache) {
  const ast = parse(src, url, { languageRegistry: registry });
  const deps = new Map();
  for (const spec of collectKraslImports(ast)) {
    const norm = normalizeKraslSpec(spec);
    const depUrl = new URL(norm, url).href;
    deps.set(norm, await loadUrl(depUrl, registry, cache));
  }
  const { code } = await compileAsync(src, {
    ast,
    languageRegistry: registry,
    file: url,
    moduleUrl: url,
    runtimeGlobal: true,
    asyncLangs: ['r'],
    sourceMap: 'inline',
    sourceUrl: url,
    resolveImport: (spec, lang) => {
      if (lang === 'krasl') return deps.get(spec) || spec;
      if (/^(\.{0,2}\/|https?:|blob:|data:)/.test(spec)) return new URL(spec, url).href;
      return runtime.config.esmCdn + spec.replace(/^node:/, '');
    },
  });
  return URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
}

async function loadUrl(url, registry, cache) {
  if (cache.has(url)) return cache.get(url);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`krasl: cannot load ${url} (HTTP ${res.status})`);
  const blobUrl = await compileModuleUrl(await res.text(), url, registry, cache);
  cache.set(url, blobUrl);
  return blobUrl;
}

/** Run Krasl source. Resolves to the module namespace (its exports). */
export async function run(src, url) {
  const u = await compileToUrl(src, url);
  return import(/* @vite-ignore */ u);
}

/** Fetch and run a .krasl file. */
export async function runUrl(url) {
  const abs = new URL(url, typeof location !== 'undefined' ? location.href : undefined).href;
  return import(/* @vite-ignore */ await loadUrl(abs, languageRegistry, compiled));
}

// Auto-run <script type="text/krasl"> tags (in document order)
if (typeof document !== 'undefined') {
  const start = async () => {
    for (const el of /** @type {NodeListOf<HTMLScriptElement>} */ (document.querySelectorAll('script[type="text/krasl"]'))) {
      try {
        if (el.src) await runUrl(el.src);
        else await run(el.textContent, location.href);
      } catch (/** @type {any} */ e) {
        console.error(e);
        runtime.writeOut(`${e.name || 'Error'}: ${e.message}\n`, 2);
      }
    }
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
}
