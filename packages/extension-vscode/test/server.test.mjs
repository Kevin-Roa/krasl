// Smoke test: spawn the bundled language server (dist/server.js) over stdio and talk LSP to it.
// Run `npm run build` first (the `test` script does).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createMessageConnection, StreamMessageReader, StreamMessageWriter } from 'vscode-jsonrpc/node';

const here = path.dirname(fileURLToPath(import.meta.url));
const serverJs = path.resolve(here, '../dist/server.js');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'krasl-ls-'));

let proc, conn;
const diagnostics = new Map(); // uri -> latest diagnostics
const waiters = [];
const serverErrors = []; // window/logMessage errors (the server logs caught exceptions there)

function waitForDiagnostics(uri, timeout = 5000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no diagnostics for ${uri}`)), timeout);
    waiters.push({ uri, resolve: (d) => { clearTimeout(timer); resolve(d); } });
  });
}

let version = 0;
function open(name, text) {
  const file = path.join(tmp, name);
  fs.writeFileSync(file, text);
  const uri = pathToFileURL(file).toString();
  const wait = waitForDiagnostics(uri);
  conn.sendNotification('textDocument/didOpen', { textDocument: { uri, languageId: 'krasl', version: ++version, text } });
  return { uri, wait };
}

/** Position of the n-th occurrence of `needle` in `text` (+ `delta` characters). */
function pos(text, needle, delta = 0, nth = 0) {
  let at = -1;
  for (let k = 0; k <= nth; k++) at = text.indexOf(needle, at + 1);
  assert.ok(at >= 0, `${needle} not found`);
  const off = at + delta;
  const before = text.slice(0, off).split('\n');
  return { line: before.length - 1, character: before[before.length - 1].length };
}

before(async () => {
  assert.ok(fs.existsSync(serverJs), 'dist/server.js missing: run `npm run build` first');
  proc = spawn(process.execPath, [serverJs, '--stdio'], { stdio: ['pipe', 'pipe', 'inherit'] });
  conn = createMessageConnection(new StreamMessageReader(proc.stdout), new StreamMessageWriter(proc.stdin));
  conn.onNotification('textDocument/publishDiagnostics', (p) => {
    diagnostics.set(p.uri, p.diagnostics);
    for (let k = waiters.length - 1; k >= 0; k--) {
      if (waiters[k].uri === p.uri) { waiters[k].resolve(p.diagnostics); waiters.splice(k, 1); }
    }
  });
  conn.onRequest('workspace/configuration', () => [{}]);
  conn.onNotification('window/logMessage', (m) => { if (m.type === 1) serverErrors.push(m.message); });
  conn.listen();
  const init = await conn.sendRequest('initialize', { processId: process.pid, rootUri: pathToFileURL(tmp).toString(), capabilities: {} });
  assert.ok(init.capabilities.completionProvider, 'completion capability');
  assert.ok(init.capabilities.hoverProvider);
  assert.ok(init.capabilities.definitionProvider);
  assert.ok(init.capabilities.documentSymbolProvider);
  assert.ok(init.capabilities.signatureHelpProvider);
  conn.sendNotification('initialized', {});
});

after(async () => {
  try { await conn.sendRequest('shutdown'); conn.sendNotification('exit'); } catch { /* ignore */ }
  conn?.dispose();
  proc?.kill();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('diagnostics: a syntax error is reported at its position', async () => {
  const text = 'let ok = 1\nlet x = (1 + \nprint(x)\n';
  const { wait } = open('broken.krasl', text);
  const d = (await wait).filter((x) => x.severity === 1);
  assert.equal(d.length, 1, JSON.stringify(d));
  assert.equal(d[0].severity, 1);
  assert.equal(d[0].source, 'krasl');
  assert.match(d[0].message, /expected/);
  assert.ok(d[0].range.start.line >= 1, `error line ${d[0].range.start.line}`);
  console.log('    broken.krasl ->', d[0].range.start, d[0].message);
});

test('diagnostics: compile errors beyond parsing (let reassignment), and a clean file', async () => {
  const bad = open('reassign.krasl', 'let x = 1\nx = 2\n');
  const d = (await bad.wait).filter((x) => x.severity === 1);
  assert.equal(d.length, 1);
  assert.equal(d[0].range.start.line, 1);
  assert.match(d[0].message, /cannot reassign 'x'/);
  const good = open('good.krasl', 'fn add(a, b) => a + b\nprint(add(1, 2))\npy> import math\n');
  assert.deepEqual(await good.wait, []);
});

const MAIN = `use "./geometry" { area }
let total = 10
fn greet(name, greeting = "hi") {
  let message = "{greeting} {name}"
  print(mess)
}
class Counter {
  count = 0
  fn bump(by) { self.count += by }
}
greet("Ada", )
py {
  import math
  root = math.sqrt(total)
}
print(root, area(2))
`;

let main;
test('completion: locals, parameters, builtins and keywords', async () => {
  main = open('main.krasl', MAIN);
  await main.wait;
  const res = await conn.sendRequest('textDocument/completion', { textDocument: { uri: main.uri }, position: pos(MAIN, 'mess)', 4) });
  const items = Array.isArray(res) ? res : res.items;
  const labels = new Set(items.map((i) => i.label));
  for (const want of ['message', 'name', 'greeting', 'total', 'greet', 'Counter', 'print', 'len', 'sorted', 'let', 'match', 'py']) {
    assert.ok(labels.has(want), `completion should include ${want}`);
  }
  const msg = items.find((i) => i.label === 'message');
  assert.match(msg.detail, /let message/);
  console.log(`    ${items.length} items, e.g.`, ['message', 'print', 'greet'].map((l) => `${l}: ${items.find((i) => i.label === l)?.detail}`).join(' | '));
});

test('completion: self members, nothing in strings, Krasl names inside foreign code', async () => {
  const self = await conn.sendRequest('textDocument/completion', { textDocument: { uri: main.uri }, position: pos(MAIN, 'self.count', 5) });
  const labels = (Array.isArray(self) ? self : self.items).map((i) => i.label);
  assert.ok(labels.includes('count') && labels.includes('bump'), labels.join(','));
  const inStr = await conn.sendRequest('textDocument/completion', { textDocument: { uri: main.uri }, position: pos(MAIN, '"hi"', 2) });
  assert.equal((Array.isArray(inStr) ? inStr : inStr.items).length, 0);
  const inPy = await conn.sendRequest('textDocument/completion', { textDocument: { uri: main.uri }, position: pos(MAIN, 'sqrt(total)', 5) });
  const pyLabels = (Array.isArray(inPy) ? inPy : inPy.items).map((i) => i.label);
  assert.ok(pyLabels.includes('total'), 'Krasl variables are offered inside py blocks');
  assert.ok(!pyLabels.includes('let'), 'no Krasl keywords inside py blocks');
});

test('definition: local symbol, foreign name, and a name imported from another file', async () => {
  const def = await conn.sendRequest('textDocument/definition', { textDocument: { uri: main.uri }, position: pos(MAIN, 'sqrt(total)', 6) });
  assert.equal(def.uri, main.uri);
  assert.deepEqual(def.range.start, { line: 1, character: 4 });
  const root = await conn.sendRequest('textDocument/definition', { textDocument: { uri: main.uri }, position: pos(MAIN, 'root, area', 1) });
  assert.equal(root.range.start.line, 13, 'root is defined in the py block');

  fs.writeFileSync(path.join(tmp, 'geometry.krasl'), 'let unit = 1\nexport fn area(r) => 3.14 * r * r\n');
  const area = await conn.sendRequest('textDocument/definition', { textDocument: { uri: main.uri }, position: pos(MAIN, 'area(2)', 1) });
  assert.equal(area.uri, pathToFileURL(path.join(tmp, 'geometry.krasl')).toString());
  assert.deepEqual(area.range.start, { line: 1, character: 10 });
  const file = await conn.sendRequest('textDocument/definition', { textDocument: { uri: main.uri }, position: pos(MAIN, './geometry', 3) });
  assert.match(file.uri, /geometry\.krasl$/);
  console.log('    total ->', def.range.start, '| area ->', path.basename(fileURLToPath(area.uri)), area.range.start);
});

test('hover: builtin docs and user symbols', async () => {
  const h = await conn.sendRequest('textDocument/hover', { textDocument: { uri: main.uri }, position: pos(MAIN, 'print(mess', 2) });
  assert.match(h.contents.value, /print\(\.\.\.args/);
  const g = await conn.sendRequest('textDocument/hover', { textDocument: { uri: main.uri }, position: pos(MAIN, 'greet("Ada"', 1) });
  assert.match(g.contents.value, /fn greet\(name, greeting = "hi"\)/);
  assert.match(g.contents.value, /line 3/);
});

test('signature help for a user function', async () => {
  const s = await conn.sendRequest('textDocument/signatureHelp', { textDocument: { uri: main.uri }, position: pos(MAIN, '"Ada", ', 7) });
  assert.equal(s.signatures[0].label, 'greet(name, greeting = "hi") -> nil');
  assert.equal(s.activeParameter, 1);
  const b = await conn.sendRequest('textDocument/signatureHelp', { textDocument: { uri: main.uri }, position: pos(MAIN, 'print(root', 6) });
  assert.match(b.signatures[0].label, /^print\(/);
});

test('document symbols: outline with nesting', async () => {
  const syms = await conn.sendRequest('textDocument/documentSymbol', { textDocument: { uri: main.uri } });
  const names = syms.map((s) => s.name);
  for (const want of ['area', 'total', 'greet', 'Counter', 'math', 'root']) assert.ok(names.includes(want), `outline has ${want}: ${names}`);
  const counter = syms.find((s) => s.name === 'Counter');
  assert.deepEqual(counter.children.map((c) => c.name), ['count', 'bump']);
});

test('embedded document for request forwarding', async () => {
  const emb = await conn.sendRequest('krasl/embeddedDocument', { textDocument: { uri: main.uri }, position: pos(MAIN, 'sqrt(total)', 2) });
  assert.equal(emb.languageId, 'python');
  const lines = emb.content.split('\n');
  assert.equal(lines[emb.position.line].slice(0, emb.position.character), 'root = math.sq');
  assert.equal(lines[0], '', 'the empty rest of the `py {` line');
  assert.equal(lines[1], 'import math', 'blocks are dedented');
  assert.deepEqual(emb.lines[emb.position.line], [13, 2]);
  const none = await conn.sendRequest('krasl/embeddedDocument', { textDocument: { uri: main.uri }, position: pos(MAIN, 'let total') });
  assert.equal(none, null);

  // a function body is wrapped in a function declaring the Krasl parameters
  const src = 'fn mean(xs) py {\n  return sum(xs) / len(xs)\n}\nlet t = ts`[1, 2].map(x => x * 2)`\n';
  const { uri } = open('fnbody.krasl', src);
  const py = await conn.sendRequest('krasl/embeddedDocument', { textDocument: { uri }, position: pos(src, 'sum(xs)', 5) });
  assert.equal(py.content.split('\n').slice(0, 3).join('\n'), 'def mean(xs):\n    \n    return sum(xs) / len(xs)'.replace('\n    \n', '\n\n'));
  assert.equal(py.content.split('\n')[py.position.line].slice(0, py.position.character), '    return sum(x');
  const ts = await conn.sendRequest('krasl/embeddedDocument', { textDocument: { uri }, position: pos(src, '.map', 2) });
  assert.equal(ts.languageId, 'typescript');
  assert.equal(ts.content.split('\n')[ts.position.line].slice(0, ts.position.character), '[1, 2].m');
  assert.deepEqual(ts.lines[ts.position.line], [3, 11]);
});

test('robustness: half-typed and garbage input never kills the server', async () => {
  const junk = ['fn (', 'class {', '"""sql\n select {', 'py {', 'let [a, {b', 'match x { [', '}}}))]]', 'use py', '#[ unterminated', 'x => y => ', 'tsx`<div'];
  const { uri, wait } = open('junk.krasl', junk.join('\n'));
  await wait;
  for (let line = 0; line < junk.length; line++) {
    const position = { line, character: junk[line].length };
    await conn.sendRequest('textDocument/completion', { textDocument: { uri }, position });
    await conn.sendRequest('textDocument/hover', { textDocument: { uri }, position });
    await conn.sendRequest('textDocument/signatureHelp', { textDocument: { uri }, position });
    await conn.sendRequest('textDocument/definition', { textDocument: { uri }, position });
  }
  await conn.sendRequest('textDocument/documentSymbol', { textDocument: { uri } });
  // incremental edit
  conn.sendNotification('textDocument/didChange', {
    textDocument: { uri, version: ++version },
    contentChanges: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 4 } }, text: 'fn ok() => 1' }],
  });
  const res = await conn.sendRequest('textDocument/completion', { textDocument: { uri }, position: { line: 1, character: 0 } });
  assert.ok((Array.isArray(res) ? res : res.items).some((i) => i.label === 'ok'));
  assert.deepEqual(serverErrors, [], 'the server logged internal errors');
});
