import type { NormalizedConfig } from '../config.js';
import type { KraslConfig, TsTransform } from '../config-types.js';
import type { CompileOptions } from '../compiler/options.js';
import type { BrowserRuntimeOptions } from '../browser.js';
import type { ForeignLanguage } from '../compiler/syntax-names.js';

type ConfigInput = KraslConfig | NormalizedConfig | null | undefined;
// Krasl configuration: normalization shared by the compiler, the runtimes, the CLI and the bundler
// plugins. Pure JavaScript (no Node built-ins) so the browser runtime can use it too.
//
// The user-facing shape (see src/config.d.ts) names languages freely (`python` or `py`,
// `typescript` or `ts`, ...). Everything internal uses the compiler's language codes.

import { registryFor } from '../language.js';

/** user-facing language name -> internal language code */
export const LANGUAGE_KEYS: Readonly<Partial<Record<string, ForeignLanguage>>> = Object.assign(Object.create(null), {
  python: 'py', py: 'py',
  r: 'r', R: 'r',
  lua: 'lua',
  javascript: 'js', js: 'js', jsx: 'js',
  typescript: 'ts', ts: 'ts', tsx: 'ts',
});
const WASM_LANGUAGES = ['py', 'r', 'lua'] as const;
export const LANGUAGES = [...WASM_LANGUAGES, 'js', 'ts'] as const;
export const LANGUAGE_NAMES: Readonly<Partial<Record<string, string>>> = { py: 'Python', r: 'R', lua: 'Lua', js: 'JavaScript', ts: 'TypeScript' };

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

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const slash = (u: string) => (u.endsWith('/') ? u : u + '/');

function langError(msg: string) { const e = new Error(`krasl config: ${msg}`); e.name = 'KraslConfigError'; return e; }

/** Normalize a user config object: canonical language codes, `false`/`true` shorthands expanded.
Unknown top-level keys are kept (bundler plugins put their own options next to these). */
export function normalizeConfig(raw?: ConfigInput): NormalizedConfig {
  const { languages: src, ...rest } = raw ?? {};
  if (raw && raw.typeCheck != null && !['off', 'basic', 'strict'].includes(raw.typeCheck)) {
    throw langError("`typeCheck` must be 'off', 'basic' or 'strict'");
  }
  const langs: NormalizedConfig['languages'] = {};
  if (src != null) {
    if (!isObj(src)) throw langError('`languages` must be an object keyed by language name');
    for (const [name, v] of Object.entries<unknown>(src)) {
      const code = LANGUAGE_KEYS[name];
      if (!code) throw langError(`unknown language '${name}' (expected one of: ${Object.keys(LANGUAGE_KEYS).join(', ')})`);
      let opts: Record<string, unknown>;
      if (v === false || v === true) opts = { enabled: v };
      else if (v == null) opts = {};
      else if (isObj(v)) opts = { ...v };
      else throw langError(`languages.${name} must be an object or a boolean`);
      if (opts.load != null && opts.load !== 'lazy' && opts.load !== 'eager') throw langError(`languages.${name}.load must be 'lazy' or 'eager'`);
      langs[code] = { ...langs[code], ...opts };
    }
  }
  return { ...rest, languages: langs };
}

/** Deep-merge configs (later wins). Language entries are merged per language. */
export function mergeConfig(...configs: ConfigInput[]): NormalizedConfig {
  const out: NormalizedConfig = { languages: {} };
  for (const config of configs) {
    if (!config) continue;
    const { languages, ...extra } = normalizeConfig(config);
    for (const [key, value] of Object.entries(extra)) if (value !== undefined) out[key] = value;
    const priorPyodide = out.languages.py?.pyodide;
    const priorWebr = out.languages.r?.webr;
    for (const lang of LANGUAGES) {
      const options = languages[lang];
      if (options) out.languages[lang] = { ...out.languages[lang], ...options };
    }
    const pyodide = languages.py?.pyodide;
    const webr = languages.r?.webr;
    if (isObj(priorPyodide) && isObj(pyodide) && out.languages.py) out.languages.py.pyodide = { ...priorPyodide, ...pyodide };
    if (isObj(priorWebr) && isObj(webr) && out.languages.r) out.languages.r.webr = { ...priorWebr, ...webr };
  }
  return out;
}

/** Internal codes of the languages a config disables. */
export function disabledLanguages(cfg?: ConfigInput) {
  const n = normalizeConfig(cfg);
  return LANGUAGES.filter((l) => n.languages[l]?.enabled === false);
}

/** Languages configured with `load: 'eager'` (browser bundles). */
export function eagerLanguages(cfg?: ConfigInput) {
  const n = normalizeConfig(cfg);
  return WASM_LANGUAGES.filter((l) => n.languages[l]?.load === 'eager');
}

/**
 * The TypeScript/JSX transform setting: 'sucrase' (default), false (ts/tsx/jsx blocks are a compile
 * error) or a custom `(code, { ts, jsx }) => string` function.
 */
export function tsTransformSetting(cfg?: ConfigInput): 'sucrase' | false | TsTransform {
  const n = normalizeConfig(cfg);
  const t: unknown = n.languages.ts?.transform;
  if (t === undefined || t === 'sucrase' || t === true) return 'sucrase';
  if (t === false || t === 'none') return false;
  if (typeof t === 'function') return t as TsTransform;
  throw langError("languages.typescript.transform must be 'sucrase', 'none', false or a function");
}

/**
 * Flat options for the browser runtime's `configure()` (only the keys the config sets, so the
 * runtime defaults stay in charge of everything else).
 */
export function browserRuntimeOptions(cfg?: ConfigInput): BrowserRuntimeOptions {
  const n = normalizeConfig(cfg);
  const o: BrowserRuntimeOptions = {};
  const py = n.languages.py || {};
  const pyo = py.pyodide ?? {};
  if (pyo.url) o.pyodideUrl = pyo.url;
  else if (pyo.indexURL) o.pyodideUrl = slash(pyo.indexURL) + 'pyodide.mjs';
  else if (pyo.version) o.pyodideUrl = `https://cdn.jsdelivr.net/pyodide/v${pyo.version}/full/pyodide.mjs`;
  if (pyo.indexURL || pyo.options) o.pyodideOptions = { ...(pyo.indexURL ? { indexURL: slash(pyo.indexURL) } : {}), ...(pyo.options || {}) };
  if (py.packages) o.pythonPackages = [...py.packages];
  if (py.autoInstall != null) o.pythonAutoInstall = !!py.autoInstall;

  const r = n.languages.r || {};
  const wr = r.webr ?? {};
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
export function nodeRuntimeOptions(cfg?: ConfigInput): NodeRuntimeSettings {
  const n = normalizeConfig(cfg);
  const o: NodeRuntimeSettings = {};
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
export function compileOptions(cfg?: ConfigInput): Pick<CompileOptions, 'disabledLangs' | 'tsTransform' | 'languageRegistry'> {
  const n = normalizeConfig(cfg);
  const o: Pick<CompileOptions, 'disabledLangs' | 'tsTransform' | 'languageRegistry'> = {};
  const disabled = disabledLanguages(n);
  if (disabled.length) o.disabledLangs = disabled;
  const t = tsTransformSetting(n);
  if (t !== 'sucrase') o.tsTransform = t;
  if (n.languagePlugins !== undefined) o.languageRegistry = registryFor(n.languagePlugins);
  return o;
}

const CONFIG_LANGUAGE_NAMES: Partial<Record<string, string>> = { py: 'python', ts: 'typescript', js: 'javascript' };

/** Error thrown by runtimes asked to load a disabled language. */
export function disabledLanguageError(lang: string) {
  return new Error(`krasl: ${LANGUAGE_NAMES[lang] || lang} is disabled by the Krasl configuration (languages.${CONFIG_LANGUAGE_NAMES[lang] || lang}.enabled = false)`);
}

export interface NodeRuntimeSettings { pythonExecutable?: string; pythonTransport?: 'pipe' | 'tcp'; rscript?: string; disabled?: string[] }
