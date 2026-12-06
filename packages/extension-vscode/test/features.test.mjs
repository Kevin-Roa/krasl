// Language-server features: references, rename, highlights, types, member completion, JS globals,
// inlay hints, semantic tokens, folding, selection ranges, unused/type diagnostics, code actions,
// formatting, links, code lens, call hierarchy, workspace symbols, `use` path completion.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startServer, pos, slice, applyEdits, items, repoRoot } from './harness.mjs';

let s;
const GEO = `# geometry helpers
export fn area(r) => 3.14 * r * r
export let unit = "cm"
`;
const APP = `use "./geo" { area }
use "./geo" as g
let total = area(2) + area(3)
let half = g.area(1)
var count = 0
count += 1
print(total, half, count)
`;
const INFER = `let person = {name: "Ada", age: 36, tags: ["math"]}
let xs = [1, 2, 3]
class Dog {
  init(self.name: str, self.age = 1) {}
  fn speak() => "{self.name} barks"
}
let rex = Dog("Rex")
let label = person.name.upper()
let doubled = xs.map(x => x * 2)
let words = "a b".split(" ")
let n = Math.floor(2.5)
let greeting = rex.speak()
console.log(label, doubled, words, n, greeting, person.age)
`;
let geo, app, inf;

before(async () => {
  s = await startServer();
  geo = s.open('geo.krasl', GEO);
  app = s.open('app.krasl', APP);
  inf = s.open('infer.krasl', INFER);
  await Promise.all([geo.wait, app.wait, inf.wait]);
});
after(async () => { assert.deepEqual(s.errors, [], 'server logged internal errors'); await s.stop(); });

const at = (doc, needle, delta = 0, nth = 0) => ({ textDocument: { uri: doc.uri }, position: pos(doc.text, needle, delta, nth) });

test('references: across files (named import, uses, alias.member)', async () => {
  const refs = await s.req('textDocument/references', { ...at(geo, 'area'), context: { includeDeclaration: true } });
  const where = refs.map((r) => `${path.basename(r.uri)}:${r.range.start.line}:${r.range.start.character}`).sort();
  assert.deepEqual(where, ['app.krasl:0:14', 'app.krasl:2:12', 'app.krasl:2:22', 'app.krasl:3:13', 'geo.krasl:1:10'].sort());
  // from a use site in the other file: same set
  const fromUse = await s.req('textDocument/references', { ...at(app, 'area(3)'), context: { includeDeclaration: true } });
  assert.equal(fromUse.length, 5);
  console.log('    area ->', where.join(', '));
});

test('document highlights distinguish reads and writes', async () => {
  const hl = await s.req('textDocument/documentHighlight', at(app, 'count = 0'));
  assert.equal(hl.length, 3);
  const kinds = hl.map((h) => `${h.range.start.line}:${h.kind}`).sort();
  assert.deepEqual(kinds, ['4:3', '5:3', '6:2']); // decl (write), `+=` (write), read
});

test('rename: cross-file, and refused for built-ins', async () => {
  const prep = await s.req('textDocument/prepareRename', at(app, 'area(2)'));
  assert.equal(prep.placeholder, 'area');
  const edit = await s.req('textDocument/rename', { ...at(app, 'area(2)'), newName: 'surface' });
  const files = Object.keys(edit.changes).map((u) => path.basename(u)).sort();
  assert.deepEqual(files, ['app.krasl', 'geo.krasl']);
  const newApp = applyEdits(APP, edit.changes[app.uri]);
  assert.match(newApp, /use "\.\/geo" \{ surface \}/);
  assert.match(newApp, /let total = surface\(2\) \+ surface\(3\)/);
  assert.match(newApp, /g\.surface\(1\)/);
  assert.match(applyEdits(GEO, edit.changes[geo.uri]), /export fn surface\(r\)/);
  await assert.rejects(s.req('textDocument/prepareRename', at(app, 'print')), /cannot be renamed|built-in/);
  await assert.rejects(s.req('textDocument/rename', { ...at(app, 'count = 0'), newName: 'let' }), /keyword/);
});

test('type inference in hovers', async () => {
  const hover = async (needle, nth = 0) => (await s.req('textDocument/hover', at(inf, needle, 0, nth))).contents.value;
  assert.match(await hover('person'), /let person: \{name: str, age: int, tags: list\[str\]\}/);
  assert.match(await hover('doubled'), /let doubled: list\[int\]/);
  assert.match(await hover('label'), /let label: str/);
  assert.match(await hover('words'), /let words: list\[str\]/);
  assert.match(await hover('rex'), /let rex: Dog/);
  assert.match((await s.req('textDocument/hover', at(inf, 'let n', 4))).contents.value, /let n: num/);
  assert.match(await hover('greeting'), /let greeting: str/);
  assert.match(await hover('speak'), /fn Dog\.speak\(\) -> str/);
  assert.match(await hover('x =>'), /\(parameter\) x: int/);
  // members and JS globals
  assert.match((await s.req('textDocument/hover', at(inf, 'upper'))).contents.value, /upper\(\) -> str/);
  assert.match((await s.req('textDocument/hover', at(inf, 'floor'))).contents.value, /floor\(x: number\): number[\s\S]*greatest integer/);
  assert.match((await s.req('textDocument/hover', at(inf, 'Math'))).contents.value, /Math: Math/);
  assert.match((await s.req('textDocument/hover', at(inf, 'console'))).contents.value, /browser global|JavaScript global/);
  // use statements describe what they import
  assert.match((await s.req('textDocument/hover', at(app, './geo'))).contents.value, /Krasl module `geo\.krasl`[\s\S]*Exports: `area`, `unit`/);
});

test('member completion on inferred dicts, class instances, strings, lists and JS globals', async () => {
  const labels = async (needle, delta) => items(await s.req('textDocument/completion', at(inf, needle, delta))).map((i) => i.label);
  const dict = await labels('person.name.upper', 7);
  assert.deepEqual(dict.sort(), ['age', 'name', 'tags']);
  const inst = await labels('rex.speak', 4);
  for (const m of ['name', 'age', 'speak']) assert.ok(inst.includes(m), `instance has ${m}: ${inst}`);
  const str = await labels('upper()', 0);
  for (const m of ['upper', 'startswith', 'lines', 'padStart', 'includes', 'length']) assert.ok(str.includes(m), `string member ${m}`);
  const list = await labels('map(x', 0);
  for (const m of ['map', 'filter', 'push', 'join', 'length']) assert.ok(list.includes(m), `list member ${m}`);
  const math = await labels('floor', 0);
  for (const m of ['floor', 'PI', 'max', 'random']) assert.ok(math.includes(m), `Math.${m}`);
  const con = await labels('log(', 0);
  assert.ok(con.includes('log') && con.includes('error'), 'console.log');
  // JS globals in plain completion
  const top = items(await s.req('textDocument/completion', { textDocument: { uri: inf.uri }, position: { line: 13, character: 0 } })).map((i) => i.label);
  for (const g of ['Math', 'JSON', 'console', 'fetch', 'setTimeout', 'Promise', 'Object', 'process', 'document']) assert.ok(top.includes(g), `JS global ${g}`);
});

test('signature help uses inferred callee types (JS globals, methods)', async () => {
  const doc = s.open('sig.krasl', 'let d = {f: 1}\nsetTimeout(fn() { }, )\nlet s = "x"\ns.padStart(4, )\n');
  await doc.wait;
  const a = await s.req('textDocument/signatureHelp', at(doc, '}, )', 3));
  assert.match(a.signatures[0].label, /^setTimeout\(handler: TimerHandler, timeout\?: number/);
  assert.equal(a.activeParameter, 1);
  const b = await s.req('textDocument/signatureHelp', at(doc, '4, )', 3));
  assert.match(b.signatures[0].label, /^padStart\(targetLength: number, padString\?: string\)/);
  assert.equal(b.activeParameter, 1);
});

test('inlay hints: inferred types and parameter names', async () => {
  const hints = await s.req('textDocument/inlayHint', { textDocument: { uri: inf.uri }, range: { start: { line: 0, character: 0 }, end: { line: 14, character: 0 } } });
  const shown = hints.map((h) => `${h.position.line}:${h.label}`);
  assert.ok(shown.includes('8:: list[int]'), shown.join(' | '));
  assert.ok(shown.includes('7:: str'));
  assert.ok(shown.includes('0:: {name: str, age: int, tags: list[str]}'));
  assert.ok(shown.includes('1:: list[int]'));
  assert.ok(shown.includes('6:name:'), 'parameter name for Dog("Rex")');
  assert.ok(shown.includes('10:x:') === false, 'Math.floor has one parameter: no hint');
  const appHints = await s.req('textDocument/inlayHint', { textDocument: { uri: app.uri }, range: { start: { line: 0, character: 0 }, end: { line: 7, character: 0 } } });
  assert.ok(appHints.some((h) => h.label === 'r:' && h.position.line === 2), 'area(2) -> r:');
});

test('semantic tokens: parameters, let (readonly) vs var, builtins, functions', async () => {
  const text = 'let a = 1\nvar b = a\nfn f(p) => p + b\nprint(f(a))\nuse py numpy as np\n';
  const doc = s.open('sem.krasl', text);
  await doc.wait;
  const legend = s.init.capabilities.semanticTokensProvider.legend;
  const { data } = await s.req('textDocument/semanticTokens/full', { textDocument: { uri: doc.uri } });
  const toks = [];
  let line = 0, ch = 0;
  for (let k = 0; k < data.length; k += 5) {
    line += data[k]; ch = data[k] === 0 ? ch + data[k + 1] : data[k + 1];
    const name = text.split('\n')[line].slice(ch, ch + data[k + 2]);
    const mods = legend.tokenModifiers.filter((_, i) => data[k + 4] & (1 << i));
    toks.push(`${name}:${legend.tokenTypes[data[k + 3]]}${mods.length ? '.' + mods.join('.') : ''}`);
  }
  for (const want of ['a:variable.declaration.readonly', 'b:variable.declaration', 'a:variable.readonly', 'f:function.declaration', 'p:parameter.declaration', 'p:parameter', 'print:function.defaultLibrary', 'np:namespace.declaration.readonly']) {
    assert.ok(toks.includes(want), `${want} in ${toks.join(' ')}`);
  }
});

test('folding and selection ranges', async () => {
  const text = 'use "./geo" { area }\nuse "./geo" as g\n#[ a\n block comment ]#\nfn f(x) {\n  let s = """\n    multi\n    """\n  py {\n    y = 1\n  }\n  s\n}\n';
  const doc = s.open('fold.krasl', text);
  await doc.wait;
  const folds = await s.req('textDocument/foldingRange', { textDocument: { uri: doc.uri } });
  const f = folds.map((r) => `${r.startLine}-${r.endLine}${r.kind ? ':' + r.kind : ''}`).sort();
  for (const want of ['0-1:imports', '2-3:comment', '4-11', '5-6', '8-9']) assert.ok(f.includes(want), `${want} in ${f.join(' ')}`);
  const [sel] = await s.req('textDocument/selectionRange', { textDocument: { uri: doc.uri }, positions: [pos(text, 'multi', 2)] });
  const chain = [];
  for (let r = sel; r; r = r.parent) chain.push(slice(text, r.range));
  assert.equal(chain[0], 'multi');
  assert.ok(chain.some((c) => c.startsWith('"""')), 'string');
  assert.ok(chain.some((c) => c.startsWith('{\n  let s')), 'block');
  assert.equal(chain[chain.length - 1], text);
});

test('unused declarations are hints with the unnecessary tag', async () => {
  const doc = s.open('unused.krasl', 'use py os\nlet unused = 1\nlet used = 2\nfn helper() => used\nprint(used)\nlet [a, b] = [1, 2]\nprint(b)\n');
  const d = (await doc.wait).filter((x) => x.code === 'unused');
  assert.deepEqual(d.map((x) => slice(doc.text, x.range)).sort(), ['helper', 'os', 'unused']);
  assert.ok(d.every((x) => x.severity === 4 && x.tags?.includes(1)));
});

test('type checks (basic): non-callable, argument count, unknown members', async () => {
  const text = 'let n = 5\nn()\nfn two(a, b) => a + b\ntwo(1, 2, 3)\nlet cfg = {host: "x"}\nprint(cfg.port, cfg.host)\nclass P {\n  init(self.x) {}\n  fn get() => self.y\n}\nlet p = P(1)\nprint(p.z, p.x, cfg?.nope, two(1, 2))\n';
  const doc = s.open('types.krasl', text);
  const w = (await doc.wait).filter((x) => x.severity === 2);
  const got = w.map((x) => `${x.code}:${slice(text, x.range)}`).sort();
  assert.deepEqual(got, ['arg-count:3', 'not-callable:n', 'unknown-member:port', 'unknown-member:y', 'unknown-member:z'].sort(), JSON.stringify(w.map((x) => x.message)));
  console.log('    ' + w.map((x) => x.message).join(' | '));
});

test('type checks report nothing on the repository programs (basic mode, no errors or warnings)', async () => {
  const files = [];
  const walk = (d) => {
    if (!fs.existsSync(d)) return;
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (['node_modules', 'dist', '.git'].includes(e.name)) continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p); else if (e.name.endsWith('.krasl')) files.push(p);
    }
  };
  for (const d of ['examples', 'apps/docs/src', 'packages/krasl/test']) walk(path.join(repoRoot, d));
  assert.ok(files.length >= 20, `found ${files.length} files`);
  const problems = [];
  for (const f of files) {
    const text = fs.readFileSync(f, 'utf8');
    const doc = s.open(path.basename(f), text, `untitled:${path.relative(repoRoot, f).replace(/\\/g, '/')}`);
    for (const d of await doc.wait) if (d.severity <= 2) problems.push(`${path.relative(repoRoot, f)}:${d.range.start.line + 1}: ${d.message}`);
  }
  assert.deepEqual(problems, []);
  console.log(`    ${files.length} files, 0 errors, 0 warnings`);
});

test('code actions: let -> var, remove unused import, add missing import, string interpolation', async () => {
  const reassign = s.open('fix1.krasl', 'let x = 1\nx = 2\nprint(x)\n');
  const d1 = (await reassign.wait).find((d) => /cannot reassign/.test(d.message));
  const a1 = await s.req('textDocument/codeAction', { textDocument: { uri: reassign.uri }, range: d1.range, context: { diagnostics: [d1] } });
  const fix = a1.find((a) => /var x/.test(a.title));
  assert.ok(fix, 'let->var: ' + JSON.stringify(a1.map((a) => a.title)));
  assert.equal(applyEdits(reassign.text, fix.edit.changes[reassign.uri]), 'var x = 1\nx = 2\nprint(x)\n');

  const unusedImp = s.open('fix2.krasl', 'use "./geo" { area, unit }\nprint(area(1))\n');
  const d2 = (await unusedImp.wait).find((d) => d.code === 'unused');
  const a2 = await s.req('textDocument/codeAction', { textDocument: { uri: unusedImp.uri }, range: d2.range, context: { diagnostics: [d2] } });
  const rm = a2.find((a) => /Remove unused import 'unit'/.test(a.title));
  assert.ok(rm, 'remove import: ' + JSON.stringify(a2.map((a) => a.title)));
  assert.equal(applyEdits(unusedImp.text, rm.edit.changes[unusedImp.uri]), 'use "./geo" { area }\nprint(area(1))\n');

  const missing = s.open('fix3.krasl', '# uses area\nprint(area(2))\n');
  await missing.wait;
  const a3 = await s.req('textDocument/codeAction', { textDocument: { uri: missing.uri }, range: { start: pos(missing.text, 'area('), end: pos(missing.text, 'area(') }, context: { diagnostics: [] } });
  const imp = a3.find((a) => /Add import/.test(a.title));
  assert.ok(imp, a3.map((a) => a.title).join(', '));
  assert.equal(applyEdits(missing.text, imp.edit.changes[missing.uri]), '# uses area\nuse "./geo" { area }\nprint(area(2))\n');

  const concat = s.open('fix4.krasl', 'let name = "Ada"\nlet msg = "hi " + name + "!"\nprint(msg)\n');
  await concat.wait;
  const a4 = await s.req('textDocument/codeAction', { textDocument: { uri: concat.uri }, range: { start: pos(concat.text, '+'), end: pos(concat.text, '+') }, context: { diagnostics: [] } });
  const conv = a4.find((a) => /interpolation/.test(a.title));
  assert.ok(conv, 'interpolation: ' + JSON.stringify(a4.map((a) => a.title)));
  assert.equal(applyEdits(concat.text, conv.edit.changes[concat.uri]), 'let name = "Ada"\nlet msg = "hi {name}!"\nprint(msg)\n');
});

test('formatting: indentation from nesting, strings and foreign code untouched, idempotent', async () => {
  const text = 'fn f(x) {\nlet y = [\n1,\n    2]\n    if y {   \n  print("""\n      keep   \n   """)\n}\n   py {\n        z = 1\n   }\n}\nlet total = 1 +\n2\n';
  const doc = s.open('fmt.krasl', text);
  await doc.wait;
  const edits = await s.req('textDocument/formatting', { textDocument: { uri: doc.uri }, options: { tabSize: 2, insertSpaces: true } });
  const out = applyEdits(text, edits);
  assert.equal(out, 'fn f(x) {\n  let y = [\n    1,\n    2]\n  if y {\n    print("""\n      keep   \n   """)\n  }\n  py {\n        z = 1\n   }\n}\nlet total = 1 +\n  2\n');
  conn2: {
    const again = s.open('fmt2.krasl', out);
    await again.wait;
    const second = await s.req('textDocument/formatting', { textDocument: { uri: again.uri }, options: { tabSize: 2, insertSpaces: true } });
    assert.deepEqual(second, []);
  }
});

test('formatting preserves the contents and delimiters of language plugin embeds', async () => {
  const text = "fn f() {\nlet doc = md'''\n    indented code block  \n\n# Heading\n  '''\nreturn doc\n}\n";
  const doc = s.open('fmt-embed.krasl', text);
  await doc.wait;
  const edits = await s.req('textDocument/formatting', { textDocument: { uri: doc.uri }, options: { tabSize: 2, insertSpaces: true } });
  const out = applyEdits(text, edits);
  assert.equal(out, text.replace('let doc', '  let doc').replace('return doc', '  return doc'));
});

test('document links, code lens, call hierarchy, workspace symbols', async () => {
  const links = await s.req('textDocument/documentLink', { textDocument: { uri: app.uri } });
  assert.equal(links.length, 2);
  assert.equal(slice(APP, links[0].range), './geo');
  assert.match(links[0].target, /geo\.krasl$/);
  const lens = await s.req('textDocument/codeLens', { textDocument: { uri: app.uri } });
  assert.equal(lens[0].command.command, 'krasl.runFile');

  const callers = s.open('calls.krasl', 'fn inner(x) => x * 2\nfn outer(y) {\n  inner(y) + inner(1)\n}\nprint(outer(3))\n');
  await callers.wait;
  const [item] = await s.req('textDocument/prepareCallHierarchy', at(callers, 'inner'));
  const incoming = await s.req('callHierarchy/incomingCalls', { item });
  assert.deepEqual(incoming.map((c) => `${c.from.name}:${c.fromRanges.length}`), ['outer:2']);
  const [outerItem] = await s.req('textDocument/prepareCallHierarchy', at(callers, 'outer'));
  const outgoing = await s.req('callHierarchy/outgoingCalls', { item: outerItem });
  assert.deepEqual(outgoing.map((c) => c.to.name), ['inner']);

  const syms = await s.req('workspace/symbol', { query: 'are' });
  assert.ok(syms.some((x) => x.name === 'area' && /geo\.krasl$/.test(x.location.uri)));
});

test('completion of `use` paths and npm packages, file info for the status bar', async () => {
  const text = 'use "./\nuse js "\n';
  const doc = s.open('paths.krasl', text);
  await doc.wait;
  const local = items(await s.req('textDocument/completion', at(doc, './', 2))).map((i) => i.label);
  assert.ok(local.includes('geo') && local.includes('app'), local.join(','));
  const npm = items(await s.req('textDocument/completion', at(doc, 'js "', 4))).map((i) => i.label);
  assert.ok(npm.includes('node:fs'));
  const info = await s.req('krasl/fileInfo', { textDocument: { uri: inf.uri } });
  assert.deepEqual(info.languages, []);
  const info2 = await s.req('krasl/fileInfo', { textDocument: { uri: app.uri } });
  assert.ok(info2.workspaceFiles >= 2);
});

// ---------------------------------------------------------------- the type system

const TYPED = `type Point = {x: num, y: num}
interface Named {
  name: str
  nick?: str
}
fn first[T](xs: list[T]) -> T? => xs[0]
fn label(v: int | str | nil) -> str {
  if v == nil { return "none" }
  if v is str { return v.upper() }
  "n{v}"
}
let p: Point = {x: 1, y: "2"}
let who: Named = {name: "Ada"}
let n = 5 as str
print(p, who, n, first([1]), label(1))
`;

test('type errors are error diagnostics with TypeScript-style messages', async () => {
  const doc = s.open('typed.krasl', TYPED);
  const errs = (await doc.wait).filter((d) => d.severity === 1);
  const got = errs.map((d) => `${d.code}:${slice(TYPED, d.range)}`);
  assert.deepEqual(got, ['type-mismatch:{x: 1, y: "2"}', 'bad-cast:5 as str'], JSON.stringify(errs.map((d) => d.message)));
  assert.match(errs[0].message, /types of property 'y' are incompatible: 'str' is not assignable to 'num'/);
});

test('hover: type aliases, interfaces, type parameters and narrowed types', async () => {
  const doc = s.open('typed2.krasl', TYPED);
  await doc.wait;
  const hover = async (needle, delta = 0, nth = 0) => (await s.req('textDocument/hover', at(doc, needle, delta, nth))).contents.value;
  assert.match(await hover('Point = '), /type Point = \{x: num, y: num\}/);
  assert.match(await hover('Named = '), /interface Named \{\n {2}name: str\n {2}nick\?: str\n\}/);
  assert.match(await hover('T]) -> T?'), /\(type parameter\) T/);
  assert.match(await hover('first[T]'), /fn first\[T\]\(xs: list\[T\]\) -> T\?/);
  // `v` is `str` inside `if v is str`, and `int` after both checks
  assert.match(await hover('v.upper', 0), /\(parameter\) v: str/);
  assert.match(await hover('n{v}', 3), /\(parameter\) v: int/);
  assert.match(await hover('let p', 4), /let p: Point/);
});

test('completion in type positions offers types, not values', async () => {
  const text = 'type Point = {x: num}\ninterface Named { name: str }\nlet value = 1\nlet q: \nfn f(a: ) -> \n';
  const doc = s.open('typecomp.krasl', text);
  await doc.wait;
  for (const [needle, delta] of [['let q: ', 7], ['(a: ', 4], ['-> ', 3]]) {
    const labels = items(await s.req('textDocument/completion', at(doc, needle, delta))).map((i) => i.label);
    for (const t of ['Point', 'Named', 'int', 'str', 'list', 'Partial', 'HTMLElement']) assert.ok(labels.includes(t), `${needle}: ${t} offered`);
    for (const v of ['value', 'print', 'let']) assert.ok(!labels.includes(v), `${needle}: ${v} not offered`);
  }
});

test('definition, references and rename work on names in types', async () => {
  const doc = s.open('typenav.krasl', TYPED);
  await doc.wait;
  const def = await s.req('textDocument/definition', at(doc, 'Named = ', 0));
  const loc = Array.isArray(def) ? def[0] : def;
  assert.equal(loc.range.start.line, 1, 'Named is declared on line 2');
  const refs = await s.req('textDocument/references', { ...at(doc, 'Point = '), context: { includeDeclaration: true } });
  assert.equal(refs.length, 2);
  const edit = await s.req('textDocument/rename', { ...at(doc, 'Point = '), newName: 'Vec' });
  const out = applyEdits(TYPED, edit.changes[doc.uri]);
  assert.match(out, /^type Vec = \{x: num, y: num\}/);
  assert.match(out, /let p: Vec = /);
  // a type parameter renames within its declaration only
  const tp = await s.req('textDocument/rename', { ...at(doc, 'first[T]', 6), newName: 'E' });
  assert.match(applyEdits(TYPED, tp.changes[doc.uri]), /fn first\[E\]\(xs: list\[E\]\) -> E\? => xs\[0\]/);
});

test('semantic tokens classify type aliases, interfaces, type parameters and builtin types', async () => {
  const doc = s.open('typetok.krasl', TYPED);
  await doc.wait;
  const legend = s.init.capabilities.semanticTokensProvider.legend.tokenTypes;
  const { data } = await s.req('textDocument/semanticTokens/full', { textDocument: { uri: doc.uri } });
  const lines = TYPED.split('\n');
  const toks = [];
  let line = 0, ch = 0;
  for (let k = 0; k < data.length; k += 5) {
    line += data[k];
    ch = data[k] === 0 ? ch + data[k + 1] : data[k + 1];
    toks.push(`${lines[line].slice(ch, ch + data[k + 2])}:${legend[data[k + 3]]}`);
  }
  for (const t of ['Point:type', 'Named:interface', 'T:typeParameter', 'num:type', 'str:type']) assert.ok(toks.includes(t), `${t} in ${toks.join(' ')}`);
});

test('a type imported without `type` is an error with a quick fix', async () => {
  s.write('shapes.krasl', 'export type Point = {x: num, y: num}\nexport fn origin() -> Point => {x: 0, y: 0}\n');
  const text = 'use "./shapes" { Point, origin }\nlet p: Point = origin()\nprint(p)\n';
  const doc = s.open('useshapes.krasl', text);
  const d = (await doc.wait).find((x) => x.code === 'type-import');
  assert.ok(d, 'type-import diagnostic');
  assert.equal(slice(text, d.range), 'Point');
  const actions = await s.req('textDocument/codeAction', { textDocument: { uri: doc.uri }, range: d.range, context: { diagnostics: [d] } });
  const fix = actions.find((x) => /with 'type'/.test(x.title));
  assert.ok(fix, 'quick fix offered');
  assert.equal(applyEdits(text, fix.edit.changes[doc.uri]).split('\n')[0], 'use "./shapes" { type Point, origin }');
});
