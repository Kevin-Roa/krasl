import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import css from '@krasl/lang-css';
import html from '@krasl/lang-html';
import json from '@krasl/lang-json';
import md from '@krasl/lang-md';
import mdx from '@krasl/lang-mdx';
import scss from '@krasl/lang-scss';
import svg from '@krasl/lang-svg';
import toml from '@krasl/lang-toml';
import yaml from '@krasl/lang-yaml';
import type { LanguagePlugin } from '@krasl/krasl/language';
import type { TsTransform } from '@krasl/krasl/config';
import { createLanguageRegistry } from '@krasl/krasl/language';
import { compile, compileAsync } from '@krasl/krasl/compiler';
import { compileAsync as browserCompile } from '@krasl/krasl/browser';
import { analyze, checkSource, getInferHost, inferFor, jsxOpeningTag, setInferHost, show } from '@krasl/krasl/types';
import { checkFile, createNodeHost } from '@krasl/krasl/types/node';

const languageRegistry = createLanguageRegistry([css, html, json, md, mdx, scss, svg, toml, yaml]);
const runtimeUrl = import.meta.resolve('@krasl/krasl/runtime');
const embed = (tag: string, source: string, quote = "'''") => `${tag}${quote}\n${source}\n${quote}`;
function text(value: unknown): string { assert.ok(typeof value === 'string'); return value; }
const moduleFor = (code: string): Promise<Record<string, unknown>> => import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);
const output = async (tag: string, source: string): Promise<unknown> => {
  const { code } = compile(`export let value = ${embed(tag, source)}`, { languageRegistry, runtimeUrl });
  return (await moduleFor(code)).value;
};

test('registry validates collisions and supports disjoint project configuration', () => {
  assert.throws(() => createLanguageRegistry([json, json]), /duplicate or reserved/);
  assert.throws(() => createLanguageRegistry([{ ...json, id: 'jsx' }]), /duplicate or reserved/);
  assert.throws(() => createLanguageRegistry([{ ...json, apiVersion: 2 } as unknown as LanguagePlugin]), /unsupported API version/);
  const src = `let data = ${embed('json', '{}')}`;
  assert.throws(() => compile(src), { code: 'KRASL_UNREGISTERED_LANGUAGE_PLUGIN', line: 1, col: 12 });
  assert.deepEqual(compile(src, { languageRegistry }).plugins, ['json']);
  assert.deepEqual(compile("let example = '''json\n  { not parsed }\n'''").plugins, []);
});

test('extracted JSX and TSX preserve the custom transform and JSX provider', () => {
  const seen: Parameters<TsTransform>[] = [];
  const actual = compile('let a = jsx> <p/>\nlet b = tsx> <p>{1 as number}</p>', {
    jsxImportSource: 'preact',
    tsTransform(source, options) {
      seen.push([source, options]);
      return '__jsx.createElement("p", null)';
    },
  });
  assert.match(actual.code, /import \* as __jsx from "preact"/);
  assert.deepEqual(actual.langs, ['js', 'ts']);
  assert.deepEqual(seen, [
    ['<p/>', { jsx: true, ts: false }],
    ['<p>{1 as number}</p>', { jsx: true, ts: true }],
  ]);
});

test('loaded transforms are shared by concurrent builds and skipped for plain source', async () => {
  let loads = 0, transforms = 0;
  const registry = createLanguageRegistry([{
    id: 'sample', apiVersion: 1, aliases: ['demo'],
    async load() {
      loads++;
      return ({ source }) => { transforms++; return { kind: 'value', value: source }; };
    },
  }]);
  const opts = { languageRegistry: registry };
  const src = `let value = ${embed('demo', 'a value')}`;
  await compileAsync('let value = 1', opts);
  assert.equal(loads, 0);
  assert.throws(() => compile(src, opts), /use compileAsync/i);
  const results = await Promise.all([compileAsync(src, opts), browserCompile(src, opts)]);
  for (const result of results) assert.deepEqual(result.plugins, ['sample']);
  assert.equal(loads, 1);
  assert.equal(transforms, 2);
  assert.match(compile(src, opts).code, /a value/);
});

test('JSON diagnostics use original source coordinates and data preserves special keys', async () => {
  const value = await output('json', '{"__proto__":{"k":1},"zero":-0,"max":1e400}');
  assert.ok(value && typeof value === 'object');
  assert.equal(Object.getPrototypeOf(value), Object.prototype);
  assert.ok(Object.hasOwn(value, '__proto__'));
  assert.ok('zero' in value && Object.is(value.zero, -0));
  assert.ok('max' in value);
  assert.equal(value.max, Infinity);
  const invalid = `let value = ${embed('json', '{\n  "key": ,\n}')}`.replaceAll('\n', '\r\n');
  assert.throws(() => compile(invalid, { file: 'test.krasl', languageRegistry }), { line: 3, col: 10 });
  const inline = "export let value = \"x {json'''\n[1]\n'''\n}\"";
  const { code } = compile(inline, { languageRegistry, runtimeUrl });
  assert.match(text((await moduleFor(code)).value), /^x /);
});

test('data plugins parse YAML and TOML with documented representations', async () => {
  assert.deepEqual(await output('yml', 'enabled: true\nvalues: [1, 2]'), { enabled: true, values: [1, 2] });
  assert.deepEqual(await output('toml', 'day = 2020-01-01\nlarge = 9223372036854775807'), { day: '2020-01-01', large: 9223372036854775807n });
  const invalidToml = `let value = ${embed('toml', 'valid = 1\nbroken = @')}`.replaceAll('\n', '\r\n');
  assert.throws(() => compile(invalidToml, { languageRegistry }), { line: 3, col: 10 });
  await assert.rejects(output('yaml', 'key: 1\nkey: 2'), /keys must be unique/i);
  await assert.rejects(output('yaml', 'key: &a [*a]'), /alias/i);
});

test('text plugins check and render formats without injecting them into a document', async () => {
  assert.equal(await output('css', '.card { color: red; }'), '.card { color: red; }\n');
  assert.equal(await output('html', '<p>Hi</p>'), '<p>Hi</p>\n');
  assert.equal(await output('svg', '<svg><circle r="1"/></svg>'), '<svg><circle r="1"/></svg>\n');
  assert.equal(await output('markdown', '# Hi'), '<h1>Hi</h1>\n');
  assert.match(text(await output('md', '<span>Example</span>')), /&lt;span&gt;/);
  await assert.rejects(output('css', 'p { missing-colon; }'), /colon/i);
  await assert.rejects(output('html', '<p class="a" class="b">'), /duplicate-attribute/);
  await assert.rejects(output('svg', '<!DOCTYPE svg><svg/>'), /DOCTYPE/);
  assert.equal(checkSource(`let value: int = ${embed('css', 'a {}')}`, { languageRegistry }).length, 1);
  const raw = compile(`export let value = ${embed('md', "'''\n# document", '"""')}`, { languageRegistry, runtimeUrl });
  assert.match(text((await moduleFor(raw.code)).value), /<h1>document/);
});

test('SCSS resolves imports from the containing file and reports rebuild dependencies', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'krasl-scss-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const colors = join(dir, '_colors.scss');
  writeFileSync(colors, '$tone: red;');
  const src = `export let value = ${embed('scss', '@use "colors"; p { color: colors.$tone; }')}`;
  const file = join(dir, 'app.krasl');
  const encoded = pathToFileURL(file).href.replace(/app\.krasl$/, '%61pp.krasl');
  for (const sourceFile of [file, encoded]) {
    const { code, dependencies } = compile(src, { languageRegistry, runtimeUrl, file: sourceFile, target: 'browser' });
    assert.deepEqual(dependencies, [realpathSync.native(colors)]);
    assert.match(text((await moduleFor(code)).value), /color: red/);
  }
  await assert.rejects(browserCompile(src, { languageRegistry }), /requires the Node compiler or a bundler/);
});

test('MDX uses host import resolution and maps generated expressions to source', async () => {
  const src = `export let value = ${embed('mdx', 'import answer from "./answer.js"\n\n# Heading\n\n{answer}')}`;
  const path = './answer.js';
  const specs: string[] = [];
  const { code, lineMap } = compile(src, {
    languageRegistry, runtimeUrl, file: 'page.krasl',
    resolveImport(spec) {
      specs.push(spec);
      return spec === path ? 'data:text/javascript,export default 42' : import.meta.resolve(spec);
    },
  });
  const { value } = await moduleFor(code);
  assert.ok(typeof value === 'function');
  const element: { props: { children: unknown[] } } = value({});
  assert.equal(element.props.children.at(-1), 42);
  assert.ok(specs.includes('react/jsx-runtime') && specs.includes(path));
  assert.ok(lineMap.includes(6));
});

function shown(src: string, name = 'value') {
  const analysis = analyze(src, { languageRegistry });
  const sym = analysis.symbols.find((item) => item.name === name);
  assert.ok(sym, name);
  return show(inferFor(analysis).typeOfSym(sym));
}

test('plugin values, scope holes, and file imports have checked types', (t) => {
  assert.equal(shown(`let title = "Handbook"\nlet value = ${embed('json', '{ "title": title, "label": "title", "count": 3 }')}`), '{title: "Handbook", label: "title", count: 3}');
  assert.equal(shown(`let value = ${embed('css', 'p { color: red; }')}`), 'str');
  assert.equal(shown('fn greet(name: str) json {\n  { "hello": name }\n}\nlet value = greet'), 'fn(name: str) -> {hello: str}');
  assert.equal(shown(`let value = ${embed('mdx', '# Hello')}`), 'fn(props?: dict[str, any]) -> JSX.Element');
  const issues = checkSource(`let value = ${embed('json', '{ "title": "Hi" }')}\nlet missing = value.missing`, { languageRegistry });
  assert.ok(issues.some((issue) => issue.code === 'unknown-member'));
  const dir = mkdtempSync(join(tmpdir(), 'krasl-plugin-types-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'app.krasl');
  writeFileSync(join(dir, 'settings.json'), '{"title":"Handbook","draft":true}\n');
  const src = 'use json "./settings.json" as settings\nuse json "./settings.json" { title }\nlet bad = settings.missing\n';
  const imported = checkFile(file, { source: src, languageRegistry });
  assert.ok(imported.some((issue) => issue.code === 'unknown-member'));
  assert.equal(imported.filter((issue) => issue.code !== 'unknown-member').length, 0);
  const analysis = analyze(src, { languageRegistry });
  const host = createNodeHost({ languageRegistry });
  host.register(analysis, file);
  const previous = getInferHost();
  setInferHost(host);
  try {
    const typeOf = (name: string) => show(inferFor(analysis).typeOfSym(analysis.symbols.find((item) => item.name === name)!));
    assert.equal(typeOf('settings'), '{title: "Handbook", draft: true}');
    assert.equal(typeOf('title'), '"Handbook"');
    const clause = analysis.importLists.at(-1);
    const declared = clause && inferFor(analysis).typeDeclaration(clause.module);
    assert.ok(declared);
    const fields = [...inferFor(analysis).typeMembers(declared)].map(([name, member]) => [name, 'entry' in member && member.entry.value() ? show(member.entry.value()!) : '']);
    assert.deepEqual(fields.sort(), [['draft', 'true'], ['title', '"Handbook"']]);
  } finally {
    setInferHost(previous);
  }
});

test('jsx opening tags locate component props and intrinsic attributes', () => {
  const src = 'fn Button({label}: {label: str}) {}\nlet view = jsx { <Button  /> }\nlet icon = jsx { <button disabled className="go" /> }\n';
  const analysis = analyze(src);
  const button = analysis.regions.find((region) => region.jsx && analysis.src.slice(region.start, region.end).includes('<Button'));
  const intrinsic = analysis.regions.find((region) => region.jsx && analysis.src.slice(region.start, region.end).includes('<button'));
  assert.ok(button && intrinsic);
  const componentAt = analysis.src.indexOf('<Button ') + '<Button '.length;
  const component = jsxOpeningTag(analysis.src.slice(button.start, button.end), componentAt - button.start);
  assert.equal(component?.name, 'Button');
  assert.equal(component?.intrinsic, false);
  assert.equal(component?.inValue, false);
  const fn = inferFor(analysis).valueTypeAt('Button', componentAt);
  assert.equal(fn.k, 'fn');
  assert.equal(fn.k === 'fn' ? show(fn.params?.[0]?.type ?? { k: 'unknown' }) : '', '{label: str}');
  const written = '<button disabled className="go"';
  const attrAt = analysis.src.indexOf(written) + written.length;
  const tag = jsxOpeningTag(analysis.src.slice(intrinsic.start, intrinsic.end), attrAt - intrinsic.start);
  assert.equal(tag?.name, 'button');
  assert.equal(tag?.intrinsic, true);
  assert.ok(tag?.used.has('disabled') && tag?.used.has('className'));
  const valueAt = analysis.src.indexOf('className="') + 'className="'.length;
  assert.equal(jsxOpeningTag(analysis.src.slice(intrinsic.start, intrinsic.end), valueAt - intrinsic.start)?.inValue, true);
});

test('yaml plain scalars keep hyphens and still read a whole value name', async () => {
  const src = [
    'let label = "Type system"',
    "export let nav = yaml'''",
    '- slug: plugin-json',
    '  title: label',
    "'''",
  ].join('\n');
  const { code } = compile(src, { languageRegistry, runtimeUrl });
  assert.doesNotMatch(code, /\(json\)/);
  assert.deepEqual((await moduleFor(code)).nav, [{ slug: 'plugin-json', title: 'Type system' }]);
});

test('a type-only import does not capture its module name inside a plugin embed', async () => {
  const src = [
    'use ts "./types.ts" { type Page }',
    "export let nav = yaml'''",
    '- slug: types',
    '  title: Type system',
    "'''",
  ].join('\n');
  const { code } = compile(src, { languageRegistry, runtimeUrl });
  assert.doesNotMatch(code, /\(types\)/);
  assert.deepEqual((await moduleFor(code)).nav, [{ slug: 'types', title: 'Type system' }]);
});

test('plugins match core file imports, definitions, blocks, lines, and expressions', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'krasl-plugin-import-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'settings.json'), '{"title":"Handbook","draft":true}\n');
  writeFileSync(join(dir, 'page.mdx'), '# Hello\n');
  const file = join(dir, 'app.krasl');
  const src = [
    'let title = "Handbook"',
    'fn greet(name) json {',
    '  { "hello": name }',
    '}',
    'fn later() json { { "hello": title } }',
    'let block = json {',
    '  { "title": title, "label": "title" }',
    '}',
    'let line = json> {"title": title}',
    'let inline = json`{"title": title}`',
    'let site = yaml { title: title }',
    'let styled = css { p { color: title; } }',
    'let note = html { <p>{title}</p> }',
    'let prose = md { Hello {title} }',
    'let Page = mdx { {title} }',
    'use json "./settings.json" as settings',
    'use json "./settings.json" { draft }',
    'use mdx "./page.mdx" as Doc',
    'export let value = { greet: greet("Ada"), later: later(), block, line, inline, site, styled, note, prose, page: Page({}), doc: Doc({}), draft, settings }',
  ].join('\n');
  const { code, plugins, dependencies } = compile(src, {
    languageRegistry, runtimeUrl, file,
    resolveImport: (spec) => spec.startsWith('.') ? spec : import.meta.resolve(spec),
  });
  const value = (await moduleFor(code)).value as Record<string, unknown>;
  assert.deepEqual(plugins.slice().sort(), ['css', 'html', 'json', 'md', 'mdx', 'yaml']);
  assert.ok(dependencies?.some((item) => item.endsWith('settings.json')) && dependencies.some((item) => item.endsWith('page.mdx')));
  assert.deepEqual(value.greet, { hello: 'Ada' });
  assert.deepEqual(value.later, { hello: 'Handbook' });
  assert.deepEqual(value.block, { title: 'Handbook', label: 'title' });
  for (const item of [value.line, value.inline]) assert.deepEqual(item, { title: 'Handbook' });
  assert.deepEqual(value.site, { title: 'Handbook' });
  assert.match(text(value.styled), /color:\s*Handbook/);
  assert.match(text(value.note), /<p>Handbook<\/p>/);
  assert.match(text(value.prose), /Hello Handbook/);
  const page = value.page as { props: { children: unknown } };
  const doc = value.doc as { props: { children: unknown } };
  assert.equal(page.props.children, 'Handbook');
  assert.match(JSON.stringify(doc.props.children), /Hello/);
  assert.equal(value.draft, true);
  assert.deepEqual(value.settings, { title: 'Handbook', draft: true });
  assert.throws(() => compile('use json "./settings.json" { missing }\n', { languageRegistry, file }), /not defined/);
  assert.throws(() => compile('use json "settings.json"\n', { languageRegistry, file }), /relative path/);
  assert.throws(() => compile('use mdx "./page.mdx" { Hello }\n', { languageRegistry, file }), /named values/);
});

test('a trusted JS config enables JSON in the CLI and transitive Node imports', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'krasl-lang-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'krasl.config.mjs'), `import json from ${JSON.stringify(import.meta.resolve('@krasl/lang-json'))}; export default { languagePlugins: [json] };`);
  writeFileSync(join(dir, 'main.krasl'), 'use "./other.krasl" { value }\nprint(value.answer)\n');
  writeFileSync(join(dir, 'other.krasl'), `export let value = ${embed('json', '{"answer":42}')}`);
  const cli = fileURLToPath(new URL('../../node/bin/krasl.js', import.meta.url));
  const env = { ...process.env, KRASL_CONFIG: '' };
  const run = (...args: string[]) => execFileSync(process.execPath, [cli, ...args], { cwd: dir, encoding: 'utf8', env });
  assert.match(run('run', 'main.krasl'), /42/);
  assert.match(run('--config', 'krasl.config.mjs', 'compile', 'other.krasl'), /"answer":42/);
});
