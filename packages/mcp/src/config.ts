// Server configuration: defaults, environment variables and option merging.

export interface KraslMcpOptions {
  /** Register the `krasl_run` tool (arbitrary code execution). Default: true, unless `KRASL_MCP_ALLOW_RUN=0`. */
  allowRun?: boolean;
  /** Default `krasl_run` timeout in milliseconds. Default: 30000 (`KRASL_MCP_TIMEOUT_MS`). */
  defaultTimeoutMs?: number;
  /** Upper bound for a caller-supplied timeout. Default: 300000 (`KRASL_MCP_MAX_TIMEOUT_MS`). */
  maxTimeoutMs?: number;
  /** Maximum bytes kept per output stream (stdout, stderr). Default: 262144 (`KRASL_MCP_MAX_OUTPUT_BYTES`). */
  maxOutputBytes?: number;
  /** Working directory for runs that don't pass `cwd`. Default: a fresh temp directory per run (`KRASL_MCP_CWD`). */
  defaultCwd?: string;
  /** Whether callers may pass file `path`s and a `cwd` (filesystem access beyond temp dirs). Default: true, unless `KRASL_MCP_ALLOW_PATHS=0`. */
  allowPaths?: boolean;
  /** Path to the Krasl CLI script. Default: the CLI of the installed `@krasl/krasl` (`KRASL_MCP_KRASL_BIN`). */
  kraslBin?: string;
  /** Node.js executable used to run programs. Default: `process.execPath` (`KRASL_MCP_NODE`). */
  nodePath?: string;
  /** Directory of `.md` docs pages. Default: the bundled `docs/` (falls back to the monorepo's `apps/docs/content`). */
  docsDir?: string;
  /** Directory of `.krasl` examples. Default: the bundled `examples/` (falls back to the monorepo's `examples`). */
  examplesDir?: string;
}

export interface ResolvedConfig {
  allowRun: boolean;
  defaultTimeoutMs: number;
  maxTimeoutMs: number;
  maxOutputBytes: number;
  defaultCwd: string | undefined;
  allowPaths: boolean;
  kraslBin: string | undefined;
  nodePath: string;
  docsDir: string | undefined;
  examplesDir: string | undefined;
}

/** Parse a boolean-ish environment value. */
function envBool(v: string | undefined, fallback: boolean): boolean {
  if (v === undefined || v === '') return fallback;
  return !/^(0|false|no|off)$/i.test(v.trim());
}

/** Parse a positive integer environment value. */
function envInt(v: string | undefined, fallback: number): number {
  if (v === undefined || v === '') return fallback;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

/** Merge explicit options over environment variables over defaults. */
export function resolveConfig(options: KraslMcpOptions = {}, env: NodeJS.ProcessEnv = process.env): ResolvedConfig {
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
