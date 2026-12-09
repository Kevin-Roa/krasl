// Minimal LSP client for the tests: spawns dist/server.js over stdio.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createMessageConnection, StreamMessageReader, StreamMessageWriter } from 'vscode-jsonrpc/node';

const here = path.dirname(fileURLToPath(import.meta.url));
export const serverJs = path.resolve(here, '../dist/server.js');
export const repoRoot = path.resolve(here, '../../..');

/**
 * Shut the server down the LSP way and wait for the process to exit. The `exit` notification is
 * awaited and pipe errors are swallowed: once the server exits, a late write to its stdin fails
 * with EPIPE (or ERR_STREAM_DESTROYED), which would otherwise surface as an unhandled rejection.
 */
export async function stopServer(conn, proc) {
  proc.stdin.on('error', () => {});
  conn.onError(() => {});
  const exited = proc.exitCode !== null ? Promise.resolve() : new Promise((r) => proc.once('exit', r));
  try {
    await conn.sendRequest('shutdown');
    await conn.sendNotification('exit');
  } catch { /* the server may already be gone */ }
  await Promise.race([exited, new Promise((r) => setTimeout(r, 5000))]);
  conn.dispose();
  proc.kill();
}

export async function startServer({ settings = {} } = {}) {
  assert.ok(fs.existsSync(serverJs), 'dist/server.js missing: run `npm run build` first');
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'krasl-ls-')));
  const proc = spawn(process.execPath, [serverJs, '--stdio'], { stdio: ['pipe', 'pipe', 'inherit'] });
  const conn = createMessageConnection(new StreamMessageReader(proc.stdout), new StreamMessageWriter(proc.stdin));
  const waiters = [];
  const latest = new Map();
  const errors = [];
  conn.onNotification('textDocument/publishDiagnostics', (p) => {
    latest.set(p.uri, p.diagnostics);
    for (let k = waiters.length - 1; k >= 0; k--) if (waiters[k].uri === p.uri) { waiters[k].resolve(p.diagnostics); waiters.splice(k, 1); }
  });
  conn.onRequest('workspace/configuration', () => [settings]);
  conn.onNotification('window/logMessage', (m) => { if (m.type === 1) errors.push(m.message); });
  conn.listen();
  const init = await conn.sendRequest('initialize', {
    processId: process.pid, rootUri: pathToFileURL(tmp).toString(), workspaceFolders: [{ uri: pathToFileURL(tmp).toString(), name: 'tmp' }],
    capabilities: { workspace: { configuration: true } }, initializationOptions: settings,
  });
  conn.sendNotification('initialized', {});
  let version = 0;
  const api = {
    conn, tmp, init, errors, latest,
    uri: (name) => pathToFileURL(path.join(tmp, name)).toString(),
    /** write a file into the workspace (without opening it) */
    write(name, text) { const f = path.join(tmp, name); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); return pathToFileURL(f).toString(); },
    /** open a document; resolves with its first diagnostics */
    open(name, text, uri, diagnosticTimeout = 8_000) {
      uri ??= api.write(name, text);
      const wait = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`no diagnostics for ${name}`)), diagnosticTimeout);
        waiters.push({ uri, resolve: (d) => { clearTimeout(timer); resolve(d); } });
      });
      conn.sendNotification('textDocument/didOpen', { textDocument: { uri, languageId: 'krasl', version: ++version, text } });
      return { uri, text, wait };
    },
    req: (method, params) => conn.sendRequest(method, params),
    async stop() {
      await stopServer(conn, proc);
      fs.rmSync(tmp, { recursive: true, force: true });
    },
  };
  return api;
}

/** Position of the n-th occurrence of `needle` in `text` (+ `delta` characters). */
export function pos(text, needle, delta = 0, nth = 0) {
  let at = -1;
  for (let k = 0; k <= nth; k++) at = text.indexOf(needle, at + 1);
  assert.ok(at >= 0, `${needle} not found`);
  const before = text.slice(0, at + delta).split('\n');
  return { line: before.length - 1, character: before[before.length - 1].length };
}

/** Text covered by an LSP range. */
export function slice(text, range) {
  const lines = text.split('\n');
  const off = (p) => lines.slice(0, p.line).reduce((n, l) => n + l.length + 1, 0) + p.character;
  return text.slice(off(range.start), off(range.end));
}

/** Apply LSP text edits to a text. */
export function applyEdits(text, edits) {
  const lines = text.split('\n');
  const off = (p) => lines.slice(0, p.line).reduce((n, l) => n + l.length + 1, 0) + p.character;
  const sorted = [...edits].sort((x, y) => off(y.range.start) - off(x.range.start));
  let out = text;
  for (const e of sorted) out = out.slice(0, off(e.range.start)) + e.newText + out.slice(off(e.range.end));
  return out;
}

export function items(res) { return Array.isArray(res) ? res : res?.items ?? []; }
