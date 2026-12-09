import type { BrowserRuntimeOptions } from '../browser.js';
import type { Backend } from './backend.js';
import type { RuntimeApi } from './core.js';

export type BrowserSettings = typeof config;
type Engine = 'py' | 'r' | 'lua';
interface BackendModule { create(runtime: RuntimeApi, config: BrowserSettings): Promise<Backend> }

// Krasl runtime for browsers (and other JS hosts without subprocesses).
//   Python -> Pyodide (CPython compiled to WebAssembly), in-process & synchronous
//   R      -> webR (R compiled to WebAssembly), asynchronous (R blocks are awaited)
//   Lua    -> wasmoon (Lua 5.4 compiled to WebAssembly), in-process & synchronous
//   JS/TS  -> native; npm packages are loaded from an ESM CDN (esm.sh by default)
//
// Only the core runtime lives here. Each language backend (./browser/python.js, r.js, lua.js) is a
// separate module that is dynamically imported the first time a module that uses the language is
// evaluated, so bundlers split it into its own chunk and pages that never use, say, Python never
// download the Pyodide glue. `provideBackend()` lets a bundle include a backend eagerly instead.
import * as core from './core.js';
import { DEFAULTS, browserRuntimeOptions, disabledLanguageError, LANGUAGE_NAMES } from '../config/normalize.js';

export * from './core.js';

export const config: { pyodideUrl: string, pyodideOptions: Record<string, unknown>, pythonPackages: string[], pythonAutoInstall: boolean,
  webrUrl: string, webrOptions: Record<string, unknown>, rPackages: string[], rAutoInstall: boolean, wasmoonWasmUrl: string,
  esmCdn: string, disabled: string[], tsTransform?: BrowserRuntimeOptions['tsTransform']; [key: string]: unknown } = {
  pyodideUrl: DEFAULTS.pyodideUrl,
  pyodideOptions: {},
  pythonPackages: [],
  pythonAutoInstall: true,
  webrUrl: DEFAULTS.webrUrl,
  webrOptions: {},
  rPackages: [],
  rAutoInstall: true,
  wasmoonWasmUrl: DEFAULTS.wasmoonWasmUrl,
  esmCdn: DEFAULTS.esmCdn,
  disabled: [],
};

/**
 * Configure the browser runtime. Accepts the flat runtime keys above (`pyodideUrl`, `webrUrl`, ...)
 * and/or a Krasl config object (`{ languages: { python: { pyodide: { indexURL } } }, npmCdn }`).
 * Call it before the first module that uses a foreign language is evaluated.
 */
export function configure(opts: BrowserRuntimeOptions = {}) {
  const { languages, npmCdn, ...flat } = opts;
  if (languages || npmCdn) Object.assign(config, browserRuntimeOptions({ languages, npmCdn }));
  Object.assign(config, flat);
  return config;
}

// ---------------------------------------------------------------- output
const lineBuf = { 1: '', 2: '' };
let outputSink: ((s: string, fd: number) => void) | null = null;
export function setOutput(fn: typeof outputSink) { outputSink = fn; }
function emit(s: string, fd: 1 | 2) {
  if (outputSink) { outputSink(s, fd); return; }
  lineBuf[fd] += s;
  let i;
  while ((i = lineBuf[fd].indexOf('\n')) >= 0) {
    const line = lineBuf[fd].slice(0, i);
    lineBuf[fd] = lineBuf[fd].slice(i + 1);
    (fd === 2 ? console.error : console.log)(line);
  }
}

function syncFetchText(url: string) {
  if (typeof XMLHttpRequest === 'undefined') {
    throw new Error(`krasl: cannot synchronously read ${url} in this environment`);
  }
  const xhr = new XMLHttpRequest();
  xhr.open('GET', url, false);
  xhr.send(null);
  if (xhr.status >= 200 && xhr.status < 300) return xhr.responseText;
  throw new Error(`krasl: failed to load ${url} (HTTP ${xhr.status})`);
}

const baseUrl = typeof location !== 'undefined' ? location.href : 'file:///';
core.setHost({
  name: 'browser',
  writeOut: (s) => emit(s, 1),
  writeErr: (s) => emit(s, 2),
  args: [],
  env: {},
  cwd: baseUrl.replace(/[^/]*$/, ''),
  cwdUrl: baseUrl,
  readFile: (p) => syncFetchText(new URL(p, baseUrl).href),
  fileOf: (url) => url,
  inlineFiles: true,
  atExit: (fn) => { if (typeof addEventListener === 'function') addEventListener('pagehide', fn); },
});

// ---------------------------------------------------------------- language backends (lazy)
// Literal import() specifiers, so every bundler emits one chunk per backend.
const loaders: Record<Engine, () => Promise<BackendModule>> = {
  py: () => import('./browser/python.js'),
  r: () => import('./browser/r.js'),
  lua: () => import('./browser/lua.js'),
};
const engines: readonly Engine[] = ['py', 'r', 'lua'];
const isEngine = (lang: string): lang is Engine => Object.hasOwn(loaders, lang);
const modules: Partial<Record<Engine, BackendModule>> = {};   // lang -> backend module (provided eagerly or loaded on demand)
const instances: Partial<Record<Engine, Backend>> = {}; // lang -> started backend
const starting: Partial<Record<Engine, Promise<Backend>>> = {};  // lang -> Promise<backend>
const loadLog: string[] = [];   // backend modules fetched on demand, in order (introspection / tests)

/** Make a backend module available without a dynamic import (eager bundling). */
export function provideBackend(lang: string, mod: BackendModule) { if (!isEngine(lang)) throw new Error(`krasl: unsupported browser backend '${lang}'`); if (!modules[lang]) modules[lang] = mod; }

/** Which language backends have been loaded / started so far. */
export function loadedBackends() { return { modules: Object.keys(modules), started: Object.keys(instances), fetched: [...loadLog] }; }

function start(lang: Engine, rt: RuntimeApi): Promise<Backend> {
  const existing = instances[lang];
  if (existing) return Promise.resolve(existing);
  if (!starting[lang]) {
    starting[lang] = (async () => {
      if (config.disabled && config.disabled.includes(lang)) throw disabledLanguageError(lang);
      let mod = modules[lang];
      if (!mod) { mod = modules[lang] = await loaders[lang](); loadLog.push(lang); }
      const b = await mod.create(rt, config);
      instances[lang] = b;
      return b;
    })();
    starting[lang].catch(() => { delete starting[lang]; });
  }
  return starting[lang];
}

for (const lang of engines) {
  core.registerBackend(lang, () => {
    const engine = instances[lang];
    if (!engine) throw new Error(`krasl: ${LANGUAGE_NAMES[lang]} is not loaded yet (await krasl.ready(['${lang}']))`);
    return engine;
  }, async (rt, mod) => {
    const b = await start(lang, rt);
    if (mod && b.prepare) await b.prepare(mod);
  });
}

/**
 * Start downloading and initializing language engines now (without waiting for a module that uses
 * them). Returns a promise that settles when they are ready; errors are reported, not thrown.
 */
export function preload(langs: readonly string[]) {
  return Promise.all(langs.filter(isEngine).map((l) => start(l, core.runtimeApi).catch((e) => {
    core.writeOut(`krasl: could not preload ${LANGUAGE_NAMES[l]}: ${e instanceof Error ? e.message : String(e)}\n`, 2);
  })));
}

export async function replImport(spec: string): Promise<Record<string, unknown>> {
  if (/^(https?:|blob:|data:|\.{0,2}\/)/.test(spec)) return import(/* @vite-ignore */ /* webpackIgnore: true */ new URL(spec, baseUrl).href);
  return import(/* @vite-ignore */ /* webpackIgnore: true */ config.esmCdn + spec);
}
