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
import type { LanguagePlugin } from '../src/language.js';
import type { TsTransform } from '../src/config-types.js';
import { createLanguageRegistry } from '../src/language.js';
import { compile, compileAsync } from '../src/compiler/index.js';
import { compileAsync as browserCompile } from '../src/browser.js';
import { checkSource } from '../src/types/index.js';

const languageRegistry = createLanguageRegistry([css, html, json, md, mdx, scss, svg, toml, yaml]);
const runtimeUrl = new URL('../src/runtime/node.js', import.meta.url).href;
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

test('a trusted JS config enables JSON in the CLI and transitive Node imports', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'krasl-lang-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'krasl.config.mjs'), `import json from ${JSON.stringify(import.meta.resolve('@krasl/lang-json'))}; export default { languagePlugins: [json] };`);
  writeFileSync(join(dir, 'main.krasl'), 'use "./other.krasl" { value }\nprint(value.answer)\n');
  writeFileSync(join(dir, 'other.krasl'), `export let value = ${embed('json', '{"answer":42}')}`);
  const cli = fileURLToPath(new URL('../bin/krasl.js', import.meta.url));
  const env = { ...process.env, KRASL_CONFIG: '' };
  const run = (...args: string[]) => execFileSync(process.execPath, [cli, ...args], { cwd: dir, encoding: 'utf8', env });
  assert.match(run('run', 'main.krasl'), /42/);
  assert.match(run('--config', 'krasl.config.mjs', 'compile', 'other.krasl'), /"answer":42/);
});
