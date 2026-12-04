// Compiler unit tests: parsing, foreign-code scanning and code generation.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compile, parse } from '../src/compiler/index.js';
import { freeIdentifiers, definedNames, findBlockEnd } from '../src/compiler/foreign.js';

const js = (src, opts = {}) => compile(src, { file: 't.krasl', ...opts }).code;

test('let/var compile to const/let', () => {
  const c = js('let a = 1\nvar b = 2\nb += a');
  assert.match(c, /const a = 1;/);
  assert.match(c, /let b = 2;/);
});

test('immutable reassignment is a compile error', () => {
  assert.throws(() => js('let a = 1\na = 2'), /cannot reassign 'a'/);
});

test('undeclared assignment is a compile error', () => {
  assert.throws(() => js('zz = 2'), /undeclared variable 'zz'/);
});

test('foreign line, block and inline forms are recognized', () => {
  const ast = parse('py> print(1)\nlet x = r> mean(c(1,2))\nlua { local y = 1 }\nlet z = py`1 + 1`');
  assert.equal(ast.body[0].type, 'ForeignStmt');
  assert.equal(ast.body[1].value.type, 'ForeignExpr');
  assert.equal(ast.body[2].type, 'ForeignStmt');
  assert.equal(ast.body[3].value.mode, 'inline');
});

test('`if r {` uses r as a condition, not an R block', () => {
  const ast = parse('let r = true\nif r { print(1) }');
  assert.equal(ast.body[1].type, 'If');
  assert.equal(ast.body[1].test.name, 'r');
});

test('python block end ignores braces in strings and dicts', () => {
  const src = 'x = {"a": "}"}\ny = f"{x["a"]}"\n}';
  assert.equal(findBlockEnd('py', src, 0), src.length - 1);
});

test('lua block end ignores long strings and comments', () => {
  const src = 's = [[ } ]] -- }\n--[[ } ]]\nt = {1}\n}';
  assert.equal(findBlockEnd('lua', src, 0), src.length - 1);
});

test('free identifiers skip attributes, keywords and kwargs', () => {
  const ids = freeIdentifiers('py', 'np.mean(xs, axis=k) if flag else None');
  assert.deepEqual([...ids].sort(), ['flag', 'k', 'np', 'xs']);
});

test('defined names per language', () => {
  assert.deepEqual(definedNames('py', 'import numpy as np\ndef f(x):\n    y = 1\na, b = 1, 2\nfor i in range(3): pass'), ['np', 'f', 'a', 'b', 'i']);
  assert.deepEqual(definedNames('r', 'm <- 1\nf <- function(x) { y <- 2 }\nk = 3'), ['m', 'f', 'k']);
  assert.deepEqual(definedNames('lua', 'local a = 1\nfunction g() local z = 1 end\nb = 2'), ['a', 'g', 'b']);
  assert.deepEqual(definedNames('js', 'const a = 1, b = 2\nfunction f() { let q }\nclass C {}'), ['a', 'b', 'f', 'C']);
});

test('only outputs used later are transferred back', () => {
  const c = js('py {\n  tmp = 1\n  keep = 2\n}\nprint(keep)');
  assert.match(c, /"o":\["keep"\]/);
});

test('numeric for over a range compiles to a plain loop', () => {
  assert.match(js('for i in 0..10 { print(i) }'), /for \(let i = 0; i < 10; i\+\+\)/);
});

test('string interpolation with format spec', () => {
  assert.match(js('let x = 1\nprint("v={x:.2f}")'), /__k\.fmtSpec\(x, "\.2f"\)/);
});

test('syntax errors carry file/line/col and a code frame', () => {
  try { js('let x = (1 +\nprint(x'); assert.fail('should throw'); }
  catch (e) { assert.match(e.message, /t\.krasl:\d+:\d+/); assert.match(e.message, /\^/); }
});

test('source maps are produced', () => {
  const r = compile('let a = 1\nprint(a)', { file: 'm.krasl' });
  assert.equal(r.map.version, 3);
  assert.ok(r.map.mappings.length > 0);
});

test('jsx blocks compile to createElement and import the jsx runtime', () => {
  const c = js("fn Hi(p) {\n  let n = 2\n  jsx { <p className=\"x\">it's {n}</p> }\n}");
  assert.match(c, /import \* as __jsx from "react"/);
  assert.match(c, /return \(__jsx\.createElement\('p'/);
  assert.match(js('let e = tsx`<b>{1 as number}</b>`', { jsxImportSource: 'preact' }), /from "preact"/);
});

test('Python format-spec mini-language', async () => {
  const { fmtSpec } = await import('../src/runtime/core.js');
  assert.equal(fmtSpec(1234567.891, ',.2f'), '1,234,567.89');
  assert.equal(fmtSpec(-7, '+05'), '-0007');
  assert.equal(fmtSpec('hi', '*^6'), '**hi**');
  assert.equal(fmtSpec(255, '#x'), '0xff');
});

test('module bindings may shadow builtins', () => {
  assert.match(js('let d = {a: 1}\nlet values = values(d)'), /const values = __k\.builtins\.values\(d\)/);
});

test('functions with R bodies are awaited in browser builds', () => {
  const c = js('fn m(xs) r { mean(xs) }\nfn g(x) { m(x) }\nprint(g([1]))', { asyncLangs: ['r'] });
  assert.match(c, /async function g/);
  assert.match(c, /\(await m\(x\)\)/);
  assert.match(c, /return \(await __m\.x\(0, \[xs\]\)\)\.r/);
});
