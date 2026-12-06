// Krasl configuration: normalization shared by the compiler, the runtimes, the CLI and the bundler
// plugins. Pure JavaScript (no Node built-ins) so the browser runtime can use it too.
//
// The user-facing shape (see src/config.d.ts) names languages freely (`python` or `py`,
// `typescript` or `ts`, ...). Everything internal uses the compiler's language codes.

import { registryFor } from '../language.js';

/** user-facing language name -> internal language code */
export const LANGUAGE_KEYS = {
  python: 'py', py: 'py',
  r: 'r', R: 'r',
  lua: 'lua',
  javascript: 'js', js: 'js', jsx: 'js',
  typescript: 'ts', ts: 'ts', tsx: 'ts',
};
export const LANGUAGES = ['py', 'r', 'lua', 'js', 'ts'];
export const LANGUAGE_NAMES = { py: 'Python', r: 'R', lua: 'Lua', js: 'JavaScript', ts: 'TypeScript' };

const PYODIDE_VERSION = '314.0.8';
const WEBR_VERSION = '0.6.1';
const WASMOON_VERSION = '1.16.0';

/** Default URLs of the WebAssembly engines used by the browser runtime. */
export const DEFAULTS = {
  pyodideVersion: PYODIDE_VERSION,
  webrVersion: WEBR_VERSION,
  pyodideUrl: `https://cdn.jsdelivr.net/pyodide/v${PYODIDE_VERSION}/full/pyodide.mjs`,
  webrUrl: `https://webr.r-wasm.org/v${WEBR_VERSION}/webr.mjs`,
  wasmoonWasmUrl: `https://cdn.jsdelivr.net/npm/wasmoon@${WASMOON_VERSION}/dist/glue.wasm`,
  esmCdn: 'https://esm.sh/',
};

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const slash = (u) => (u.endsWith('/') ? u : u + '/');

function langError(msg) { const e = new Error(`krasl config: ${msg}`); e.name = 'KraslConfigError'; return e; }

/**
 * Normalize a user config object: canonical language codes, `false`/`true` shorthands expanded.
 * Unknown top-level keys are kept (bundler plugins put their own options next to these).
 * @param {import('../config-types.js').KraslConfig | undefined | null} raw
 * @returns {import('../config.js').NormalizedConfig}
 */
export function normalizeConfig(raw) {
  const out = { ...(raw || {}) };
  if (raw && raw.typeCheck != null && !['off', 'basic', 'strict'].includes(raw.typeCheck)) {
    throw langError("`typeCheck` must be 'off', 'basic' or 'strict'");
  }
  const langs = {};
  const src = raw && raw.languages;
  if (src != null) {
    if (!isObj(src)) throw langError('`languages` must be an object keyed by language name');
    for (const [name, v] of Object.entries(src)) {
      const code = LANGUAGE_KEYS[name];
      if (!code) throw langError(`unknown language '${name}' (expected one of: ${Object.keys(LANGUAGE_KEYS).join(', ')})`);
      let opts;
      if (v === false || v === true) opts = { enabled: v };
      else if (v == null) opts = {};
      else if (isObj(v)) opts = { ...v };
      else throw langError(`languages.${name} must be an object or a boolean`);
      if (opts.load != null && opts.load !== 'lazy' && opts.load !== 'eager') throw langError(`languages.${name}.load must be 'lazy' or 'eager'`);
      langs[code] = { ...(langs[code] || {}), ...opts };
    }
  }
  out.languages = langs;
  return /** @type {import('../config.js').NormalizedConfig} */ (out);
}

/**
 * Deep-merge configs (later wins). Language entries are merged per language.
 * @param {...(import('../config-types.js').KraslConfig | null | undefined)} configs
 * @returns {import('../config.js').NormalizedConfig}
 */
export function mergeConfig(...configs) {
  const out = { languages: {} };
  for (const c of configs) {
    if (!c) continue;
    const n = normalizeConfig(c);
    for (const [k, v] of Object.entries(n)) {
      if (k === 'languages') {
        for (const [l, o] of Object.entries(/** @type {Record<string, any>} */ (v))) {
          const prev = out.languages[l] || {};
          const merged = { ...prev, ...o };
          for (const sub of ['pyodide', 'webr']) if (isObj(prev[sub]) && isObj(o[sub])) merged[sub] = { ...prev[sub], ...o[sub] };
          out.languages[l] = merged;
        }
      } else if (v !== undefined) out[k] = v;
    }
  }
  return out;
}

/** Internal codes of the languages a config disables. */
export function disabledLanguages(cfg) {
  const n = normalizeConfig(cfg);
  return LANGUAGES.filter((l) => n.languages[l] && n.languages[l].enabled === false);
}

/** Languages configured with `load: 'eager'` (browser bundles). */
export function eagerLanguages(cfg) {
  const n = normalizeConfig(cfg);
  return ['py', 'r', 'lua'].filter((l) => n.languages[l] && n.languages[l].load === 'eager');
}

/**
 * The TypeScript/JSX transform setting: 'sucrase' (default), false (ts/tsx/jsx blocks are a compile
 * error) or a custom `(code, { ts, jsx }) => string` function.
 */
export function tsTransformSetting(cfg) {
  const n = normalizeConfig(cfg);
  const t = n.languages.ts && n.languages.ts.transform;
  if (t === undefined || t === 'sucrase' || t === true) return 'sucrase';
  if (t === false || t === 'none') return false;
  if (typeof t === 'function') return t;
  throw langError("languages.typescript.transform must be 'sucrase', 'none', false or a function");
}

/**
 * Flat options for the browser runtime's `configure()` (only the keys the config sets, so the
 * runtime defaults stay in charge of everything else).
 */
export function browserRuntimeOptions(cfg) {
  const n = normalizeConfig(cfg);
  const o = {};
  const py = n.languages.py || {};
  const pyo = isObj(py.pyodide) ? py.pyodide : {};
  if (pyo.url) o.pyodideUrl = pyo.url;
  else if (pyo.indexURL) o.pyodideUrl = slash(pyo.indexURL) + 'pyodide.mjs';
  else if (pyo.version) o.pyodideUrl = `https://cdn.jsdelivr.net/pyodide/v${pyo.version}/full/pyodide.mjs`;
  if (pyo.indexURL || pyo.options) o.pyodideOptions = { ...(pyo.indexURL ? { indexURL: slash(pyo.indexURL) } : {}), ...(pyo.options || {}) };
  if (py.packages) o.pythonPackages = [...py.packages];
  if (py.autoInstall != null) o.pythonAutoInstall = !!py.autoInstall;

  const r = n.languages.r || {};
  const wr = isObj(r.webr) ? r.webr : {};
  if (wr.url) o.webrUrl = wr.url;
  else if (wr.baseUrl) o.webrUrl = slash(wr.baseUrl) + 'webr.mjs';
  else if (wr.version) o.webrUrl = `https://webr.r-wasm.org/v${wr.version}/webr.mjs`;
  if (wr.baseUrl || wr.options) o.webrOptions = { ...(wr.baseUrl ? { baseUrl: slash(wr.baseUrl) } : {}), ...(wr.options || {}) };
  if (r.packages) o.rPackages = [...r.packages];
  if (r.autoInstall != null) o.rAutoInstall = !!r.autoInstall;

  const lua = n.languages.lua || {};
  if (lua.wasmUrl) o.wasmoonWasmUrl = lua.wasmUrl;

  if (n.npmCdn) o.esmCdn = slash(n.npmCdn);
  const ts = n.languages.ts || {};
  if (ts.transform !== undefined) o.tsTransform = tsTransformSetting(n); // in-browser compiler only
  const disabled = disabledLanguages(n);
  if (disabled.length) o.disabled = disabled;
  return o;
}

/** Options for the Node runtime's `configure()`. */
export function nodeRuntimeOptions(cfg) {
  const n = normalizeConfig(cfg);
  const o = {};
  const py = n.languages.py || {};
  if (py.executable) o.pythonExecutable = py.executable;
  if (py.transport) o.pythonTransport = py.transport;
  const r = n.languages.r || {};
  if (r.rscript) o.rscript = r.rscript;
  const disabled = disabledLanguages(n);
  if (disabled.length) o.disabled = disabled;
  return o;
}

/** Options for `compile()` derived from a config: `{ disabledLangs, tsTransform? }`. */
export function compileOptions(cfg) {
  const n = normalizeConfig(cfg);
  const o = {};
  const disabled = disabledLanguages(n);
  if (disabled.length) o.disabledLangs = disabled;
  const t = tsTransformSetting(n);
  if (t !== 'sucrase') o.tsTransform = t;
  if (n.languagePlugins !== undefined) o.languageRegistry = registryFor(n.languagePlugins);
  return o;
}

/** Error thrown by runtimes asked to load a disabled language. */
export function disabledLanguageError(lang) {
  return new Error(`krasl: ${LANGUAGE_NAMES[lang] || lang} is disabled by the Krasl configuration (languages.${{ py: 'python', ts: 'typescript', js: 'javascript' }[lang] || lang}.enabled = false)`);
}
