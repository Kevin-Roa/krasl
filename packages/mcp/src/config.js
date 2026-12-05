// Server configuration: defaults, environment variables and option merging.

/**
 * @typedef {object} KraslMcpOptions
 * @property {boolean} [allowRun] Register the `krasl_run` tool (arbitrary code execution). Default: true, unless `KRASL_MCP_ALLOW_RUN=0`.
 * @property {number} [defaultTimeoutMs] Default `krasl_run` timeout in milliseconds. Default: 30000 (`KRASL_MCP_TIMEOUT_MS`).
 * @property {number} [maxTimeoutMs] Upper bound for a caller-supplied timeout. Default: 300000 (`KRASL_MCP_MAX_TIMEOUT_MS`).
 * @property {number} [maxOutputBytes] Maximum bytes kept per output stream (stdout, stderr). Default: 262144 (`KRASL_MCP_MAX_OUTPUT_BYTES`).
 * @property {string} [defaultCwd] Working directory for runs that don't pass `cwd`. Default: a fresh temp directory per run (`KRASL_MCP_CWD`).
 * @property {boolean} [allowPaths] Whether callers may pass file `path`s and a `cwd` (filesystem access beyond temp dirs). Default: true, unless `KRASL_MCP_ALLOW_PATHS=0`.
 * @property {string} [kraslBin] Path to the Krasl CLI script. Default: the `bin/krasl.js` of the installed `@krasl/krasl` (`KRASL_MCP_KRASL_BIN`).
 * @property {string} [nodePath] Node.js executable used to run programs. Default: `process.execPath` (`KRASL_MCP_NODE`).
 * @property {string} [docsDir] Directory of `.md` docs pages. Default: the bundled `docs/` (falls back to the monorepo's `apps/docs/content`).
 * @property {string} [examplesDir] Directory of `.krasl` examples. Default: the bundled `examples/` (falls back to the monorepo's `examples`).
 */

/**
 * @typedef {object} ResolvedConfig
 * @property {boolean} allowRun
 * @property {number} defaultTimeoutMs
 * @property {number} maxTimeoutMs
 * @property {number} maxOutputBytes
 * @property {string | undefined} defaultCwd
 * @property {boolean} allowPaths
 * @property {string | undefined} kraslBin
 * @property {string} nodePath
 * @property {string | undefined} docsDir
 * @property {string | undefined} examplesDir
 */

/**
 * Parse a boolean-ish environment value.
 * @param {string | undefined} v
 * @param {boolean} fallback
 * @returns {boolean}
 */
function envBool(v, fallback) {
  if (v === undefined || v === '') return fallback;
  return !/^(0|false|no|off)$/i.test(v.trim());
}

/**
 * Parse a positive integer environment value.
 * @param {string | undefined} v
 * @param {number} fallback
 * @returns {number}
 */
function envInt(v, fallback) {
  if (v === undefined || v === '') return fallback;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

/**
 * Merge explicit options over environment variables over defaults.
 * @param {KraslMcpOptions} [options]
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {ResolvedConfig}
 */
export function resolveConfig(options = {}, env = process.env) {
  const maxTimeoutMs = options.maxTimeoutMs ?? envInt(env.KRASL_MCP_MAX_TIMEOUT_MS, 300_000);
  const defaultTimeoutMs = Math.min(options.defaultTimeoutMs ?? envInt(env.KRASL_MCP_TIMEOUT_MS, 30_000), maxTimeoutMs);
  return {
    allowRun: options.allowRun ?? envBool(env.KRASL_MCP_ALLOW_RUN, true),
    defaultTimeoutMs,
    maxTimeoutMs,
    maxOutputBytes: options.maxOutputBytes ?? envInt(env.KRASL_MCP_MAX_OUTPUT_BYTES, 256 * 1024),
    defaultCwd: options.defaultCwd ?? (env.KRASL_MCP_CWD || undefined),
    allowPaths: options.allowPaths ?? envBool(env.KRASL_MCP_ALLOW_PATHS, true),
    kraslBin: options.kraslBin ?? (env.KRASL_MCP_KRASL_BIN || undefined),
    nodePath: options.nodePath ?? (env.KRASL_MCP_NODE || process.execPath),
    docsDir: options.docsDir,
    examplesDir: options.examplesDir,
  };
}
