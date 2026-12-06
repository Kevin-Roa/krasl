// Discover and load a Krasl config file (Node only).
//
// Search order, starting in `cwd` and walking up (first match wins):
//   krasl.config.js, krasl.config.mjs, krasl.config.cjs, krasl.config.json, then a "krasl" key in package.json
// The walk stops at the project boundary: the first directory that contains a package.json or a
// .git entry (that directory is still searched), so configs above the project are never picked up.
// On POSIX, discovered files that are world-writable or owned by another user (not root) are
// skipped with a warning. `allowJs: false` (used by `krasl check` / `krasl compile`) never runs a
// discovered JS config; the search moves on to krasl.config.json and the package.json "krasl" key in
// the same directory (and further up, until the project boundary) before falling back to defaults.
// An explicitly named config (--config / KRASL_CONFIG) always loads.
// KRASL_CONFIG=<path> uses that file instead; KRASL_CONFIG=false (or 0/off/none) disables discovery.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve, isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { normalizeConfig } from './normalize.js';

export const CONFIG_FILES = ['krasl.config.js', 'krasl.config.mjs', 'krasl.config.cjs', 'krasl.config.json'];

const OFF = /^(false|0|off|none|no)$/i;

function readPackageKey(file) {
  try {
    const pkg = JSON.parse(readFileSync(file, 'utf8'));
    return pkg && typeof pkg === 'object' && pkg.krasl && typeof pkg.krasl === 'object' ? pkg.krasl : null;
  } catch { return null; }
}

const warnDefault = (msg) => process.stderr.write(`krasl: ${msg}\n`);

/**
 * Why a discovered config file must not be trusted (POSIX only), or null when it is fine.
 * @param {{ mode: number, uid: number }} st  fs.Stats of the file
 * @param {number} uid  the current user's uid
 */
export function unsafeConfigReason(st, uid) {
  if (st.mode & 0o002) return 'it is world-writable';
  if (st.uid !== uid && st.uid !== 0) return `it is owned by another user (uid ${st.uid})`;
  return null;
}

function trusted(file, warn) {
  if (process.platform === 'win32' || typeof process.getuid !== 'function') return true;
  let st;
  try { st = statSync(file); } catch { return false; }
  const why = unsafeConfigReason(st, process.getuid());
  if (why) warn(`ignoring config ${file}: ${why}`);
  return !why;
}

/**
 * @typedef {{ cwd?: string, configFile?: string | false, allowJs?: boolean, warn?: (msg: string) => void }} LoadOptions
 *   `allowJs: false` never runs a discovered krasl.config.{js,mjs,cjs} (an explicit `configFile` still loads).
 */

const isJsConfig = (file) => /\.(js|mjs|cjs)$/.test(file);
const requireConfig = createRequire(import.meta.url);
let configLoadSequence = 0;

/**
 * Locate the config that applies to `cwd`.
 * @param {string} [cwd]
 * @param {{ configFile?: string | false, allowJs?: boolean, stopAt?: string, useEnv?: boolean, warn?: (msg: string) => void }} [opts]
 * @returns {{ file: string, key?: 'krasl' } | null}  `key` is set for package.json configs
 */
export function findConfigFile(cwd = process.cwd(), { configFile, allowJs = true, stopAt, useEnv = true, warn = warnDefault } = {}) {
  const env = useEnv ? process.env.KRASL_CONFIG : undefined;
  const explicit = configFile ?? (env && !OFF.test(env) ? env : undefined);
  if (configFile === false || (configFile === undefined && env && OFF.test(env))) return null;
  if (explicit) {
    const file = isAbsolute(explicit) ? explicit : resolve(cwd, explicit);
    if (!existsSync(file)) throw configError(`config file not found: ${file}`);
    return /(^|[\\/])package\.json$/.test(file) ? { file, key: 'krasl' } : { file };
  }
  let dir = resolve(cwd);
  while (true) {
    for (const name of CONFIG_FILES) {
      const file = join(dir, name);
      if (!existsSync(file) || !trusted(file, warn)) continue;
      if (isJsConfig(file) && !allowJs) {
        // fall through to the next candidate (krasl.config.json, then package.json "krasl") before defaults
        warn(`not running ${file} for this command (JS configs only load for run/eval/repl/config); pass --config to load it`);
        continue;
      }
      return { file };
    }
    const pkg = join(dir, 'package.json');
    const hasPkg = existsSync(pkg);
    if (hasPkg && readPackageKey(pkg) && trusted(pkg, warn)) return { file: pkg, key: 'krasl' };
    if (dir === stopAt || hasPkg || existsSync(join(dir, '.git'))) return null; // project boundary
    const up = dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}

function configError(msg, cause) {
  const e = new Error(`krasl config: ${msg}`);
  e.name = 'KraslConfigError';
  if (cause) e.cause = cause;
  return e;
}

async function settle(value, file) {
  let v = value && typeof value === 'object' && 'default' in value ? value.default : value;
  if (typeof v === 'function') v = await v();
  if (v == null) return {};
  if (typeof v !== 'object') throw configError(`${file} must export a config object`);
  return v;
}

function settleSync(value, file) {
  let v = value && typeof value === 'object' && 'default' in value ? value.default : value;
  if (typeof v === 'function') v = v();
  if (v && typeof v.then === 'function') throw configError(`${file} exports an async config; it can only be loaded with loadConfig() (async)`);
  if (v == null) return {};
  if (typeof v !== 'object') throw configError(`${file} must export a config object`);
  return v;
}

/**
 * Load the Krasl config for `cwd` (async; supports ESM configs with top-level await and async factories).
 * @param {LoadOptions} [opts]
 * @returns {Promise<{ config: import('../config.js').NormalizedConfig, file: string | null }>} the normalized config and where it came from
 */
export async function loadConfig({ cwd = process.cwd(), configFile, allowJs, warn } = {}) {
  const found = findConfigFile(cwd, { configFile, allowJs, warn });
  if (!found) return { config: normalizeConfig({}), file: null };
  const { file, key } = found;
  try {
    let raw;
    if (key) raw = readPackageKey(file) || {};
    else if (file.endsWith('.json')) raw = JSON.parse(readFileSync(file, 'utf8'));
    else {
      // Reload the config itself in both module systems. ESM query strings alone leave CJS cached.
      delete requireConfig.cache[requireConfig.resolve(file)];
      raw = await settle(await import(pathToFileURL(file).href + `?load=${++configLoadSequence}`), file);
    }
    return { config: normalizeConfig(raw), file };
  } catch (/** @type {any} */ e) {
    if (e && e.name === 'KraslConfigError') throw e;
    throw configError(`failed to load ${file}: ${e && e.message}`, e);
  }
}

/**
 * Synchronous variant used by the Node module hooks. JS configs are loaded with require(), which
 * handles ESM files on Node >= 20.19 / 22.12 as long as they do not use top-level await.
 * @param {LoadOptions} [opts]
 * @returns {{ config: import('../config.js').NormalizedConfig, file: string | null }}
 */
export function loadConfigSync({ cwd = process.cwd(), configFile, allowJs, warn } = {}) {
  const found = findConfigFile(cwd, { configFile, allowJs, warn });
  if (!found) return { config: normalizeConfig({}), file: null };
  const { file, key } = found;
  try {
    let raw;
    if (key) raw = readPackageKey(file) || {};
    else if (file.endsWith('.json')) raw = JSON.parse(readFileSync(file, 'utf8'));
    else raw = settleSync(requireConfig(file), file);
    return { config: normalizeConfig(raw), file };
  } catch (/** @type {any} */ e) {
    if (e && e.name === 'KraslConfigError') throw e;
    const hint = e && /ERR_REQUIRE_(ASYNC_MODULE|ESM)/.test(e.code || '') ? ' (top-level await is not supported here; use krasl.config.json or a synchronous module)' : '';
    throw configError(`failed to load ${file}: ${e && e.message}${hint}`, e);
  }
}
