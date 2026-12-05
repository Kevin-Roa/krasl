#!/usr/bin/env node
// krasl-mcp: Model Context Protocol server for Krasl over stdio.
// Stdout carries the protocol, so diagnostics go to stderr only.
import { startStdioServer, SERVER_VERSION } from '../src/index.js';
import { resolveConfig } from '../src/config.js';

const HELP = `krasl-mcp ${SERVER_VERSION} — Model Context Protocol server for Krasl (stdio)

Usage:
  krasl-mcp [--no-run] [--no-paths] [--timeout <ms>] [--max-timeout <ms>]
            [--max-output <bytes>] [--cwd <dir>]

Options (each also has an environment variable):
  --no-run              disable the krasl_run tool          KRASL_MCP_ALLOW_RUN=0
  --no-paths            only accept inline source, no file  KRASL_MCP_ALLOW_PATHS=0
                        paths or cwd
  --timeout <ms>        default run timeout (30000)         KRASL_MCP_TIMEOUT_MS
  --max-timeout <ms>    largest timeout a caller may ask    KRASL_MCP_MAX_TIMEOUT_MS
                        for (300000)
  --max-output <bytes>  cap per output stream (262144)      KRASL_MCP_MAX_OUTPUT_BYTES
  --cwd <dir>           default working directory for runs  KRASL_MCP_CWD
                        (default: a fresh temp dir per run)
  (env only)            Krasl CLI to run programs with      KRASL_MCP_KRASL_BIN
  (env only)            Node.js executable for runs         KRASL_MCP_NODE
`;

/** @type {import('../src/index.js').KraslMcpOptions} */
const options = {};
const argv = process.argv.slice(2);

/**
 * @param {string} flag
 * @param {string | undefined} v
 * @returns {number}
 */
function num(flag, v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) { process.stderr.write(`krasl-mcp: ${flag} needs a positive number\n`); process.exit(2); }
  return Math.floor(n);
}

for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  switch (a) {
    case '-h': case '--help': process.stdout.write(HELP); process.exit(0); break;
    case '-v': case '--version': process.stdout.write(SERVER_VERSION + '\n'); process.exit(0); break;
    case '--no-run': options.allowRun = false; break;
    case '--no-paths': options.allowPaths = false; break;
    case '--timeout': options.defaultTimeoutMs = num(a, argv[++i]); break;
    case '--max-timeout': options.maxTimeoutMs = num(a, argv[++i]); break;
    case '--max-output': options.maxOutputBytes = num(a, argv[++i]); break;
    case '--cwd': options.defaultCwd = argv[++i]; break;
    default: process.stderr.write(`krasl-mcp: unknown option ${a}\n${HELP}`); process.exit(2);
  }
}

if (resolveConfig(options).allowRun) {
  process.stderr.write('krasl-mcp: krasl_run is enabled and executes arbitrary code (Krasl, Python, R, Lua, JS) as this user; disable it with KRASL_MCP_ALLOW_RUN=0 or --no-run\n');
}

try {
  await startStdioServer(options);
} catch (e) {
  process.stderr.write(`krasl-mcp: ${e instanceof Error ? e.stack : String(e)}\n`);
  process.exit(1);
}
