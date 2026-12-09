// Compiler unit tests: parsing, foreign-code scanning and code generation.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { CompileOptions } from '../src/compiler/index.js';
import { compile, parse } from '../src/compiler/index.js';
import { freeIdentifiers, definedNames, findBlockEnd } from '../src/compiler/foreign.js';

const js = (src: string, opts: CompileOptions = {}) => compile(src, { file: 't.krasl', ...opts }).code;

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
  const line = ast.body[1];
  assert.ok(line.type === 'Let' && line.value?.type === 'ForeignExpr');
  assert.equal(ast.body[2].type, 'ForeignStmt');
  const inline = ast.body[3];
  assert.ok(inline.type === 'Let' && inline.value?.type === 'ForeignExpr');
  assert.equal(inline.value.mode, 'inline');
});

test('`if r {` uses r as a condition, not an R block', () => {
  const ast = parse('let r = true\nif r { print(1) }');
  assert.equal(ast.body[1].type, 'If');
  const condition = ast.body[1].test;
  assert.ok(condition.type === 'Ident');
  assert.equal(condition.name, 'r');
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
  catch (e) { assert.ok(e instanceof Error); assert.match(e.message, /t\.krasl:\d+:\d+/); assert.match(e.message, /\^/); }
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

// ---- language-tagged multiline strings ("""sql / '''css): tag is for highlighting only ----
// Evaluate the module body with a minimal runtime stub and return the value of `q`.
const evalQ = (src: string): unknown => {
  const body = js(src).replace(/^import .*$/m, '').replace(/import\.meta\.url/g, "''");
  return new Function('__k', `${body}\nreturn q;`)({ module: () => ({}), fmt: String, builtins: {} });
};

test('language-tagged """ strings drop the tag, dedent and interpolate', () => {
  const src = 'let id = 7\nlet q = """sql\n  SELECT *\n    FROM users WHERE id = {id}\n  """';
  assert.equal(evalQ(src), 'SELECT *\n  FROM users WHERE id = 7');
  // generated JS is identical to the untagged equivalent
  assert.equal(js(src), js(src.replace('"""sql', '"""')));
  // trailing spaces/tabs after the tag are allowed; \{ is still a literal brace
  assert.equal(evalQ('let q = """json  \t\n  \\{"a": 1}\n  """'), '{"a": 1}');
  assert.equal(evalQ('let q = """sql\n"""'), '');
});

test("language-tagged ''' strings are raw (no interpolation) and dedented", () => {
  assert.equal(evalQ("let q = '''css\n  .a { color: red; }\n    .b {}\n  '''"), '.a { color: red; }\n  .b {}');
  assert.equal(js("let q = '''css\n  x {y}\n'''"), js("let q = '''\n  x {y}\n'''"));
  // backslash escapes behave exactly as in plain ''' strings
  assert.equal(evalQ("let q = '''re\n  a\\tb\n  '''"), evalQ("let q = '''\n  a\\tb\n  '''"));
});

test('language tag is exposed on tokens / AST nodes', () => {
  const ast = parse('let a = """sql\n  x\n  """\nlet b = """c++\n  {1}\n  """\nlet c = """\n  x\n  """');
  const [a, b, c] = ast.body;
  assert.ok(a.type === 'Let' && a.value?.type === 'Str');
  assert.equal(a.value.lang, 'sql');
  assert.ok(b.type === 'Let' && b.value?.type === 'Template');
  assert.equal(b.value.lang, 'c++');
  assert.ok(c.type === 'Let' && c.value?.type === 'Str');
  assert.equal(c.value.lang, undefined);
});

test('language-tagged strings with CRLF line endings', () => {
  assert.equal(evalQ('let q = """sql\r\n  SELECT 1\r\n  FROM t\r\n  """\r\n'), 'SELECT 1\nFROM t');
});

test('strings that do not match the tag shape are unchanged', () => {
  assert.equal(evalQ('let q = """Hello world\n  x\n  """'), 'Hello world\n  x\n  ');
  assert.equal(evalQ('let q = """word"""'), 'word');
  assert.equal(evalQ('let q = """ sql\n  x"""'), ' sql\n  x');
  assert.equal(evalQ('let q = """1abc\n  x"""'), '1abc\n  x');
  assert.equal(evalQ('let q = """sql;\n  x"""'), 'sql;\n  x');
  assert.equal(evalQ("let q = '''a b'''"), 'a b');
  // single-quoted strings never take a tag
  assert.equal(evalQ('let q = "sql"'), 'sql');
});

test('optional chaining short-circuits the rest of the chain (calls, members, indexes)', () => {
  // JS chains natively where possible: no parentheses that would cut the chain
  assert.match(js('let h = nil\nh?.dispose()'), /^h\?\.dispose\(\);$/m);
  assert.match(js('let h = nil\nprint(h?.a.b.c())'), /h\?\.a\.b\.c\(\)/);
  assert.match(js('let h = nil\nprint(h?.m(1)?.(2).x)'), /h\?\.m\(1\)\?\.\(2\)\.x/);
  // Krasl indexing and keyword calls go through a nil guard; complex bases are evaluated once
  assert.match(js('let h = nil\nprint(h?.[0]())'), /\(h == null \? undefined : __k\.idx\(h, 0\)\(\)\)/);
  assert.match(js('let f = nil\nprint(f?.(k=1))'), /\(f == null \? undefined : __k\.call\(f, \[\], \{ k: 1 \}\)\)/);
  const c = js('let g = fn() => nil\nprint(g()?.[1].c)');
  assert.match(c, /let __oc1;/);
  assert.match(c, /\(\(__oc1 = g\(\)\) == null \? undefined : __k\.idx\(__oc1, 1\)\.c\)/);
});

test('optional chains evaluate to nil instead of throwing', async () => {
  const src = [
    'let h = nil',
    'let o = {a: {b: fn() => 5, xs: [fn(k=1) => k * 10]}, m: fn(x) => {v: x}}',
    'let n = [0]',
    'let g = fn() { n[0] += 1; return nil }',
    'export let out = [h?.dispose(), h?.a.b.c(), o?.a.b(), h?.[0](), o.a?.xs[0](), o.a?.xs[-1](k=4),',
    '  h?.x(1, k=2), o?.m(7).v, h?.m(7).v, o.m?.(3).v, o.zz?.(3).v, g()?.a.b(), g()?.[1].c, n[0]]',
  ].join('\n');
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const { pathToFileURL } = await import('node:url');
  const dir = mkdtempSync(join(tmpdir(), 'krasl-optchain-'));
  try {
    const file = join(dir, 'm.mjs');
    writeFileSync(file, compile(src, { file: join(dir, 'm.krasl'), runtimeUrl: new URL('../src/runtime/node.js', import.meta.url).href }).code);
    const { out } = await import(pathToFileURL(file).href);
    assert.deepEqual(out, [undefined, undefined, 5, undefined, 10, 40, undefined, 7, undefined, 3, undefined, undefined, undefined, 2]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('explicit call types and overloads erase while enums, namespaces, and decorators run', async () => {
  const source = [
    'var log: list[str] = []',
    'fn trace(tag: str) {',
    '  log.push("eval " + tag)',
    '  fn(original) { log.push("apply " + tag); original }',
    '}',
    '@trace("first")',
    '@trace("second")',
    'fn greet[T](x: T) -> T => x',
    'export enum Shade { Dark, Light = 4, Bright }',
    'export namespace Sample {',
    '  type Internal = int',
    '  export { Internal }',
    '  var n = 0',
    '  export { n as count }',
    '  export fn convert(v: str) -> int;',
    '  export fn convert(v: int) -> str;',
    '  export fn convert(v: any) -> any => v is str ? int(v) : str(v)',
    '  export fn bump() { n += 1 }',
    '}',
    '@trace("class")',
    'class Box[T] {',
    '  init(self.value: T) {}',
    '  @trace("method")',
    '  fn get_value() -> T => self.value',
    '}',
    'let box = new Box::[str](value=greet::[str]("ok"))',
    'let absent = nil',
    'let callbacks = [greet]',
    'Sample.bump()',
    'export let out = [box.get_value(), Sample.count, Sample.convert(5), Shade.Bright,',
    '  callbacks[0]("indexed"), absent::[str]?.(), [1, 2, 3][1::[1][0]], log]',
  ].join('\n');
  const runtimeUrl = new URL('../src/runtime/node.js', import.meta.url).href;
  const moduleUrl = new URL('./features.krasl', import.meta.url).href;
  const { code } = compile(source, { runtimeUrl, moduleUrl });
  assert.doesNotMatch(code, /::\[|Internal/);
  assert.equal((code.match(/function convert\(/g) ?? []).length, 1);
  const { out, Shade, Sample } = await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'));
  assert.deepEqual(out, ['ok', 1, '5', 5, 'indexed', undefined, [2, 3],
    ['eval first', 'eval second', 'apply second', 'apply first', 'eval class', 'eval method', 'apply method', 'apply class']]);
  assert.ok(Object.isFrozen(Shade));
  assert.ok(Object.isFrozen(Sample));
});

test('invalid enum, overload, and decorator declarations fail during parsing', () => {
  assert.throws(() => parse('enum State { Ready, Ready }'), /duplicate enum member/);
  assert.throws(() => parse('enum State { Ready = "ready", Waiting }'), /integer enum value/);
  assert.throws(() => parse('fn missing(x: int) -> int;\nlet x = 1'), /require a following implementation/);
  assert.throws(() => parse('@decorate\nlet x = 1'), /decorators apply to/);
});

test('foreign block line0 points at the first code line, not the opening brace', () => {
  const ast = parse('let a = 1\npy {\n  x = 1\n  y = 2\n}\n');
  const stmt = JSON.stringify(ast, (_key, v) => v);
  const m = /"type":"ForeignStmt"[^}]*?"line0":(\d+)|"line0":(\d+)[^}]*?"type":"ForeignStmt"/.exec(stmt);
  assert.ok(m, 'ForeignStmt with line0 found');
  assert.equal(Number(m[1] || m[2]), 3);
});

test('definedNames: a # inside a Python string is not a comment', () => {
  const code = 'ax.grid(color="#e5e5e5")\nlabel = "a # b"  # real comment\ny = 2';
  assert.deepEqual(definedNames('py', code), ['label', 'y']);
});

// ---------------------------------------------------------------- types (parsed, then erased)

test('type declarations, generics and assertions are erased from the output', () => {
  const c = js([
    'type ID = int | str',
    'export type Pair[A, B = A] = [A, B]',
    'interface Named { name: str, nick?: str }',
    'export interface Box[T] extends Named { value: T, get() -> T }',
    'fn first[T](xs: list[T]) -> T? => xs[0]',
    'class Stack[T] implements Named {',
    '  name: str = "s"',
    '  items: list[T] = []',
    '  fn push[U: T](x: U) -> nil { self.items.push(x) }',
    '}',
    'let n = first([1]) as int',
    'let m = n satisfies num',
    'let k = n!',
    'let sq = (x: int) -> int => x * x',
    'export { Named }',
  ].join('\n'));
  assert.doesNotMatch(c, /\bID\b|\bPair\b|interface|implements|satisfies|Named/);
  assert.match(c, /function first\(xs\)/);
  assert.match(c, /const Stack = __k\.klass\(class \{/);
  assert.match(c, /const n = \(first\(\[1\]\)\);/);
  assert.match(c, /const k = \(n\);/);
});

test('type-only imports are erased; a use of nothing but types disappears', () => {
  const c = js('use "./shapes" { type Point, area }\nuse "./more" { type A, type B }\nuse ts "./types.ts" { type T }\nprint(area)');
  assert.match(c, /import \{ area \} from "\.\/shapes\.krasl";/);
  assert.doesNotMatch(c, /Point|more|types\.ts/);
  // `type` is still an ordinary name everywhere else
  assert.match(js('let type = 1\nprint(type)'), /const type = 1;/);
  assert.match(js('use "./m" { type }\nprint(type)'), /import \{ type \} from/);
});

test('the type AST records annotations on declarations', () => {
  const ast = parse('fn f[T: num](x: T, ...ys: list[T]) -> {a: T, b?: str} => x\nclass C[T] extends Base[int] implements I {}');
  const fn = ast.body[0];
  assert.ok(fn.type === 'FnDecl' && fn.typeParams);
  assert.equal(fn.typeParams[0].name, 'T');
  const bound = fn.typeParams[0].constraint;
  assert.ok(bound?.type === 'TName');
  assert.equal(bound.name, 'num');
  assert.equal(fn.params[0].typeAnn?.type, 'TName');
  const rest = fn.params[1].typeAnn;
  assert.ok(rest?.type === 'TName' && rest.args?.[0].type === 'TName');
  assert.equal(rest.args[0].name, 'T');
  assert.ok(fn.ret?.type === 'TObject');
  assert.equal(fn.ret.text, '{a: T, b?: str}');
  const cls = ast.body[1];
  assert.ok(cls.type === 'Class' && cls.typeParams);
  assert.equal(cls.typeParams[0].name, 'T');
  assert.ok(cls.superClass?.type === 'Ident');
  assert.equal(cls.superClass.name, 'Base');
  assert.ok(cls.superTypeArgs?.[0].type === 'TName');
  assert.equal(cls.superTypeArgs[0].name, 'int');
  assert.ok(cls.implements?.[0].type === 'TName');
  assert.equal(cls.implements[0].name, 'I');
});

test('type syntax errors point at the type', () => {
  assert.throws(() => parse('let x: = 1'), /expected a type/);
  assert.throws(() => parse('type T = (int, str)'), /expected '->' after the parameters of a function type/);
  assert.throws(() => parse('interface I { a: int b: str }'), /expected ',' or a new line after a member/);
});

test('hexadecimal literals terminate at end of input', () => {
  assert.match(js('let byte = 0xff'), /const byte = 0xff;/);
  assert.match(js('let wide = 0xffn'), /const wide = 0xffn;/);
});

test('malformed Unicode escapes produce a syntax error', () => {
  assert.throws(() => js(String.raw`let x = "\u{bad"`), /invalid Unicode escape/);
  assert.throws(() => js(String.raw`let x = "\u{110000}"`), /invalid Unicode escape/);
});

test('reusing a parsed program keeps its type assertions in the AST', () => {
  const source = 'let x = 1 as int';
  const ast = parse(source);
  const value = ast.body[0];
  assert.ok(value.type === 'Let' && value.value?.type === 'As');
  const first = compile(source, { ast });
  assert.equal(value.value.type, 'As');
  assert.equal(compile(source, { ast }).code, first.code);
});
