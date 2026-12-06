// Type system tests (src/types): declared types, inference, generics, narrowing and the checks.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkSource, analyze, inferFor, show, assignable, parseTypeText } from '../src/types/index.js';
import { checkFile } from '../src/types/node.js';

/** `code:text` of every error and warning (text = the source the diagnostic covers). */
function problems(src, mode = 'basic') {
  return checkSource(src, { mode })
    .filter((d) => d.severity === 'error' || d.severity === 'warning')
    .map((d) => `${d.code}:${src.slice(d.start, d.end)}`);
}

/** The inferred type of the declaration `name`. */
function typeOf(src, name) {
  const a = analyze(src);
  const sym = a.symbols.find((s) => s.name === name);
  assert.ok(sym, `no symbol ${name}`);
  return show(inferFor(a).typeOfSym(sym));
}

test('type syntax parses to a type AST', () => {
  const t = parseTypeText('{readonly id: int, name?: str, [k: str]: any} | fn[T](x: T, ...rest: T[]) -> T?');
  assert.equal(t.type, 'TUnion');
  assert.equal(t.types[0].type, 'TObject');
  assert.deepEqual(t.types[0].members.map((m) => m.kind), ['prop', 'prop', 'index']);
  assert.equal(t.types[1].type, 'TFn');
  assert.equal(t.types[1].ret.type, 'TOptional');
  assert.equal(parseTypeText('T extends list[infer E] ? E : never').type, 'TCond');
  assert.equal(parseTypeText('{[K in keyof T]?: T[K]}').type, 'TMapped');
  assert.equal(parseTypeText('[int, str]').type, 'TTuple');
  assert.equal(parseTypeText('[int]').type, 'TArray');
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

test('imports: types flow between files; type-only imports are required for types', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'krasl-types-'));
  fs.writeFileSync(path.join(dir, 'shapes.krasl'), 'export type Point = {x: num, y: num}\nexport interface Named { name: str }\nexport fn dist(p: Point) -> num => sqrt(p.x * p.x + p.y * p.y)\n');
  fs.writeFileSync(path.join(dir, 'main.krasl'), 'use "./shapes" { type Point, dist, Named }\nlet p: Point = {x: 3, y: "4"}\nprint(dist({x: 1}))\n');
  const got = checkFile(path.join(dir, 'main.krasl')).map((d) => `${d.code}@${d.line}`);
  assert.deepEqual(got, ['type-import@1', 'type-mismatch@2', 'arg-type@3']);
});
