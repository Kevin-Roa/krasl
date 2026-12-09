// Type system tests (src/types): declared types, inference, generics, narrowing and the checks.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CheckMode } from '../src/types/index.js';
import { checkSource, analyze, inferFor, show, parseTypeText } from '../src/types/index.js';
import { checkFile, createNodeHost } from '../src/types/node.js';

/** `code:text` of every error and warning (text = the source the diagnostic covers). */
function problems(src: string, mode: CheckMode = 'basic') {
  return checkSource(src, { mode })
    .filter((d) => d.severity === 'error' || d.severity === 'warning')
    .map((d) => `${d.code}:${src.slice(d.start, d.end)}`);
}

/** The inferred type of the declaration `name`. */
function typeOf(src: string, name: string) {
  const a = analyze(src);
  const sym = a.symbols.find((s) => s.name === name);
  assert.ok(sym, `no symbol ${name}`);
  return show(inferFor(a).typeOfSym(sym));
}

test('explicit type arguments check defaults, constraints, callbacks, and constructors', () => {
  const source = [
    'fn id[T: int | str, U = T](x: T, convert: fn(T) -> U) -> U => convert(x)',
    'class Box[T] { init(self.value: T) {} }',
    'let text = id::[int, str](2, n => str(n + 1))',
    'let same = id::[str]("a", s => s.upper())',
    'let box = new Box::[str](value="a")',
    'let empty = Box::[int](3)',
    'let broken = id::[bool](true, x => x)',
    'let missing = id::[](1, x => x)',
    'let notGeneric = str::[str](1)',
    'let badInit = new Box::[str](1)',
  ].join('\n');
  assert.equal(typeOf(source, 'text'), 'str');
  assert.equal(typeOf(source, 'same'), 'str');
  assert.equal(typeOf(source, 'box'), 'Box[str]');
  assert.equal(typeOf(source, 'empty'), 'Box[int]');
  const diagnostics = checkSource(source);
  for (const [line, code] of [[7, 'constraint'], [8, 'type-args'], [9, 'type-args'], [10, 'arg-type']]) {
    assert.ok(diagnostics.some((d) => d.line === line && d.code === code));
  }
  assert.deepEqual(diagnostics.filter((d) => d.line <= 6), []);
});

test('overloads select by arguments, contextually type callbacks, and hide the implementation', () => {
  const source = [
    'fn map(x: int, f: fn(int) -> int) -> int;',
    'fn map(x: str, f: fn(str) -> str) -> str;',
    'fn map(x: any, f: fn(any) -> any) -> any => f(x)',
    'let num = map(1, x => x + 1)',
    'let text = map("a", x => x.upper())',
    'let absent = map(true, x => x)',
    'fn bad(x: str) -> str;',
    'fn bad(x: int) -> int => x',
    'interface Converter { convert(x: int) -> str; convert(x: str) -> int }',
    'fn first(c: Converter) -> str => c.convert(1)',
    'fn second(c: Converter) -> int => c.convert("a")',
    'fn invalid(c: Converter) -> int => c.convert(true)',
  ].join('\n');
  assert.equal(typeOf(source, 'num'), 'int');
  assert.equal(typeOf(source, 'text'), 'str');
  assert.deepEqual(checkSource(source, { mode: 'strict' }).map((d) => [d.line, d.code]),
    [[6, 'no-overload'], [7, 'overload-implementation'], [12, 'no-overload']]);
});

test('explicit arguments instantiate JavaScript methods and constructors', () => {
  const source = [
    'let xs = [1, 2]',
    'let mapped = xs.map::[str](n => str(n + 1))',
    'let wrong = xs.map::[str](n => n + 1)',
    'let map = new Map::[str, int]()',
    'let get: int? = map.get("key")',
    'let badCount = new Map::[str]()',
  ].join('\n');
  assert.equal(typeOf(source, 'mapped'), 'list[str]');
  assert.equal(typeOf(source, 'map'), 'Map[str, int]');
  assert.deepEqual(checkSource(source, { mode: 'strict' }).map((d) => [d.line, d.code]), [[3, 'arg-type'], [6, 'type-args']]);
});

test('enums and namespaces resolve qualified types and enforce export visibility', () => {
  const source = [
    'enum Shade { Dark, Light = 4 }',
    'namespace View {',
    '  let hidden = 1',
    '  export namespace Theme { export type Value = Shade.Light; export let shade = Shade.Light }',
    '  type ThemeValue = Theme.Value',
    '  export { ThemeValue as Value }',
    '}',
    'let picked: View.Value = View.Theme.shade',
    'let wrong: Shade = 5',
    'let wrongMember: View.Theme.Value = Shade.Dark',
    'let hidden = View.hidden',
    'View.Theme.shade = Shade.Light',
    'Shade["Light"] = 2',
  ].join('\n');
  assert.deepEqual(checkSource(source, { mode: 'strict' }).map((d) => [d.line, d.code]),
    [[9, 'type-mismatch'], [10, 'type-mismatch'], [11, 'unknown-member'], [12, 'readonly'], [13, 'readonly']]);
});

test('decorator signatures preserve the declaration type', () => {
  const source = [
    'fn identity[T](x: T) -> T => x',
    'fn wrong(x: int) -> str => str(x)',
    '@identity',
    'fn double(n: int) -> int => n * 2',
    'let n: int = double(4)',
    '@wrong',
    'fn broken(n: int) -> int => n',
    '@identity',
    'class Box { @identity',
    '  fn value() -> int => 1',
    '}',
  ].join('\n');
  assert.deepEqual(checkSource(source, { mode: 'strict' }).map((d) => [d.line, d.code]), [[6, 'decorator']]);
});

test('native types retain their identity and signatures as values move between languages', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'krasl-foreign-types-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const write = (file: string, lines: string[]) => fs.writeFileSync(path.join(dir, file), lines.join('\n'));
  write('catalog.py', ['raise RuntimeError("Checking must never import this module")']);
  write('catalog.pyi', [
    'from typing import Callable, TypedDict',
    'class Row(TypedDict):',
    '    name: str',
    '    score: int',
    'class Item:',
    '    name: str',
    '    def __init__(self, name: str, /) -> None: ...',
    '    def render(self, *, prefix: str) -> str: ...',
    'def describe(item: Item, transform: Callable[[str], str]) -> Row: ...',
  ]);
  write('scores.mjs', [
    '/** @typedef {{name: string, score: number}} Result */',
    '/** @param {Result} row @returns {string} */',
    'export function format(row) { return row.name + row.score; }',
  ]);
  write('labels.lua', [
    'local M = {}',
    '---@class Label',
    '---@field text string',
    'local Label = {}',
    '---@param text string',
    '---@return Label',
    'function M.label(text) return { text = text } end',
    'return M',
  ]);
  write('scores.R', [
    'Metric <- methods::setClass("Metric", slots = c(score = "numeric"))',
    "#' @param score numeric",
    "#' @returns character",
    'format_score <- function(score) as.character(score)',
  ]);
  write('extras.lua.d.krasl', [
    'export type Prefix = {text: str}',
    'export let decorate: fn(label: Prefix) -> str',
  ]);
  const src = [
    'use py "./catalog.py" { Item, type Row, describe }',
    'use js "./scores.mjs" { type Result, format }',
    'use lua "./labels.lua" as labels',
    'use r "./scores.R" { Metric, format_score }',
    'use lua "./extras.lua" { type Prefix, decorate }',
    'let item: Item = Item("A")',
    'let row: Row = describe(item, name => name.upper())',
    'let result: Result = row',
    'let label: labels.Label = labels.label(format(result))',
    'let prefix: Prefix = label',
    'let metric: Metric = Metric(score=row.score)',
    'let display: str = decorate({text: format_score(metric.score)})',
    'let name: str = item.render(prefix=display)',
    'describe({name: "A"}, s => s)',
    'describe(item, s => len(s))',
    'labels.label(row.score)',
    'format_score(name)',
    'decorate({text: 1})',
    'Item(name="B")',
    'item.render("prefix")',
    'item.render(prefix=1)',
  ].join('\n');
  const issues = checkFile(path.join(dir, 'main.krasl'), { source: src, mode: 'strict' });
  assert.deepEqual(issues.map(({ line, code }) => [line, code]), [
    [14, 'arg-type'], [15, 'arg-type'], [16, 'arg-type'], [17, 'arg-type'], [18, 'arg-type'],
    [19, 'arg-count'], [19, 'unknown-arg'], [20, 'arg-count'], [21, 'arg-type'],
  ], issues.map(({ line, message }) => `${line} ${message}`).join('\n'));
});

test('native declarations in embedded statements participate in Krasl type checking', () => {
  const src = [
    'py {',
    '  def spell(n: int) -> str:',
    '      return str(n)',
    '}',
    'ts {',
    '  interface Label { text: string }',
    '  function label(text: string): Label { return { text } }',
    '}',
    'lua {',
    '  ---@param text string',
    '  ---@return string',
    '  function echo(text) return text end',
    '}',
    'let good: Label = label(echo(spell(1)))',
    'let wrong: int = good.text',
    'label(spell("bad"))',
    'echo(1)',
    'let text = lua> spell(2)',
    'let strictText: int = text',
    'py> echo(3)',
    'lua {',
    '  ---@alias Title string',
    '}',
    'let goodTitle: Title = "a"',
    'let badTitle: Title = 3',
  ].join('\n');
  const issues = checkFile(path.resolve('embedded-declarations.krasl'), { source: src, mode: 'strict' });
  assert.deepEqual(issues.map(({ line, code }) => [line, code]), [
    [15, 'type-mismatch'], [16, 'arg-type'], [17, 'arg-type'], [19, 'type-mismatch'], [20, 'arg-type'], [25, 'type-mismatch'],
  ], issues.map(({ line, message }) => `${line} ${message}`).join('\n'));
});

test('generic Python instances carry arguments through Krasl functions and fields', () => {
  const src = [
    'py {',
    '  from typing import Generic, TypeVar',
    '  T = TypeVar("T")',
    '  class Box(Generic[T]):',
    '      def __init__(self, value: T):',
    '          self.value = value',
    '  def unpack(box: Box[T]) -> T:',
    '      return box.value',
    '}',
    'let text: str = unpack(Box("a"))',
    'let intBox: Box[int] = Box(1)',
    'let wrongBox: Box[str] = intBox',
    'let wrongValue: str = intBox.value',
    'let wrongReturn: int = unpack(Box("b"))',
  ].join('\n');
  const issues = checkFile(path.resolve('generic-python.krasl'), { source: src, mode: 'strict' });
  assert.deepEqual(issues.map(({ line, code }) => [line, code]), [
    [12, 'type-mismatch'], [13, 'type-mismatch'], [14, 'type-mismatch'],
  ], issues.map(({ line, message }) => `${line} ${message}`).join('\n'));
});

test('TypeScript source and declaration exports carry types through aliases, overloads, and re-exports', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'krasl-ts-imports-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'data.d.ts'), 'export interface Entry<T = string> { readonly id: T; children: readonly T[] }');
  fs.writeFileSync(path.join(dir, 'api.ts'), [
    'export type { Entry } from "./data.js";',
    'export function id<T>(x: T): T { return x; }',
    'export function convert(x: string): number;',
    'export function convert(x: number): string;',
    'export function convert(x: any): any { return x; }',
    'export const payload = { id: "a" } as const;',
    'export class Box<T> { constructor(readonly value: T) {} }',
  ].join('\n'));
  const file = path.join(dir, 'main.krasl');
  const host = createNodeHost();
  const source = [
    'use ts "./api.ts" { type Entry as Row, id, convert, Box, Entry, Missing }',
    'use ts "./api.ts" as api',
    'let ok: api.Entry[int] = {id: 1, children: [2]}',
    'let bad: Row = {id: 1, children: ["x"]}',
    'let result: num = convert("one")',
    'let invalid = convert(true)',
    'let s: str = id::[int](1)',
    'let v: str = api.payload.id',
    'let box = new Box::[int](1)',
    'let x: int = box.value',
    'ok.id = 2',
    'ok.children[0] = 2',
  ].join('\n');
  assert.deepEqual(checkFile(file, { source, host, mode: 'strict' }).map((d) => [d.line, d.code]),
    [[1, 'type-import'], [1, 'unknown-export'], [4, 'type-mismatch'], [6, 'no-overload'], [7, 'type-mismatch'], [11, 'readonly'], [12, 'readonly']]);
  fs.writeFileSync(path.join(dir, 'data.d.ts'), 'export interface Entry<T = number> { readonly id: T; children: readonly T[] }');
  assert.deepEqual(checkFile(file, { host, source: 'use ts "./api.ts" { type Entry }\nlet v: Entry = {id: 1, children: [2]}' }), []);
});

test('destructured bindings project annotations, nested defaults, and rest values', () => {
  const src = [
    'type Props[T] = {code: T, lang?: "krasl" | "py", runnable?: bool, nullable?: str?, keep: int}',
    'fn render({code: text, lang = "krasl", runnable = nil, nullable = "value", ...extra}: Props[str]) => extra.keep',
    'fn retry({options: {token} = {token: "ready"}}: {options?: {token: str}}) => token',
    'fn pair([first, , ...tail]: [str, int, bool, num]) => tail',
    'fn generic[T]({item}: {item: T}) -> T => item',
    'let result = generic({item: "ok"})',
    'fn shared(a: str, {b = a}: {b?: str}) => b',
    'fn defaults({val = "hi"}) => val',
    'fn whole({v} = {v: 2}) => v',
    'let {picked}: {picked: str} = {picked: "ok"}',
    'let {description = "missing"} = {}',
    'fn unioned({key}: {key: str} | {key: int}) => key',
    'let {invalid}: {invalid: int} = {invalid: "bad"}',
    'fn wrongDefault({count = "bad"}: {count?: int}) {}',
    'var {change}: {change: str} = {change: "ok"}',
    'change = 3',
    'let [label, quantity, ...notes] = ["ready", 2, true]',
    'fn logged([left, right] = ["item", true]) => right',
    'fn queue({pending: [entry, size] = ["item", 2]}: {pending?: [str, int]}) => size',
    'render({code: "x", lang: nil, keep: 1})',
    'type Config = {Config: str}',
    'fn config({Config}: Config) => Config',
  ].join('\n');
  const a = analyze(src);
  const inf = inferFor(a);
  for (const [name, expected] of Object.entries({
    text: 'str', lang: '"krasl" | "py"', runnable: 'bool?', nullable: 'str?', extra: '{keep: int}',
    token: 'str', first: 'str', tail: '[bool, num]', item: 'T', result: 'str', b: 'str', val: 'str',
    v: 'int', picked: 'str', description: 'str', key: 'str | int',
    label: 'str', quantity: 'int', notes: '[bool]', left: 'str', right: 'bool', entry: 'str', size: 'int',
  })) {
    const binding = a.symbols.find((s) => s.name === name);
    assert.ok(binding, name);
    assert.equal(show(inf.typeOfSym(binding)), expected, name);
  }
  const ref = a.refs.find((r) => r.name === 'a' && r.start === src.indexOf('b = a') + 'b = '.length);
  assert.equal(ref?.sym?.kind, 'parameter');
  const config = a.symbols.find((s) => s.kind === 'parameter' && s.name === 'Config');
  assert.ok(config);
  assert.equal(show(inf.typeOfSym(config)), 'str');
  assert.deepEqual(checkSource(src, { mode: 'strict' }).map((d) => [d.line, d.code]), [
    [13, 'type-mismatch'], [14, 'type-mismatch'], [16, 'type-mismatch'], [20, 'arg-type'],
  ]);
});

test('destructured callback types survive typed initializers, methods, and optional receivers', () => {
  const src = [
    'type Row = {label: str, items?: list[int]}',
    'let arrow: fn(Row) -> str = ({label: arrowLabel}) => arrowLabel',
    'let anon: fn(Row) -> str = fn({label: anonLabel}) => anonLabel',
    'fn apply(f: fn(Row) -> str) -> str => f({label: "x"})',
    'let checked = apply(({label: callbackLabel}) => callbackLabel.upper())',
    'class View {',
    '  init({label: initLabel}: Row) {}',
    '  fn score({items}: Row) => items?.map(n => n + 1)',
    '  fn bad({label: badLabel}: Row) -> int => badLabel',
    '}',
  ].join('\n');
  for (const name of ['arrowLabel', 'anonLabel', 'callbackLabel', 'initLabel', 'badLabel']) {
    assert.equal(typeOf(src, name), 'str', name);
  }
  assert.equal(typeOf(src, 'n'), 'int');
  assert.deepEqual(checkSource(src, { mode: 'strict' }).map((d) => [d.line, d.code]), [[9, 'type-mismatch']]);
});

test('JSX expressions and function results expose React element types without React declarations', () => {
  const src = [
    'let caption: str = "Push"',
    'let showIt: bool = true',
    'let button = jsx { <button title={caption} disabled>Go</button> }',
    'let tag = button.type',
    'let title = button.props.title',
    'let disabled = button.props.disabled',
    'let children = button.props.children',
    'let icon = jsx`<svg strokeWidth={2.5}/>`',
    'let fragment = jsx> <><span /></>',
    'let block = tsx { const n: number = 2; <div /> }',
    'let maybe = jsx { showIt ? <kbd/> : null }',
    'let when = jsx { showIt && <kbd/> }',
    'let tags = jsx { showIt ? <a/> : <b/> }',
    'fn tail() { jsx { <section /> } }',
    'fn direct(text: str) jsx { return (<aside title={text}/>) }',
    'let native = fn() tsx { return <header/> }',
    'let result: JSX.Element = tail()',
    'let bad: str = button',
    'fn badTail() -> str { jsx { <div /> } }',
    'fn badNative() -> int jsx { return <div /> }',
    'let noDom: HTMLElement = button',
    'let missing = button.props.unknownProp',
    'fn unknownNative() jsx { if (flag) return <p /> }',
    'let selected = tags.type',
  ].join('\n');
  const a = analyze(src);
  const inf = inferFor(a);
  for (const [name, type] of Object.entries({
    button: 'JSX.Element', tag: '"button"', title: 'str', disabled: 'bool', children: 'str',
    icon: 'JSX.Element', fragment: 'JSX.Element', block: 'JSX.Element', maybe: 'JSX.Element?',
    when: 'false | JSX.Element', tags: 'JSX.Element', selected: '"a" | "b"',
    tail: 'fn() -> JSX.Element', direct: 'fn(text: str) -> JSX.Element', native: 'fn() -> JSX.Element',
    unknownNative: 'fn() -> any',
  })) {
    const binding = a.symbols.find((s) => s.name === name && s.scope === a.root);
    assert.ok(binding, name);
    assert.equal(show(inf.typeOfSym(binding)), type, name);
  }
  assert.deepEqual(checkSource(src).map((d) => [d.line, d.code]), [
    [18, 'type-mismatch'], [19, 'type-mismatch'], [20, 'type-mismatch'], [21, 'type-mismatch'], [22, 'unknown-member'],
  ]);
});

test('JSX from embedded and imported declarations retains its type without JSX framework stubs', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'krasl-jsx-types-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'panel.tsx'), [
    'export const panel = <section id="panel"/>;',
    'export function icon(title: string) { return <svg aria-label={title}/>; }',
    'export const deliberatelyLoose: any = <div/>;',
  ].join('\n'));
  const src = [
    'use ts "./panel.tsx" { panel, icon, deliberatelyLoose }',
    'jsx { const local = <main id="workspace" /> }',
    'let a: JSX.Element = panel',
    'let b: JSX.Element = icon("search")',
    'let c: JSX.Element = local',
    'let d: int = panel.props.id',
    'let e: int = b.key',
    'let f: str = local',
    'let dynamic: str = deliberatelyLoose',
  ].join('\n');
  const issues = checkFile(path.join(dir, 'main.krasl'), { source: src, mode: 'strict' });
  assert.deepEqual(issues.map((d) => [d.line, d.code]), [[6, 'type-mismatch'], [7, 'type-mismatch'], [8, 'type-mismatch']]);
});

test('the configured JSX runtime can supply an alternate element shape', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'krasl-custom-jsx-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'runtime.ts'), 'export namespace JSX { export interface Element { rendered: true } }');
  const source = [
    'let node: JSX.Element = jsx> <div />',
    'let ok: bool = node.rendered',
    'let wrong: str = node.rendered',
  ].join('\n');
  assert.deepEqual(checkFile(path.join(dir, 'main.krasl'), { source, jsxImportSource: './runtime.ts' })
    .map((d) => [d.line, d.code]), [[3, 'type-mismatch']]);
});

test('destructuring JSX props preserves spreads, annotations, and rest bindings', () => {
  const source = [
    'let attrs: {code: str, lang?: str, runnable?: bool, count: int} = {code: "x", count: 2}',
    'let node: JSX.Element = jsx { <code {...attrs} disabled title="Go" /> }',
    'let {props: {code, lang = "krasl", runnable, ...rest}} = node',
    'let {type: tag, props: {count}}: JSX.Element = jsx { <section {...attrs} /> }',
    'let disabled = rest.disabled',
    'let title = rest.title',
    'let wrong: int = code',
    'let wrongTitle: bool = title',
    'let unknownAttrs: any = {}',
    'let {props: {explicit, overwritten}} = jsx { <code overwritten="old" {...unknownAttrs} explicit={3} /> }',
    'let visible: bool = true',
    'let mixed: JSX.Element = jsx { visible ? <a href="/" /> : <button disabled /> }',
    'let {props: {href, disabled: maybeDisabled}} = mixed',
  ].join('\n');
  const a = analyze(source), inf = inferFor(a);
  for (const [name, type] of Object.entries({
    code: 'str', lang: 'str', runnable: 'bool?', rest: '{count: int, disabled: bool, title: str}',
    tag: '"section"', count: 'int', disabled: 'bool', title: 'str', explicit: 'int', overwritten: 'unknown',
    href: 'str?', maybeDisabled: 'bool?',
  })) {
    const binding = a.symbols.find((s) => s.name === name);
    assert.ok(binding, name);
    assert.equal(show(inf.typeOfSym(binding)), type, name);
  }
  assert.deepEqual(checkSource(source, { mode: 'strict' }).map((d) => [d.line, d.code]), [[7, 'type-mismatch'], [8, 'type-mismatch']]);
});

test('embedded and imported JSX destructuring resolves aliases and rest without React declarations', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'krasl-jsx-bindings-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'view.tsx'), [
    'const node = <button title="save" disabled />;',
    'export const {props: {title: caption, ...flags}} = node;',
    'export const {title: dynamic}: any = node.props;',
  ].join('\n'));
  const source = [
    'use ts "./view.tsx" { caption, flags, dynamic }',
    'tsx { const item = <button title="load" disabled />; const {title, ...options} = item.props; }',
    'let a: str = caption',
    'let b: bool = flags.disabled',
    'let c: str = title',
    'let d: bool = options.disabled',
    'let e: int = caption',
    'let f: int = options.disabled',
    'let g: int = dynamic',
  ].join('\n');
  const issues = checkFile(path.join(dir, 'main.krasl'), { source, mode: 'strict' });
  assert.deepEqual(issues.map((d) => [d.line, d.code]), [[7, 'type-mismatch'], [8, 'type-mismatch']]);
});

test('type syntax parses to a type AST', () => {
  const t = parseTypeText('{readonly id: int, name?: str, [k: str]: any} | fn[T](x: T, ...rest: T[]) -> T?');
  assert.ok(t?.type === 'TUnion');
  const obj = t.types[0];
  assert.ok(obj.type === 'TObject');
  assert.deepEqual(obj.members.map((m) => m.kind), ['prop', 'prop', 'index']);
  const fn = t.types[1];
  assert.ok(fn.type === 'TFn');
  assert.equal(fn.ret?.type, 'TOptional');
  assert.equal(parseTypeText('T extends list[infer E] ? E : never')?.type, 'TCond');
  assert.equal(parseTypeText('{[K in keyof T]?: T[K]}')?.type, 'TMapped');
  assert.equal(parseTypeText('[int, str]')?.type, 'TTuple');
  assert.equal(parseTypeText('[int]')?.type, 'TArray');
});

test('annotations are checked: let, var, params, returns, fields', () => {
  assert.deepEqual(problems('let n: int = "a"'), ['type-mismatch:"a"']);
  assert.deepEqual(problems('var s: str = "a"\ns = 5'), ['type-mismatch:5']);
  assert.deepEqual(problems('fn f(x: num) -> num => x\nf("a")'), ['arg-type:"a"']);
  assert.deepEqual(problems('fn f() -> str { 1 }'), ['type-mismatch:1']);
  assert.deepEqual(problems('fn f(x: int) -> str {\n  if x > 0 { return "a" }\n}'), ['missing-return:i']);
  assert.deepEqual(problems('class P {\n  x: int = "no"\n}'), ['type-mismatch:"no"']);
  assert.deepEqual(problems('fn f(n: int = "x") => n'), ['type-mismatch:"x"']);
  // int widens to float and num; float does not narrow to int
  assert.deepEqual(problems('let a: float = 1\nlet b: num = 2\nlet c: int = 1.5'), ['type-mismatch:1.5']);
  // `-> nil` functions do not return their last expression (like TypeScript's void)
  assert.deepEqual(problems('fn log(s: str) -> nil { print(s); len(s) }'), []);
});

test('object types: missing, excess, optional and readonly properties', () => {
  const pre = 'type Point = {x: num, y: num, label?: str}\n';
  assert.deepEqual(problems(pre + 'let p: Point = {x: 1}'), ['type-mismatch:{x: 1}']);
  assert.deepEqual(problems(pre + 'let p: Point = {x: 1, y: 2, z: 3}'), ['excess-property:z']);
  assert.deepEqual(problems(pre + 'let p: Point = {x: 1, y: 2}\nprint(p.label, p.x)'), []);
  assert.deepEqual(problems(pre + 'let p: Point = {x: 1, y: 2}\nprint(p.nope)'), ['unknown-member:nope']);
  assert.deepEqual(problems('let p: {readonly id: int} = {id: 1}\np.id = 2'), ['readonly:p.id']);
  const msg = checkSource(pre + 'let p: Point = {x: 1, y: "2"}')[0].message;
  assert.match(msg, /types of property 'y' are incompatible: 'str' is not assignable to 'num'/);
});

test('interfaces: extends, methods, index signatures, implements', () => {
  const pre = 'interface Named { name: str }\ninterface Pet extends Named {\n  age: int\n  speak() -> str\n}\n';
  assert.deepEqual(problems(pre + 'let p: Pet = {name: "Rex", age: 3, speak: fn() => "woof"}\nprint(p.speak().upper())'), []);
  assert.deepEqual(problems(pre + 'let p: Pet = {name: "Rex", speak: fn() => "woof"}'), ['type-mismatch:{name: "Rex", speak: fn() => "woof"}']);
  assert.deepEqual(problems(pre + 'class Dog implements Pet {\n  init(self.name: str, self.age: int) {}\n  fn speak() -> str => "woof"\n}'), []);
  assert.deepEqual(problems(pre + 'class Cat implements Pet {\n  init(self.name: str) {}\n}'), ['implements:Pet']);
  assert.deepEqual(problems('interface Bag { [key: str]: int }\nlet b: Bag = {a: 1, b: "2"}'), ['type-mismatch:{a: 1, b: "2"}']);
  assert.equal(typeOf(pre + 'let p: Pet = nil', 'p'), 'Pet');
});

test('unions, literal types and tuples', () => {
  assert.deepEqual(problems('type Dir = "up" | "down"\nlet d: Dir = "up"\nlet e: Dir = "left"'), ['type-mismatch:"left"']);
  assert.deepEqual(problems('let x: int | str = 1\nlet y: int | str = nil'), ['type-mismatch:nil']);
  assert.deepEqual(problems('let t: [int, str] = [1, "a"]\nlet u: [int, str] = [1, 2]\nprint(t[2])'), ['type-mismatch:[1, 2]', 'tuple-index:2']);
  assert.equal(typeOf('let t: [int, str] = [1, "a"]\nlet s = t[1]', 's'), 'str');
});

test('generic functions: inference, constraints and defaults', () => {
  const pre = 'fn first[T](xs: list[T]) -> T? => xs[0]\n';
  assert.equal(typeOf(pre + 'let a = first([1, 2])', 'a'), 'int?');
  assert.equal(typeOf(pre + 'let b = first(["x"])', 'b'), 'str?');
  assert.deepEqual(problems(pre + 'let c: int = first(["x"]) ?? 0'), ['type-mismatch:first(["x"]) ?? 0']);
  // an argument outside the constraint is checked against the constraint (as TypeScript does)
  assert.deepEqual(problems('fn big[T: num](x: T) -> T => x\nbig(1)\nbig("a")'), ['arg-type:"a"']);
  assert.equal(typeOf('fn id[T](x: T) -> T => x\nlet s = id("a")', 's'), 'str');
  // primitives fit object types through their apparent type (a str has `length`)
  assert.deepEqual(problems('fn longest[T: {length: int}](a: T, b: T) -> T => a\nlongest("ab", "c")\nlongest([1], [2])\nlongest(1, 2)'), ['arg-type:1', 'arg-type:2']);
  // the parameter types of a lambda come from the generic callee
  assert.equal(typeOf('fn apply[T, U](x: T, f: fn(T) -> U) -> U => f(x)\nlet r = apply(2, n => n * 1.5)', 'r'), 'float');
});

test('generic classes and type aliases', () => {
  const box = 'class Box[T] {\n  value: T\n  init(self.value: T) {}\n  fn get() -> T => self.value\n  fn map[U](f: fn(T) -> U) -> Box[U] => Box(f(self.value))\n}\n';
  assert.equal(typeOf(box + 'let b = Box(3)', 'b'), 'Box[int]');
  assert.equal(typeOf(box + 'let v = Box(3).get()', 'v'), 'int');
  assert.equal(typeOf(box + 'let m = Box(3).map(x => "n{x}")', 'm'), 'Box[str]');
  assert.deepEqual(problems(box + 'let s: str = Box(3).get()'), ['type-mismatch:Box(3).get()']);
  assert.deepEqual(problems(box + 'let b: Box[str] = Box(1)'), ['type-mismatch:Box(1)']);
  assert.deepEqual(problems('type Pair[A, B = A] = [A, B]\nlet p: Pair[int] = [1, 2]\nlet q: Pair[int, str] = [1, 2]'), ['type-mismatch:[1, 2]']);
  assert.deepEqual(problems('class N[T: num] {}\nlet n: N[str] = nil'), ['constraint:N[str]', 'type-mismatch:nil']);
});

test('recursive types', () => {
  const src = 'interface Node {\n  value: int\n  next: Node?\n}\nlet n: Node = {value: 1, next: {value: 2, next: nil}}\nlet bad: Node = {value: 1, next: {value: "x", next: nil}}';
  assert.deepEqual(problems(src), ['type-mismatch:{value: 1, next: {value: "x", next: nil}}']);
  assert.equal(typeOf('type Tree = {v: int, kids: list[Tree]}\nlet t: Tree = nil\nlet k = t.kids[0].kids', 'k'), 'list[Tree]');
});

test('utility types, keyof, typeof, indexed access, conditional and mapped types', () => {
  const pre = 'type User = {id: int, name: str, email?: str}\n';
  assert.equal(typeOf(pre + 'let u: Partial[User] = {}', 'u'), 'Partial[User]');
  assert.deepEqual(problems(pre + 'let u: Partial[User] = {}\nlet r: Required[User] = {id: 1, name: "a"}'), ['type-mismatch:{id: 1, name: "a"}']);
  assert.deepEqual(problems(pre + 'let p: Pick[User, "id"] = {id: 1}\nlet o: Omit[User, "email"] = {id: 1, name: "a", email: "x"}'), ['excess-property:email']);
  assert.deepEqual(problems(pre + 'let k: keyof User = "name"\nlet j: keyof User = "age"'), ['type-mismatch:"age"']);
  assert.deepEqual(problems(pre + 'let n: User["id"] = "x"'), ['type-mismatch:"x"']);
  assert.deepEqual(problems('let origin = {x: 0, y: 0}\nlet p: typeof origin = {x: 1, y: "2"}'), ['type-mismatch:{x: 1, y: "2"}']);
  assert.deepEqual(problems('type Elem[T] = T extends list[infer E] ? E : T\nlet a: Elem[list[int]] = 1\nlet b: Elem[str] = 1'), ['type-mismatch:1']);
  assert.deepEqual(problems('type Opt[T] = {[K in keyof T]?: T[K]}\nlet o: Opt[{a: int, b: str}] = {a: 1}\nlet p: Opt[{a: int}] = {a: "x"}'), ['type-mismatch:{a: "x"}']);
  assert.deepEqual(problems('fn f(a: int, b: str) -> bool => true\nlet r: ReturnType[typeof f] = true\nlet p: Parameters[typeof f] = [1, 2]'), ['type-mismatch:[1, 2]']);
  assert.deepEqual(problems('let e: Exclude["a" | "b" | "c", "a"] = "a"'), ['type-mismatch:"a"']);
});

test('narrowing: nil checks, is, discriminants, early returns, and / or', () => {
  // without narrowing, members of an optional value are possibly nil
  assert.deepEqual(problems('fn f(s: str?) -> int => s.length'), ['possibly-nil:s']);
  assert.deepEqual(problems('fn f(s: str?) -> int {\n  if s == nil { return 0 }\n  s.length\n}'), []);
  assert.deepEqual(problems('fn f(s: str?) -> int => s != nil ? s.length : 0'), []);
  assert.deepEqual(problems('fn f(s: str?) -> bool => s != nil and s.length > 2'), []);
  assert.deepEqual(problems('fn f(s: str?) -> int {\n  if s { s.length } else { 0 }\n}'), []);
  assert.deepEqual(problems('fn f(x: int | str) -> str {\n  if x is int { "{x + 1}" } else { x.upper() }\n}'), []);
  const shape = 'type Shape = {kind: "circle", r: num} | {kind: "square", side: num}\n';
  assert.deepEqual(problems(shape + 'fn area(s: Shape) -> num {\n  if s.kind == "circle" { s.r * s.r } else { s.side * s.side }\n}'), []);
  assert.deepEqual(problems(shape + 'fn area(s: Shape) -> num => s.r'), ['unknown-member:r']);
  // `if x == nil { x = ... }` leaves x non-nil
  assert.deepEqual(problems('var cache: list[int]? = nil\nfn get() -> list[int] {\n  if cache == nil { cache = [1] }\n  cache\n}'), []);
  // the type a name has at a position
  const src = 'fn f(x: int | str | nil) {\n  if x == nil { return }\n  if x is str { print(x) }\n}';
  const a = analyze(src);
  const inf = inferFor(a);
  assert.equal(show(inf.identType('x', src.lastIndexOf('print(x)') + 6)), 'str');
});

test('operators, comparisons and assertions', () => {
  assert.deepEqual(problems('let a = "x" - 1\nlet b = [1] * [2]'), ['operator:"x" - 1', 'operator:[1] * [2]']);
  assert.deepEqual(problems('let ok = "ab" * 3\nlet ok2 = [0] * 4\nlet ok3 = "a" + 1'), []);
  assert.deepEqual(problems('let s: str = "a"\nprint(s == 1)'), ['no-overlap:s == 1']);
  assert.deepEqual(problems('let n = 5 as str'), ['bad-cast:5 as str']);
  assert.deepEqual(problems('let n = 5 as num\nlet a = "x" as any as int'), []);
  assert.deepEqual(problems('let p = {x: 1} satisfies {x: int}\nlet q = {x: "a"} satisfies {x: int}'), ['satisfies:{x: "a"} satisfies {x: int}']);
  assert.deepEqual(problems('fn f(s: str?) -> int => s!.length'), []);
  // `as const`: literal types, readonly tuples and properties
  assert.equal(typeOf('let dirs = ["up", "down"] as const', 'dirs'), 'readonly ["up", "down"]');
  assert.deepEqual(problems('let c = {port: 80} as const\nc.port = 81\nlet d: list[str] = ["a"] as const'), ['readonly:c.port', 'type-mismatch:["a"] as const']);
});

test('type names: unknown names, arity, values used as types and types used as values', () => {
  assert.deepEqual(problems('let p: Pointt = nil'), ['unknown-type:Pointt']);
  assert.equal(checkSource('let p: Pointt = nil')[0].severity, 'warning');
  assert.equal(checkSource('let p: Pointt = nil', { mode: 'strict' })[0].severity, 'error');
  assert.deepEqual(problems('let n: int[str] = 1'), ['type-args:int[str]']);
  assert.deepEqual(problems('let x = 1\nlet y: x = 1'), ['value-as-type:x']);
  assert.deepEqual(problems('type T = int\nprint(T)'), ['type-as-value:T']);
  // a variable named `list` does not hide the `list` type
  assert.deepEqual(problems('let list = [1]\nlet xs: list[int] = list'), []);
  // JavaScript types come from the catalog
  assert.deepEqual(problems('let m: Map[str, int] = new Map()\nlet d: Date = new Date()\nlet s: str = Date()'), []);
  // JavaScript classes need `new` (`Map()` throws at runtime)
  assert.deepEqual(problems('let m = Map()'), ['needs-new:Map']);
});

test('basic mode stays quiet on dynamic code', () => {
  const src = [
    'use py numpy as np',
    'let a = np.array([1, 2, 3])',
    'print(a.mean(), a.nope)',
    'let data = json.parse(readfile("x.json"))',
    'print(data.anything.goes)',
    'var acc = nil',
    'acc = 5',
    'fn untyped(x, y = 2) => x.whatever(y)',
    'untyped(1)',
  ].join('\n');
  assert.deepEqual(problems(src), []);
});

test('imports: types flow between files; type-only imports are required for types', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'krasl-types-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'shapes.krasl'), 'export type Point = {x: num, y: num}\nexport interface Named { name: str }\nexport fn dist(p: Point) -> num => sqrt(p.x * p.x + p.y * p.y)\n');
  fs.writeFileSync(path.join(dir, 'main.krasl'), 'use "./shapes" { type Point, dist, Named }\nlet p: Point = {x: 3, y: "4"}\nprint(dist({x: 1}))\n');
  const got = checkFile(path.join(dir, 'main.krasl')).map((d) => `${d.code}@${d.line}`);
  assert.deepEqual(got, ['type-import@1', 'type-mismatch@2', 'arg-type@3']);
  fs.writeFileSync(path.join(dir, 'widgets.krasl'), [
    'namespace Box { export enum Mode { View = "view", Edit = "edit" } }',
    'export { Box as Widget }',
  ].join('\n'));
  const source = [
    'use "./widgets" { Widget }',
    'use "./widgets" as widgets',
    'let good: Widget.Mode = Widget.Mode.View',
    'let alsoGood: widgets.Widget.Mode.Edit = widgets.Widget.Mode.Edit',
    'let invalid: Widget.Mode = "other"',
  ].join('\n');
  assert.deepEqual(checkFile(path.join(dir, 'main.krasl'), { source, mode: 'strict' }).map((d) => [d.line, d.code]),
    [[5, 'type-mismatch']]);
});
