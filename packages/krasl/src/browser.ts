import type { CompileOptions } from './compiler/index.js';
import type { KraslConfig, TsTransform } from './config-types.js';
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
import type { LanguageRegistry } from './language.js';
import type { ForeignBody, Program } from './compiler/ast.js';
import { registryFor } from './language.js';
import * as runtime from './runtime/browser.js';

Object.assign(globalThis, { __krasl_runtime: runtime });

export { parse, runtime };
export const { setOutput, ready, preload } = runtime;

let languageRegistry: LanguageRegistry | undefined;
let compiled = new Map<string, string>(); // url -> blob url within the current compiler configuration
export function configure({ languagePlugins, ...opts }: import('./browser.js').BrowserRuntimeOptions = {}) {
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
let sucrase: import('./config-types.js').TsTransform | null = null;
/** Fetch the TypeScript/JSX transform (sucrase) now, so that synchronous compile() handles ts blocks. */
export async function loadTsTransform() {
  if (!sucrase) sucrase = (await import('./compiler/ts.js')).tsTransform;
  return sucrase;
}
function tsSetting() {
  const t = runtime.config.tsTransform as BrowserRuntimeOptions['tsTransform'];
  return t === undefined || t === 'sucrase' || t === true ? 'sucrase' : t === 'none' ? false : t;
}
function needsTs(ast: Program) {
  let found = false;
  const seen = new Set();
  const visit = (n: unknown): void => {
    if (found || !n || typeof n !== 'object' || seen.has(n)) return;
    seen.add(n);
    if (Array.isArray(n)) { n.forEach(visit); return; }
    const node = n as Partial<ForeignBody> & { type?: string };
    if ((node.lang === 'ts' || node.jsx) && node.type !== 'Use') { found = true; return; }
    for (const child of Object.values(n)) visit(child);
  };
  visit(ast);
  return found;
}

/**
 * Compile Krasl source synchronously. ts/tsx/jsx blocks need the TS transform to be loaded first:
 * `await compileAsync(...)` (or one prior `run`) takes care of that.
 */
export function compile(src: string, opts: CompileOptions = {}) {
  const t = tsSetting();
  if (t === 'sucrase' && !sucrase && opts.tsTransform === undefined) {
    const ast = opts.ast || parse(src, opts.file || '<krasl>', { languageRegistry, ...opts });
    if (needsTs(ast)) throw new Error('krasl: this program has ts/tsx/jsx blocks and the TypeScript transform is loaded on demand: use `await compileAsync(...)` (or `await loadTsTransform()` once before compile)');
    opts = { ...opts, ast };
  }
  return compileCore(src, browserCompileOptions(opts));
}

/** Compile Krasl source, loading the TypeScript/JSX transform on demand. */
export async function compileAsync(src: string, opts: CompileOptions = {}) {
  const options = browserCompileOptions(opts);
  const ast = opts.ast || parse(src, opts.file || '<krasl>', options);
  if (opts.tsTransform === undefined && tsSetting() === 'sucrase' && needsTs(ast)) options.tsTransform = await loadTsTransform();
  return compileCoreAsync(src, { ...options, ast });
}

function browserCompileOptions(opts: CompileOptions): import('./compiler/index.js').CompileOptions {
  const t = tsSetting();
  return { disabledLangs: runtime.config.disabled, tsTransform: t === 'sucrase' ? sucrase : t, languageRegistry, ...opts, host: 'browser', target: 'browser' };
}

function collectKraslImports(ast: Program) {
  const out = [];
  for (const s of ast.body) {
    const u = s.type === 'Use' ? s : null;
    if (u && u.lang === 'krasl') out.push(u.spec);
  }
  return out;
}

function normalizeKraslSpec(spec: string) {
  let s = spec;
  if (!/\.[a-z]+$/i.test(s)) s += '.krasl';
  if (!/^(\.|\/|[a-z]+:)/i.test(s)) s = './' + s;
  return s;
}

/** Compile Krasl source (and, recursively, the .krasl modules it uses) to a JS module URL. */
export async function compileToUrl(src: string, url = (typeof location !== 'undefined' ? location.href : 'file:///main.krasl')) {
  return compileModuleUrl(src, url, languageRegistry, compiled);
}

async function compileModuleUrl(src: string, url: string, registry: LanguageRegistry | undefined, cache: Map<string, string>): Promise<string> {
  const ast = parse(src, url, { languageRegistry: registry });
  const deps = new Map<string, string>();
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

async function loadUrl(url: string, registry: LanguageRegistry | undefined, cache: Map<string, string>): Promise<string> {
  const cached = cache.get(url);
  if (cached !== undefined) return cached;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`krasl: cannot load ${url} (HTTP ${res.status})`);
  const blobUrl = await compileModuleUrl(await res.text(), url, registry, cache);
  cache.set(url, blobUrl);
  return blobUrl;
}

/** Run Krasl source. Resolves to the module namespace (its exports). */
export async function run(src: string, url?: string): Promise<Record<string, unknown>> {
  const u = await compileToUrl(src, url);
  return import(/* @vite-ignore */ u);
}

/** Fetch and run a .krasl file. */
export async function runUrl(url: string): Promise<Record<string, unknown>> {
  const abs = new URL(url, typeof location !== 'undefined' ? location.href : undefined).href;
  return import(/* @vite-ignore */ await loadUrl(abs, languageRegistry, compiled));
}

// Auto-run <script type="text/krasl"> tags (in document order)
if (typeof document !== 'undefined') {
  const start = async () => {
    for (const el of  (document.querySelectorAll('script[type="text/krasl"]') as NodeListOf<HTMLScriptElement>)) {
      try {
        if (el.src) await runUrl(el.src);
        else await run(el.textContent, location.href);
      } catch ( e) {
        console.error(e);
        runtime.writeOut(`${e instanceof Error ? e.name + ': ' + e.message : String(e)}\n`, 2);
      }
    }
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
}

// Types for `@krasl/krasl/browser` (src/browser.js): compile and run Krasl source in a web page.


/** Options of the browser runtime's `configure()`: a Krasl config and/or the flat runtime keys. */
export interface BrowserRuntimeOptions extends KraslConfig {
  /** Full URL of `pyodide.mjs`. */
  pyodideUrl?: string;
  /** Extra options passed to `loadPyodide()`. */
  pyodideOptions?: Record<string, unknown>;
  /** Python packages installed when Python starts. */
  pythonPackages?: string[];
  /** Install modules imported by Python code from PyPI (micropip). Default: `true`. */
  pythonAutoInstall?: boolean;
  /** Full URL of `webr.mjs`. */
  webrUrl?: string;
  /** Extra options passed to `new WebR()`. */
  webrOptions?: Record<string, unknown>;
  /** CRAN packages installed when R starts. */
  rPackages?: string[];
  /** Install packages named by `use r "pkg"` automatically. Default: `true`. */
  rAutoInstall?: boolean;
  /** URL of wasmoon's `glue.wasm`. */
  wasmoonWasmUrl?: string;
  /** ESM CDN that bare `use js "pkg"` imports resolve to. Default: `'https://esm.sh/'`. */
  esmCdn?: string;
  /** Internal language codes (`py`, `r`, `lua`, `js`, `ts`) that may not be used. */
  disabled?: string[];
  /** TypeScript/JSX transform of the in-browser compiler. Default: `'sucrase'` (loaded on demand). */
  tsTransform?: TsTransform | 'sucrase' | 'none' | boolean;
  [key: string]: unknown;
}

export type { CompileOptions, CompileResult } from './compiler/index.js';
