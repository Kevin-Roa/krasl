import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

/** Options for {@link createServer}. Each falls back to an environment variable, then a default. */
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
  /** Whether callers may pass file `path`s and a `cwd`. Default: true, unless `KRASL_MCP_ALLOW_PATHS=0`. */
  allowPaths?: boolean;
  /** Path to the Krasl CLI script. Default: `bin/krasl.js` of the installed `@krasl/krasl` (`KRASL_MCP_KRASL_BIN`). */
  kraslBin?: string;
  /** Node.js executable used to run programs. Default: `process.execPath` (`KRASL_MCP_NODE`). */
  nodePath?: string;
  /** Directory of `.md` docs pages. Default: the bundled `docs/`. */
  docsDir?: string;
  /** Directory of `.krasl` examples. Default: the bundled `examples/`. */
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

export interface Diagnostic {
  severity: 'error' | 'warning';
  /** Message without the `file:line:col:` prefix or code frame. */
  message: string;
  file: string;
  /** 1-based line, when known. */
  line: number | null;
  /** 1-based column, when known. */
  column: number | null;
  /** The offending source line with a caret under the column. */
  frame?: string;
  /** Suggested fix for common mistakes. */
  hint?: string;
  /** Kind of type error (`type-mismatch`, `arg-type`, `unknown-member`, ...). */
  code?: string;
}

export interface CheckOptions {
  /** Type checking after a successful compile. Default: `'basic'`. */
  typeCheck?: 'off' | 'basic' | 'strict';
}

export interface CheckResult {
  ok: boolean;
  diagnostics: Diagnostic[];
}

export interface CompileOptions {
  file?: string;
  target?: 'node' | 'browser';
  runtimeUrl?: string;
  sourceMap?: boolean;
}

export interface CompileResult {
  ok: boolean;
  code?: string;
  runtimeUrl: string;
  diagnostics: Diagnostic[];
}

export interface RunRequest {
  /** Krasl source to run (written to a temp file). */
  source?: string;
  /** Existing .krasl file to run (absolute path). */
  file?: string;
  args?: string[];
  stdin?: string;
  /** Working directory. Default: a fresh temp directory. */
  cwd?: string;
  env?: Record<string, string>;
  timeoutMs: number;
  maxOutputBytes: number;
  kraslBin: string;
  nodePath: string;
}

export interface RunResult {
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  durationMs: number;
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  cwd: string;
  /** Set when the process could not be started. */
  error?: string;
}

export interface RuntimeInfo {
  available: boolean;
  version?: string;
  command?: string;
  executable?: string;
  packages?: Record<string, string | null>;
  note?: string;
}

export interface EnvironmentReport {
  node: { version: string; executable: string; platform: string; arch: string };
  krasl: { version: string | null; bin: string | null };
  python: RuntimeInfo;
  r: RuntimeInfo;
  lua: RuntimeInfo;
  typescript: RuntimeInfo;
}

export interface DocSection {
  heading: string;
  level: number;
  anchor: string;
  text: string;
}

export interface DocPage {
  slug: string;
  title: string;
  uri: string;
  text: string;
  sections: DocSection[];
}

export interface Example {
  name: string;
  uri: string;
  description: string;
  languages: string[];
  source: string;
}

export interface SearchHit {
  slug: string;
  page: string;
  heading: string;
  anchor: string;
  uri: string;
  score: number;
  snippet: string;
}

export declare class ContentStore {
  constructor(dirs?: { docsDir?: string; examplesDir?: string });
  readonly docsDir: string | undefined;
  readonly examplesDir: string | undefined;
  docs(): DocPage[];
  doc(slug: string): DocPage | undefined;
  examples(): Example[];
  example(name: string): Example | undefined;
  search(query: string, limit?: number): SearchHit[];
}

export declare const SERVER_NAME: string;
export declare const SERVER_VERSION: string;
/** The one-page Krasl primer served by the `write_krasl` prompt and `krasl://primer`. */
export declare const PRIMER: string;

/** Create a Krasl MCP server (not yet connected to a transport). */
export declare function createServer(options?: KraslMcpOptions): McpServer;
/** Create a server and serve it over stdio until stdin closes. */
export declare function startStdioServer(options?: KraslMcpOptions): Promise<McpServer>;
/** Merge explicit options over `KRASL_MCP_*` environment variables over defaults. */
export declare function resolveConfig(options?: KraslMcpOptions, env?: NodeJS.ProcessEnv): ResolvedConfig;
/** Parse, compile and type-check Krasl source, reporting problems as diagnostics (type errors make it not ok). */
export declare function checkSource(source: string, file?: string, options?: CheckOptions): CheckResult;
/** Compile Krasl source to a JavaScript ES module. */
export declare function compileSource(source: string, opts?: CompileOptions): CompileResult;
/** Run a Krasl program in a child process with a timeout and output caps. */
export declare function runKrasl(req: RunRequest): Promise<RunResult>;
/** Locate the Krasl CLI script of the installed `@krasl/krasl`. */
export declare function findKraslBin(override?: string): string;
/** Probe Node, Krasl, Python, R, Lua and TypeScript support. */
export declare function environmentReport(kraslBin: string | undefined): Promise<EnvironmentReport>;
