// @krasl/mcp: a Model Context Protocol server for the Krasl language.
//
//   import { createServer, startStdioServer } from '@krasl/mcp';
//   const server = createServer({ allowRun: false });
//   await server.connect(transport);
import { readFileSync, existsSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename, isAbsolute, resolve } from 'node:path';
import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { resolveConfig } from './config.js';
import { ContentStore } from './content.js';
import { checkSource, compileSource } from './diagnostics.js';
import { environmentReport } from './environment.js';
import { findKraslBin, runKrasl } from './runner.js';
import { PRIMER } from './primer.js';

export { resolveConfig } from './config.js';
export { ContentStore } from './content.js';
export { checkSource, compileSource } from './diagnostics.js';
export { runKrasl, findKraslBin } from './runner.js';
export { environmentReport } from './environment.js';
export { PRIMER } from './primer.js';

/** @type {{name: string, version: string}} */
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

export const SERVER_NAME = 'krasl';
export const SERVER_VERSION = pkg.version;

/**
 * @typedef {import('./config.js').KraslMcpOptions} KraslMcpOptions
 * @typedef {import('@modelcontextprotocol/sdk/types.js').CallToolResult} CallToolResult
 */

/** Thrown for invalid tool input; reported to the client as an `isError` result. */
class ToolInputError extends Error {}

/**
 * Text + structured result.
 * @param {string} text
 * @param {Record<string, unknown>} [structured]
 * @returns {CallToolResult}
 */
function result(text, structured) {
  /** @type {CallToolResult} */
  const r = { content: [{ type: 'text', text }] };
  if (structured) r.structuredContent = structured;
  return r;
}

/**
 * Error result.
 * @param {string} message
 * @returns {CallToolResult}
 */
function failure(message) {
  return { content: [{ type: 'text', text: message }], isError: true };
}

/**
 * Wrap a tool handler so thrown errors become `isError` results.
 * @template A
 * @param {(args: A) => Promise<CallToolResult> | CallToolResult} fn
 * @returns {(args: A) => Promise<CallToolResult>}
 */
function guarded(fn) {
  return async (args) => {
    try {
      return await fn(args);
    } catch (e) {
      return failure(e instanceof Error ? e.message : String(e));
    }
  };
}

/**
 * Format diagnostics for humans.
 * @param {import('./diagnostics.js').Diagnostic[]} diagnostics
 * @returns {string}
 */
function formatDiagnostics(diagnostics) {
  return diagnostics.map((d) => {
    let s = `${d.file}:${d.line ?? '?'}:${d.column ?? '?'}: ${d.severity}: ${d.message}${d.code ? ` (${d.code})` : ''}`;
    if (d.frame) s += '\n' + d.frame;
    if (d.hint) s += `\n  hint: ${d.hint}`;
    return s;
  }).join('\n\n');
}

const sourceShape = {
  source: z.string().optional().describe('Krasl source code. Pass either `source` or `path`.'),
  path: z.string().optional().describe('Path to an existing .krasl file (absolute, or relative to the server working directory). Pass either `source` or `path`.'),
};

/**
 * Create a Krasl MCP server (not yet connected to a transport).
 * @param {KraslMcpOptions} [options]
 * @returns {McpServer}
 */
export function createServer(options = {}) {
  const config = resolveConfig(options);
  const content = new ContentStore({ docsDir: config.docsDir, examplesDir: config.examplesDir });
  /** @type {string | undefined} */
  let kraslBin;
  try { kraslBin = findKraslBin(config.kraslBin); } catch { kraslBin = undefined; }

  const instructions = [
    'Tools for the Krasl polyglot language (.krasl files; Krasl syntax plus embedded Python, R, Lua, JS, TS and JSX).',
    'Before writing Krasl, read the `write_krasl` prompt or the krasl://docs/language and krasl://docs/interop resources, or search with krasl_docs.',
    'Always run krasl_check on code you write and fix the diagnostics' + (config.allowRun ? ', then run it with krasl_run.' : '. Running code is disabled on this server.'),
  ].join(' ');

  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION }, { instructions });

  /**
   * Resolve a caller-supplied path, honouring `allowPaths`.
   * @param {string} p
   * @param {string} [base]
   * @returns {string}
   */
  const resolvePath = (p, base) => {
    if (!config.allowPaths) throw new ToolInputError('File paths are disabled on this server (KRASL_MCP_ALLOW_PATHS=0); pass `source` instead.');
    return isAbsolute(p) ? p : resolve(base ?? config.defaultCwd ?? process.cwd(), p);
  };

  /**
   * Get source text and a display file name from `source` / `path`.
   * @param {{source?: string, path?: string}} args
   * @returns {Promise<{source: string, file: string}>}
   */
  const loadSource = async ({ source, path }) => {
    if ((source === undefined) === (path === undefined)) throw new ToolInputError('Pass exactly one of `source` or `path`.');
    if (source !== undefined) return { source, file: 'main.krasl' };
    const abs = resolvePath(/** @type {string} */ (path));
    if (!existsSync(abs)) throw new ToolInputError(`File not found: ${abs}`);
    return { source: await readFile(abs, 'utf8'), file: abs };
  };

  // ------------------------------------------------------------ krasl_check
  server.registerTool('krasl_check', {
    title: 'Check Krasl code',
    description: 'Parse, compile and type-check Krasl code without running it. Returns structured diagnostics (message, 1-based line/column, code frame and a fix hint for common mistakes; type errors carry a `code`). Use it on every program you write before running it.',
    inputSchema: {
      ...sourceShape,
      type_check: z.enum(['off', 'basic', 'strict']).optional().describe('Type checking: basic (default) reports what is certainly wrong, strict also undeclared names and possibly-nil values, off only checks syntax.'),
    },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  }, guarded(async (args) => {
    const { source, file } = await loadSource(args);
    const r = checkSource(source, file, { typeCheck: args.type_check });
    const text = r.ok && !r.diagnostics.length ? `${basename(file)}: ok (no syntax, compile or type errors)` : formatDiagnostics(r.diagnostics);
    return result(text, { ok: r.ok, diagnostics: r.diagnostics });
  }));

  // ---------------------------------------------------------- krasl_compile
  server.registerTool('krasl_compile', {
    title: 'Compile Krasl to JavaScript',
    description: 'Compile Krasl code to a JavaScript ES module and return the generated code. target "node" (default) imports @krasl/krasl/runtime; "browser" imports the browser runtime (Pyodide/webR, R calls become async).',
    inputSchema: {
      ...sourceShape,
      target: z.enum(['node', 'browser']).optional().describe('Runtime target. Default: node.'),
      runtime_url: z.string().optional().describe('Module specifier the output imports the Krasl runtime from (overrides the target default).'),
      source_map: z.boolean().optional().describe('Append an inline source map. Default: false.'),
    },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  }, guarded(async (args) => {
    const { source, file } = await loadSource(args);
    const r = compileSource(source, { file, target: args.target, runtimeUrl: args.runtime_url, sourceMap: args.source_map });
    if (!r.ok) return result(formatDiagnostics(r.diagnostics), { ok: false, diagnostics: r.diagnostics });
    return result(r.code ?? '', { ok: true, target: args.target ?? 'node', runtimeUrl: r.runtimeUrl, code: r.code, diagnostics: [] });
  }));

  // -------------------------------------------------------------- krasl_run
  if (config.allowRun) {
    server.registerTool('krasl_run', {
      title: 'Run a Krasl program',
      description: [
        'Run Krasl code (or a .krasl file) in a separate Node.js process and return stdout, stderr and the exit code.',
        'This executes arbitrary code with the permissions of the user running the MCP server (Python/R/JS code can read files, use the network, etc.).',
        `Runs in a fresh temporary directory unless \`cwd\` is given; killed after timeout_ms (default ${config.defaultTimeoutMs}, max ${config.maxTimeoutMs}); each output stream is capped at ${config.maxOutputBytes} bytes.`,
        'stdin is empty unless `stdin` is passed. Code passed as `source` is saved as main.krasl in a temp dir, so relative `use "./x"` imports only work with `path`.',
      ].join(' '),
      inputSchema: {
        ...sourceShape,
        args: z.array(z.string()).optional().describe('Command-line arguments (available as `args` in Krasl).'),
        stdin: z.string().optional().describe('Text to feed to standard input.'),
        cwd: z.string().optional().describe('Working directory. Default: a new temp directory (or the directory of `path`).'),
        env: z.record(z.string(), z.string()).optional().describe('Extra environment variables, e.g. {"KRASL_PYTHON": "/usr/bin/python3"}.'),
        timeout_ms: z.number().int().positive().optional().describe(`Timeout in milliseconds (default ${config.defaultTimeoutMs}, max ${config.maxTimeoutMs}).`),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    }, guarded(async (args) => {
      if (!kraslBin) throw new Error('Could not locate the Krasl CLI (@krasl/krasl). Set KRASL_MCP_KRASL_BIN.');
      if ((args.source === undefined) === (args.path === undefined)) throw new ToolInputError('Pass exactly one of `source` or `path`.');
      const cwd = args.cwd !== undefined ? resolvePath(args.cwd) : config.defaultCwd;
      /** @type {string | undefined} */
      let file;
      let runCwd = cwd;
      if (args.path !== undefined) {
        file = resolvePath(args.path, cwd);
        if (!existsSync(file) || !statSync(file).isFile()) throw new ToolInputError(`File not found: ${file}`);
        runCwd ??= resolve(file, '..');
      }
      const timeoutMs = Math.min(args.timeout_ms ?? config.defaultTimeoutMs, config.maxTimeoutMs);
      const r = await runKrasl({
        source: args.source, file, args: args.args, stdin: args.stdin, cwd: runCwd, env: args.env,
        timeoutMs, maxOutputBytes: config.maxOutputBytes, kraslBin, nodePath: config.nodePath,
      });
      if (r.error) return failure(`Failed to start the Krasl process: ${r.error}`);
      const status = r.timedOut ? `timed out after ${timeoutMs} ms (process tree killed)`
        : r.signal ? `killed by ${r.signal}` : `exit code ${r.exitCode}`;
      const parts = [`${status} in ${r.durationMs} ms`];
      parts.push(`--- stdout${r.stdoutTruncated ? ' (truncated)' : ''} ---\n${r.stdout}`);
      if (r.stderr || r.stderrTruncated) parts.push(`--- stderr${r.stderrTruncated ? ' (truncated)' : ''} ---\n${r.stderr}`);
      return result(parts.join('\n'), { ...r });
    }));
  }

  // ------------------------------------------------------ examples
  server.registerTool('krasl_list_examples', {
    title: 'List Krasl examples',
    description: 'List the bundled example programs with a description and the embedded languages each uses. Read one with krasl_get_example or the krasl://examples/<name> resource.',
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  }, guarded(async () => {
    const list = content.examples().map(({ name, uri, description, languages }) => ({ name, uri, description, languages }));
    const text = list.map((e) => `- ${e.name} [${e.languages.join(', ') || 'krasl'}]: ${e.description.split('\n')[0]}`).join('\n') || 'No examples bundled.';
    return result(text, { examples: list });
  }));

  server.registerTool('krasl_get_example', {
    title: 'Get a Krasl example',
    description: 'Return the full source of a bundled example program.',
    inputSchema: { name: z.string().describe('Example name from krasl_list_examples, e.g. "hello".') },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  }, guarded(async ({ name }) => {
    const ex = content.example(name);
    if (!ex) throw new ToolInputError(`Unknown example "${name}". Available: ${content.examples().map((e) => e.name).join(', ')}`);
    return result(ex.source, { name: ex.name, uri: ex.uri, languages: ex.languages, source: ex.source });
  }));

  // ------------------------------------------------------------- krasl_docs
  server.registerTool('krasl_docs', {
    title: 'Search and read the Krasl docs',
    description: 'Search the Krasl documentation (pass `query`), read a page (pass `page`, optionally `section`), or list the pages (no arguments). Pages include getting-started, language, language-plugins, interop, react, bundlers, and architecture.',
    inputSchema: {
      query: z.string().optional().describe('Search terms, e.g. "pattern matching guard" or "numpy arrays".'),
      page: z.string().optional().describe('Page slug to read, e.g. "language".'),
      section: z.string().optional().describe('With `page`: only return the section whose heading or anchor matches.'),
      limit: z.number().int().positive().max(50).optional().describe('Max search results (default 8).'),
    },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  }, guarded(async ({ query, page, section, limit }) => {
    if (page !== undefined) {
      const p = content.doc(page);
      if (!p) throw new ToolInputError(`Unknown docs page "${page}". Pages: ${content.docs().map((d) => d.slug).join(', ')}`);
      if (section !== undefined) {
        const want = section.toLowerCase().replace(/^#/, '');
        const idx = p.sections.findIndex((s) => s.anchor === want || s.heading.toLowerCase() === want);
        const i = idx >= 0 ? idx : p.sections.findIndex((s) => s.heading.toLowerCase().includes(want));
        if (i < 0) throw new ToolInputError(`No section "${section}" in ${p.slug}. Sections: ${p.sections.map((s) => s.heading).filter(Boolean).join(' | ')}`);
        // include subsections (deeper headings) that follow
        const lvl = p.sections[i].level;
        const parts = [p.sections[i].text];
        for (let j = i + 1; j < p.sections.length && p.sections[j].level > lvl; j++) parts.push(p.sections[j].text);
        return result(parts.join('\n\n'), { slug: p.slug, title: p.title, section: p.sections[i].heading, uri: `${p.uri}#${p.sections[i].anchor}` });
      }
      return result(p.text, { slug: p.slug, title: p.title, uri: p.uri });
    }
    if (query !== undefined && query.trim()) {
      const hits = content.search(query, limit ?? 8);
      const text = hits.length
        ? hits.map((h) => `## ${h.page} › ${h.heading} (${h.uri})\n${h.snippet}`).join('\n\n')
        : `No matches for "${query}". Try fewer or different words, or read a page directly.`;
      return result(text, { query, results: hits });
    }
    const pages = content.docs().map((d) => ({ slug: d.slug, title: d.title, uri: d.uri, sections: d.sections.filter((s) => s.level === 2).map((s) => s.heading) }));
    return result(pages.map((p) => `- ${p.slug}: ${p.title} — ${p.sections.join(', ')}`).join('\n'), { pages });
  }));

  // ------------------------------------------------------ krasl_environment
  server.registerTool('krasl_environment', {
    title: 'Krasl environment report',
    description: 'Report which runtimes Krasl programs can use here: Node.js, Krasl version, Python (+ numpy, pandas), R (+ jsonlite), Lua and TypeScript, plus this server\'s run limits.',
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  }, guarded(async () => {
    const report = await environmentReport(kraslBin);
    const server = {
      runEnabled: config.allowRun, pathsEnabled: config.allowPaths, defaultTimeoutMs: config.defaultTimeoutMs,
      maxTimeoutMs: config.maxTimeoutMs, maxOutputBytes: config.maxOutputBytes, defaultCwd: config.defaultCwd ?? '(temp dir per run)',
    };
    const fmt = (/** @type {import('./environment.js').RuntimeInfo} */ r) => r.available
      ? `${r.version ?? 'available'}${r.command ? ` (${r.command})` : ''}${r.packages ? ' ' + Object.entries(r.packages).map(([k, v]) => `${k}=${v ?? 'missing'}`).join(' ') : ''}${r.note ? ` — ${r.note}` : ''}`
      : `not available — ${r.note}`;
    const text = [
      `node: ${report.node.version} (${report.node.platform}/${report.node.arch})`,
      `krasl: ${report.krasl.version ?? 'not found'}`,
      `python: ${fmt(report.python)}`,
      `r: ${fmt(report.r)}`,
      `lua: ${fmt(report.lua)}`,
      `typescript/jsx: ${fmt(report.typescript)}`,
      `krasl_run: ${server.runEnabled ? `enabled (timeout ${server.defaultTimeoutMs} ms, max ${server.maxTimeoutMs} ms, output cap ${server.maxOutputBytes} bytes/stream)` : 'disabled'}`,
    ].join('\n');
    return result(text, { ...report, server });
  }));

  // -------------------------------------------------------------- resources
  server.registerResource('krasl-docs', new ResourceTemplate('krasl://docs/{slug}', {
    list: async () => ({
      resources: content.docs().map((d) => ({ uri: d.uri, name: d.slug, title: d.title, mimeType: 'text/markdown', description: `Krasl docs: ${d.title}` })),
    }),
    complete: { slug: (v) => content.docs().map((d) => d.slug).filter((s) => s.startsWith(v)) },
  }), {
    title: 'Krasl documentation',
    description: 'Krasl documentation pages (markdown).',
    mimeType: 'text/markdown',
  }, async (uri, { slug }) => {
    const p = content.doc(String(slug));
    if (!p) throw new Error(`Unknown docs page: ${uri.href}`);
    return { contents: [{ uri: p.uri, mimeType: 'text/markdown', text: p.text }] };
  });

  server.registerResource('krasl-examples', new ResourceTemplate('krasl://examples/{name}', {
    list: async () => ({
      resources: content.examples().map((e) => ({ uri: e.uri, name: e.name, mimeType: 'text/x-krasl', description: e.description.split('\n')[0] || `Krasl example ${e.name}` })),
    }),
    complete: { name: (v) => content.examples().map((e) => e.name).filter((n) => n.startsWith(v)) },
  }), {
    title: 'Krasl examples',
    description: 'Example Krasl programs.',
    mimeType: 'text/x-krasl',
  }, async (uri, { name }) => {
    const e = content.example(String(name));
    if (!e) throw new Error(`Unknown example: ${uri.href}`);
    return { contents: [{ uri: e.uri, mimeType: 'text/x-krasl', text: e.source }] };
  });

  server.registerResource('krasl-primer', 'krasl://primer', {
    title: 'Krasl primer',
    description: 'One-page summary of Krasl syntax and polyglot embedding.',
    mimeType: 'text/markdown',
  }, async (uri) => ({ contents: [{ uri: uri.href, mimeType: 'text/markdown', text: PRIMER }] }));

  // ---------------------------------------------------------------- prompts
  server.registerPrompt('write_krasl', {
    title: 'Write a Krasl program',
    description: 'A concise Krasl language primer plus a task; the model writes a Krasl program, checks it and runs it.',
    argsSchema: {
      task: z.string().optional().describe('What the program should do.'),
      languages: z.string().optional().describe('Embedded languages to prefer, e.g. "py, r".'),
    },
  }, ({ task, languages }) => {
    const lines = [PRIMER, '---'];
    if (task) lines.push(`Write a Krasl program that does the following:\n\n${task}`);
    else lines.push('Use this primer to write Krasl code for the next request.');
    if (languages) lines.push(`Prefer embedding these languages where they fit: ${languages}.`);
    lines.push(config.allowRun
      ? 'Check the program with krasl_check, fix any diagnostics, then run it with krasl_run and report the output.'
      : 'Check the program with krasl_check and fix any diagnostics.');
    return { messages: [{ role: 'user', content: { type: 'text', text: lines.join('\n\n') } }] };
  });

  server.registerPrompt('fix_krasl', {
    title: 'Fix a Krasl program',
    description: 'Diagnose and fix a Krasl program given its source and (optionally) the error output.',
    argsSchema: {
      source: z.string().describe('The Krasl program.'),
      error: z.string().optional().describe('Error output or a description of the wrong behaviour.'),
    },
  }, ({ source, error }) => {
    const check = checkSource(source);
    const diag = check.ok ? 'krasl_check reports no syntax, compile or type errors.' : `krasl_check reports:\n${formatDiagnostics(check.diagnostics)}`;
    const text = [
      PRIMER, '---',
      'Fix this Krasl program. Explain the cause briefly, then give the corrected program in full.',
      '```krasl\n' + source + '\n```',
      error ? `Observed error / behaviour:\n${error}` : '',
      diag,
    ].filter(Boolean).join('\n\n');
    return { messages: [{ role: 'user', content: { type: 'text', text } }] };
  });

  return server;
}

/**
 * Create a server and serve it over stdio until stdin closes.
 * @param {KraslMcpOptions} [options]
 * @returns {Promise<McpServer>}
 */
export async function startStdioServer(options = {}) {
  const server = createServer(options);
  await server.connect(new StdioServerTransport());
  return server;
}
