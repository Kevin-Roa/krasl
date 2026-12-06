# Type system

Krasl has an optional, gradual type system modelled on TypeScript's. You add types where they help, and the checker infers the rest. Types are checked by `krasl check`, by the VS Code extension as you type, and by the MCP server's `krasl_check` tool. The compiler erases them, so they cost nothing at runtime and never change what a program does.

```krasl
type Shape = {kind: "circle", r: num} | {kind: "square", side: num}

interface Named {
  name: str
  nick?: str
}

fn area(s: Shape) -> num {
  if s.kind == "circle" { pi * s.r ** 2 } else { s.side ** 2 }   # `s` is narrowed in each branch
}

fn first[T](xs: list[T]) -> T? => xs[0]

let n = first([3, 1, 2])          # inferred: int?
let who: Named = {name: "Ada"}
print(area({kind: "square", side: 2}), n ?? 0, who.name.upper())
```

Code without annotations is still checked through inference: `let xs = [1, 2]` is a `list[int]`, and calling `xs.nope()` is an error. Anything dynamic (values from Python, R, Lua or JavaScript, parsed JSON, unannotated parameters) is `any`, so the checker never guesses about it.

## Checking

| where | how |
|---|---|
| command line | `krasl check app.krasl` checks syntax and types. It prints `file:line:col` diagnostics and exits with code 1 on errors. Pass several files at once. `--strict` turns on strict mode and `--no-types` checks only syntax. |
| config | `typeCheck: 'off' \| 'basic' \| 'strict'` in [`krasl.config.*`](configuration.md) sets the mode `krasl check` uses. |
| VS Code | the `krasl.typeCheck` setting (`off`, `basic`, `strict`). Errors appear as you type. |
| AI agents | the MCP tool `krasl_check` type-checks, with an optional `type_check` mode. |
| JavaScript | `checkSource(src, { mode })` from `@krasl/krasl/types`, or `checkFile(path)` from `@krasl/krasl/types/node`, which also reads the files a program imports. |

**`basic`** (the default) reports what is certainly wrong. These are errors: a value that doesn't match its declared type, wrong arguments, missing or unknown properties on declared types, impossible operators, and so on. An unknown type name is a warning, because annotations were unchecked in earlier Krasl versions and may name types the checker can't see.

**`strict`** adds the checks that need more care in dynamic code:

- members of possibly-`nil` values anywhere (basic mode reports this only for values declared optional, `x: T?`)
- unknown members of inferred strings, lists and numbers
- undeclared names
- `num` (an int or a float) assigned to `int` or `float`
- function parameters compared contravariantly
- unknown type names reported as errors

| code | meaning |
|---|---|
| `type-mismatch` | a value is not assignable to the declared type (`let`, `var`, field, default value, return) |
| `arg-type` / `arg-count` | an argument does not match its parameter / the number of arguments is wrong |
| `unknown-member` / `excess-property` | a property that does not exist / an object literal with a property its type does not have |
| `possibly-nil` / `unknown-value` | a member of a value that may be `nil` / of a value of type `unknown` |
| `missing-return` | a function can end without returning its declared type |
| `readonly` | assignment to a `readonly` property or list |
| `operator` / `no-overlap` | an operator applied to types it does not support / a comparison that is always false |
| `not-callable` / `needs-new` | calling something that is not a function / a JavaScript class called without `new` |
| `bad-cast` / `satisfies` | an `as` assertion between unrelated types / a value that does not satisfy its `satisfies` type |
| `implements` | a class missing members of an interface it declares |
| `constraint` / `type-args` | a type argument outside its constraint / the wrong number of type arguments |
| `unknown-type` / `value-as-type` / `type-as-value` | a type name that does not exist / a value used as a type / a type used as a value |
| `type-import` | a type imported without `type` (see [Modules](#modules)) |
| `tuple-index` | an index past the end of a tuple |

## Annotations

Annotations go after a name with `:`, and return types after the parameters with `->` (`:` works too):

```krasl
let count: int = 0
var names: list[str] = []
fn scale(xs: list[num], k: num = 2, ...rest: num) -> list[num] => xs.map(x => x * k)
let double = (x: int) -> int => x * 2          # arrow function with a return type
let parse = fn(s: str) -> int { int(s) }

class Account {
  owner: str
  balance: num = 0
  init(self.owner: str) {}
  fn deposit(amount: num) -> num { self.balance += amount; self.balance }
  get label -> str => "{self.owner}: {self.balance}"
}
```

A parameter with a default value and no annotation takes the default's type (`k = 2` accepts any number). Unannotated parameters are `any`, except in lambdas passed to a typed parameter or method (`xs.map(x => ...)`, or `apply(2, n => n * 2)` with `apply(x: T, f: fn(T) -> U)`), where they take the parameter's type.

A function declared `-> nil` returns nothing useful: its last expression is not checked against `nil`, like TypeScript's `void`.

## Built-in types

| type | values |
|---|---|
| `int`, `float`, `num` | numbers: `num` is either. An `int` is accepted where a `float` or `num` is expected. `number` also works. |
| `str`, `bool`, `nil`, `bigint`, `range` | strings, booleans, `nil` (JS `null`/`undefined`), big integers (`1n`), ranges (`0..10`). `string` and `boolean` also work. |
| `any` | anything, unchecked in both directions |
| `unknown` | anything, but it must be narrowed before use (`if x is str { ... }`) |
| `never` | no value (an exhausted union, a function that always throws) |
| `list[T]`, `T[]`, `[T]` | lists. `readonly list[T]` cannot be modified. |
| `dict[V]`, `dict[K, V]` | dicts with `str` (or `K`) keys and `V` values |
| `set[T]` | sets |
| `[A, B]`, `tuple[A]` | tuples, optionally with names and a rest: `[x: num, y: num]`, `[str, ...int[]]` |
| `fn(A, B) -> R`, `(A) -> R` | functions; parameters can be named, optional and rest: `fn(x: int, y?: str, ...more: int[]) -> bool`. A bare `fn` is any function. |
| `{x: int, y?: str}` | object types (below) |
| `object`, `fn` | any dict / any function |

JavaScript's types come from TypeScript's own library declarations: `Date`, `Map[str, int]`, `Promise[T]`, `HTMLElement`, `RegExp`, `KeyboardEvent` and so on. Their members are checked and completed.

Literal types, unions, optional types and intersections work as in TypeScript:

```krasl
type Dir = "up" | "down" | "left" | "right"
type Id = int | str
let parent: Id? = nil                  # T? means T | nil
type Timestamped = {at: num} & {by: str}
```

## Object types and interfaces

Object types are structural: any value with the right properties fits, whether it's a dict, a class instance or an object from JavaScript.

```krasl
type Point = {x: num, y: num}

interface Shape {
  readonly id: int                    # cannot be assigned
  label?: str                         # optional (its type includes nil)
  area() -> num                       # a method (`fn area() -> num` also works)
  [key: str]: any                     # an index signature: other keys
}

interface Circle extends Shape {
  r: num
}
```

Assigning an object literal is checked both ways. Missing properties are errors, and so are properties the type doesn't have (excess property checks), which catches typos:

```krasl
type Point = {x: num, y: num}
let p: Point = {x: 1}              # error: property 'y' is missing
let q: Point = {x: 1, y: 2, z: 3}  # error: 'z' does not exist in type 'Point'
```

`type` and `interface` are only keywords at the start of a declaration, so `type(x)` and variables named `type` still work.

## Classes

A class name is also the type of its instances. A class can declare the interfaces it satisfies, and the checker verifies them:

```krasl
interface Pet {
  name: str
  speak() -> str
}

class Dog implements Pet {
  init(self.name: str) {}
  fn speak() -> str => "woof"
}

let pets: list[Pet] = [Dog("Rex"), {name: "Tom", speak: fn() => "meow"}]
```

## Generics

Type parameters go in brackets after the name. A constraint follows `:` (or `extends`) and a default follows `=`. Type arguments are written in brackets too, like `list[int]`:

```krasl
fn first[T](xs: list[T]) -> T? => xs[0]
fn longest[T: {length: int}](a: T, b: T) -> T => a.length >= b.length ? a : b

class Box[T] {
  value: T
  init(self.value: T) {}
  fn map[U](f: fn(T) -> U) -> Box[U] => Box(f(self.value))
}

type Pair[A, B = A] = [A, B]

let b = Box(3).map(n => "#{n}")    # Box[str]
let s = longest("abc", "de")       # str
let p: Pair[int] = [1, 2]
class IntBox extends Box[int] {}   # type arguments of a base class
```

Type arguments of calls are inferred from the arguments. Krasl has no syntax for explicit type arguments at a call (`f[int](x)` would be indexing), so annotate the result instead: `let xs: list[int] = []`. An argument that breaks a constraint is checked against the constraint itself (`longest(1, 2)` is an error).

## Type operators

```krasl
type User = {id: int, name: str, email?: str}

type Keys = keyof User                        # "id" | "name" | "email"
type Name = User["name"]                      # str
let origin = {x: 0, y: 0}
type Origin = typeof origin                   # {x: int, y: int}
type ElementOf[T] = T extends list[infer E] ? E : T
type Nullable[T] = {[K in keyof T]: T[K]?}    # a mapped type
type Mutable[T] = {-readonly [K in keyof T]-?: T[K]}
```

Conditional types distribute over unions when the checked type is a bare type parameter, as in TypeScript. Mapped types support the `?`, `-?`, `readonly` and `-readonly` modifiers and `as` key remapping.

Utility types:

| type | result |
|---|---|
| `Partial[T]` / `Required[T]` / `Readonly[T]` | every property optional / required / readonly |
| `Pick[T, K]` / `Omit[T, K]` | only / all but the properties named in `K` |
| `Record[K, V]` | an object with keys `K` and values `V` |
| `Exclude[T, U]` / `Extract[T, U]` | members of the union `T` not assignable / assignable to `U` |
| `NonNullable[T]` | `T` without `nil` |
| `ReturnType[F]` / `Parameters[F]` | a function type's result / parameters (as a tuple) |
| `InstanceType[C]` / `Awaited[T]` | instances of a class type / the value a `Promise` resolves to |

## Narrowing

Inside a condition, a value's type becomes more precise, as it does in TypeScript. Hover a name in VS Code to see its type at that point.

```krasl
fn describe(x: int | str | nil) -> str {
  if x == nil { return "nothing" }           # after this, x is int | str
  if x is str { return x.upper() }           # here x is str
  "number {x + 1}"                           # here x is int
}

type Shape = {kind: "circle", r: num} | {kind: "square", side: num}
fn area(s: Shape) -> num => s.kind == "circle" ? pi * s.r ** 2 : s.side ** 2

fn len_of(s: str?) -> int => s != nil and s.length > 0 ? s.length : 0

var cache: list[int]? = nil
fn get() -> list[int] {
  if cache == nil { cache = [1, 2, 3] }      # assigning in the branch narrows too
  cache
}
```

These narrow:

- `x == nil` and `x != nil`
- truthiness (`if x`, `not x`)
- `x is T` and `x is not T`, for a builtin type or a class
- `type(x) == "str"`
- comparison with a literal (`x == "a"`)
- discriminant properties (`s.kind == "circle"`)
- `"key" in x`
- an early `return`, `throw`, `break` or `continue`
- `and`, `or`, `??` and `?:`
- `if x == nil { x = ... }`

Narrowing to `never` lets you check that a `match` or `if` chain is exhaustive: `let done: never = s` errors if a case is left.

## Assertions

```krasl
let el = document.getElementById("app")!        # `!`: not nil
let n = value as int                            # trust me: treated as int
let dirs = ["up", "down"] as const              # readonly ["up", "down"]
let config = {port: 8080, host: "localhost"} satisfies {port: int, host: str}
```

`x as T` is an error when the two types don't overlap at all (`5 as str`). Go through `any` if you really mean it: `x as any as str`. `satisfies` checks a value against a type but keeps the value's own, more precise type. All of these are erased at runtime.

## Modules

Exported types are imported with the `type` modifier. A type has no runtime value, so a plain import of one would fail at runtime. The checker reports it (`type-import`) and offers a quick fix:

```krasl
# shapes.krasl
export type Point = {x: num, y: num}
export interface Named { name: str }
export fn dist(p: Point) -> num => sqrt(p.x ** 2 + p.y ** 2)

# main.krasl
use "./shapes" { type Point, type Named, dist }
use "./shapes" as shapes                         # or through the module: shapes.Point
let p: Point = {x: 3, y: 4}
```

Imports with only `type` names are removed from the output entirely. Types can be re-exported with `export { Point }`.

Types written in TypeScript files can be named the same way, `use ts "./types.ts" { type User }`. The checker doesn't read `.d.ts` or `.ts` declarations yet, so such types are `any`.

## Compared with TypeScript

The model is TypeScript's: structural typing, unions and intersections, literal types, generics with constraints and defaults, `keyof` / `typeof` / indexed access, conditional types with `infer`, mapped types, utility types, control-flow narrowing, `as` / `satisfies` / `!`, `readonly`, and `implements`. The differences:

- Generic arguments use brackets: `list[int]`, `Box[T]`, `fn first[T](...)`.
- Numbers come in three types: `int`, `float` and `num` (TypeScript has `number` only).
- `nil` covers both `null` and `undefined`, and `T?` means `T | nil`.
- There are no type arguments at call sites, and no enums, namespaces, overloads, decorators or declaration files.
- Values that come from other languages are `any`.
