// TextMate grammar tests. Uses shiki's copy of vscode-textmate + the Oniguruma WASM engine
// (the same regex engine VS Code uses), plus shiki's bundled grammars for embedded languages.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHighlighter } from 'shiki';

const here = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(here, '..');
const repoRoot = path.resolve(pkgRoot, '../..');
const grammar = JSON.parse(fs.readFileSync(path.join(pkgRoot, 'syntaxes/krasl.tmLanguage.json'), 'utf8'));

const EMBEDDED = ['python', 'javascript', 'typescript', 'jsx', 'tsx', 'r', 'lua', 'sql', 'html', 'css', 'scss',
  'json', 'jsonc', 'yaml', 'toml', 'xml', 'markdown', 'graphql', 'shellscript', 'powershell', 'regexp', 'docker',
  'ini', 'c', 'cpp', 'rust', 'go', 'java', 'csharp'];

const hl = await createHighlighter({
  themes: ['dark-plus'],
  langs: [...EMBEDDED, { ...grammar, name: 'krasl', embeddedLangs: EMBEDDED }],
});

// Scope and end-state assertions need complete tokens. A busy CI worker can
// hit Shiki's per-line deadline in only one of its two tokenization passes.
const tokenizeOptions = { lang: 'krasl', theme: 'dark-plus', tokenizeTimeLimit: 0 };

/** Tokenize and return [{text, scopes}] for every token. */
function tokens(code) {
  const out = [];
  for (const line of hl.codeToTokensBase(code, { ...tokenizeOptions, includeExplanation: 'scopeName' })) {
    for (const t of line) for (const e of t.explanation) out.push({ text: e.content, scopes: e.scopes.map((s) => s.scopeName) });
  }
  return out;
}
/** Scopes of the first token whose text is exactly `text` (after the `after`-th occurrence). */
function scopesOf(code, text, nth = 0) {
  const all = tokens(code);
  const hits = all.filter((t) => t.text === text);
  assert.ok(hits[nth], `token ${JSON.stringify(text)} #${nth} not found in ${JSON.stringify(code)}\n` +
    all.map((t) => `${JSON.stringify(t.text)}  ${t.scopes.join(' ')}`).join('\n'));
  return hits[nth].scopes.join(' ');
}
const has = (code, text, scope, nth = 0) => assert.match(scopesOf(code, text, nth), new RegExp(scope.replace(/\./g, '\\.')), `${JSON.stringify(text)} in ${JSON.stringify(code)} should have ${scope}`);
const lacks = (code, text, scope, nth = 0) => assert.doesNotMatch(scopesOf(code, text, nth), new RegExp(scope.replace(/\./g, '\\.')), `${JSON.stringify(text)} in ${JSON.stringify(code)} should not have ${scope}`);

test('interpolation in double-quoted strings is Krasl code', () => {
  const c = 'let s = "hi {user.name} n={len(xs) + 1}"';
  has(c, '{', 'punctuation.definition.template-expression.begin.krasl');
  has(c, '}', 'punctuation.definition.template-expression.end.krasl');
  has(c, 'user', 'meta.embedded.line.krasl');
  has(c, 'len', 'support.function.builtin.krasl');
  has(c, '1', 'constant.numeric.krasl');
  has(c, '+', 'keyword.operator.krasl');
  has(c, 'hi ', 'string.quoted.double.krasl');
  lacks(c, 'hi ', 'meta.interpolation');
});

test('nested strings and braces inside interpolation', () => {
  const c = 'print("a {d["k"]} b {"x {y} z"} c { {k: 1}.k }")';
  has(c, 'k', 'string.quoted.double.krasl'); // "k" inside the interpolation is a string
  has(c, 'y', 'meta.interpolation.krasl meta.embedded.line.krasl string.quoted.double.krasl meta.interpolation.krasl');
  has(c, ' c ', 'string.quoted.double.krasl');
  lacks(c, ' c ', 'meta.interpolation');
});

test('format specs', () => {
  for (const spec of ['.2f', ',', '.1%', '>8', '*^10', '+.3f', '08.2f', '#x', 'b', '.2e']) {
    const c = `"{value:${spec}}"`;
    has(c, spec, 'constant.other.placeholder.format-spec.krasl');
    has(c, ':', 'punctuation.separator.format-spec.krasl');
  }
  // not format specs: ternaries, slices, dicts, a space after the colon
  lacks('"{a ? b : c}"', ' c', 'format-spec');
  lacks('"{xs[1:2]}"', '2', 'format-spec');
  lacks('"{ {a:1}.a }"', '1', 'format-spec');
});

test('escapes, single quotes and raw strings', () => {
  has('"a \\{b} c"', '\\{', 'constant.character.escape.krasl');
  lacks('"a \\{b} c"', 'b} c', 'meta.interpolation');
  lacks("'no {interp} here'", "no {interp} here", 'meta.interpolation');
  lacks("'''\n  no {interp}\n'''", '  no {interp}', 'meta.interpolation');
  lacks('`raw {x} \\n`', 'raw {x} \\n', 'meta.interpolation');
  has('"""\n  multi {x}\n  """', 'x', 'meta.embedded.line.krasl');
});

test('inline foreign expressions in code and inside interpolation', () => {
  has('let n = py`len(xs)` + 1', 'len', 'meta.embedded.line.python');
  has('let n = py`len(xs)` + 1', 'len', 'support.function.builtin.python');
  has('let n = py`len(xs)` + 1', '+', 'keyword.operator.krasl');
  const c = 'print("year {js`new Date().getFullYear()`}!")';
  has(c, 'new', 'meta.embedded.line.javascript');
  has(c, 'Date', 'entity.name.function.js');
  has(c, '!', 'string.quoted.double.krasl');
  has('let x = lua`#t`', '#', 'meta.embedded.line.lua');
});

test('foreign blocks and lines', () => {
  has('py {\n  d = {"a": {"b": 1}}\n  print(d)\n}\nlet z = 1', 'print', 'meta.embedded.block.python');
  has('py {\n  d = {"a": {"b": 1}}\n  print(d)\n}\nlet z = 1', 'let', 'storage.type.krasl');
  lacks('py {\n  d = {"a": {"b": 1}}\n  print(d)\n}\nlet z = 1', 'let', 'embedded');
  has('let root = py> math.sqrt(2)', 'sqrt', 'meta.embedded.line.python');
  has('fn f(x) r { mean(x) }', 'mean', 'meta.embedded.block.r');
  has('let el = tsx { <div>{1}</div> }', 'div', 'meta.embedded.block.typescriptreact');
  // a foreign line ends at a closing brace with no partner on that line (as in the compiler)
  const tryLine = 'try { lua> error("oops") } catch e { print(e.type) }';
  has(tryLine, 'error', 'meta.embedded.line.lua');
  has(tryLine, 'catch', 'keyword.control.krasl');
  lacks(tryLine, 'catch', 'embedded');
  has('py> d = {"a": 1}', '}', 'meta.embedded.line.python');
  // JSX right at the start of an inline / block region
  const inlineJsx = 'let rows = [jsx`<Bar key={d} />` for d in days]';
  has(inlineJsx, 'Bar', 'entity.name.tag');
  has(inlineJsx, 'for', 'keyword.control.krasl');
  has('let el = tsx { <div className="x">hi</div> }', 'div', 'entity.name.tag');
  // `if r { }` tests a variable named r
  lacks('if r { print(1) }', 'print', 'embedded');
  has('if r { print(1) }', 'print', 'support.function.builtin.krasl');
  lacks('obj.py { }', '{', 'embedded');
});

test('language-tagged multi-line strings', () => {
  const sql = 'let q = """sql\n  SELECT * FROM users WHERE id = {id:d}\n  """\nlet after = 1';
  has(sql, 'sql', 'keyword.other.language.krasl');
  has(sql, 'SELECT', 'meta.embedded.block.sql');
  has(sql, 'id', 'meta.interpolation.krasl', 0); // `{id:d}` -> id is the interpolation
  has(sql, 'd', 'constant.other.placeholder.format-spec.krasl');
  has(sql, 'let', 'storage.type.krasl', 1);
  lacks(sql, 'let', 'embedded', 1);

  const css = "let s = '''css\n  a { color: {red} }\n  '''";
  has(css, 'color', 'meta.embedded.block.css');
  lacks(css, '{', 'meta.interpolation'); // ''' bodies are raw
  const cssDouble = 'let s = """css\n  a {color}\n  """';
  has(cssDouble, 'color', 'meta.interpolation.krasl'); // """ bodies interpolate, as in the compiler

  // interpolation is injected even inside the embedded language's comments
  has('"""sql\n  -- {who}\n  """', 'who', 'meta.interpolation.krasl');

  for (const [tag, scope] of [['html', 'text.html'], ['json', 'source.json'], ['yaml', 'yaml'], ['sh', 'shell'],
    ['bash', 'shell'], ['python', 'python'], ['py', 'python'], ['ts', 'typescript'], ['rust', 'rust'],
    ['md', 'markdown'], ['graphql', 'graphql'], ['dockerfile', 'dockerfile'], ['krasl', 'krasl']]) {
    const c = `let x = '''${tag}\n  foo\n  '''\nlet y = 2`;
    has(c, 'let', 'storage.type.krasl', 1);
    lacks(c, 'let', 'embedded', 1);
    void scope;
  }
  // an embedded construct left open cannot swallow the closing quotes
  const leak = 'let h = """html\n  <div class="x\n  """\nlet y = 2';
  has(leak, 'let', 'storage.type.krasl', 1);
  // unknown tags are still tags; body is a plain string
  has("'''whatever\n  text\n'''", 'whatever', 'keyword.other.language.krasl');
  has("'''whatever\n  text\n'''", '  text', 'string.quoted.triple');
});

test('language plugin embeds have raw bodies and a matching closing delimiter', () => {
  const json = "let value = json'''\n  {\"name\": \"Ada\"}\n'''\nlet x = 1";
  has(json, 'json', 'keyword.other.language.krasl');
  has(json, 'Ada', 'meta.embedded.block.json');
  lacks(json, 'let', 'embedded', 1);
  const md = 'let doc = md"""\n# Heading\n\'\'\'\n# Other\n"""';
  has(md, 'Other', 'meta.embedded.block.markdown');
  has("let value = third_party'''\nraw\n'''", 'raw', 'meta.embedded.block.krasl-plugin');
});

test('declarations, builtins and keywords', () => {
  has('fn add(a, b) => a + b', 'add', 'entity.name.function.krasl');
  has('class Dog extends Animal { }', 'Animal', 'entity.other.inherited-class.krasl');
  has('let s = set([1])', 'set', 'support.function.builtin.krasl');
  has('class A { get label => 1 }', 'get', 'storage.type.accessor.krasl');
  has('#[ outer #[ inner ]# still ]# let', ' still ', 'comment.block.krasl');
  has('#[ outer #[ inner ]# still ]# let', 'let', 'storage.type.krasl');
});

test('types: declarations, annotations, generics and assertions', () => {
  has('type Pair[A, B] = [A, B]', 'type', 'storage.type.type.krasl');
  has('type Pair[A, B] = [A, B]', 'Pair', 'entity.name.type.alias.krasl');
  has('type Pair[A, B] = [A, B]', 'A', 'entity.name.type.parameter.krasl');
  has('export interface Named extends Base { name: str }', 'Named', 'entity.name.type.interface.krasl');
  has('export interface Named extends Base { name: str }', 'Base', 'entity.name.type.krasl');
  has('class Dog implements Pet { }', 'implements', 'storage.modifier.implements.krasl');
  has('let n: int = 1', 'int', 'support.type.primitive.krasl');
  has('let p: Point? = nil', 'Point', 'entity.name.type.krasl');
  has('fn first(xs) -> list[T]? { }', 'T', 'entity.name.type.krasl');
  has('let x = y satisfies Shape', 'satisfies', 'keyword.operator.expression.satisfies.krasl');
  // `type` stays an ordinary name elsewhere; a function type in a parameter does not leak
  lacks('let type = 1', 'type', 'storage.type.type.krasl');
  lacks('print(type(x))', 'type', 'storage.type.type.krasl');
  has('fn on(f: fn() -> nil) -> nil { }\nlet z = 1', 'let', 'storage.type.krasl');
});

// Every example program must leave the tokenizer back at the top level at end of file:
// a dangling begin/end rule means some construct leaked.
const files = [];
const walk = (dir) => {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === 'dist') continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p);
    else if (e.name.endsWith('.krasl')) files.push(p);
  }
};
for (const d of ['examples', 'apps/docs/src', 'packages/krasl/test']) if (fs.existsSync(path.join(repoRoot, d))) walk(path.join(repoRoot, d));

test(`real programs end at the top level (${files.length} files)`, () => {
  const bad = [];
  for (const f of files) {
    const code = fs.readFileSync(f, 'utf8');
    const state = hl.getLastGrammarState(code, tokenizeOptions);
    const scopes = state.getScopes('dark-plus') ?? state.getScopes();
    if (scopes && scopes.length > 1) bad.push(`${path.relative(repoRoot, f)}: ${scopes.join(' ')}`);
  }
  assert.deepEqual(bad, [], 'files whose last line is still inside a construct');
});
