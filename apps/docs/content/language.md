# Krasl language reference

Krasl compiles to JavaScript ES modules, so its values are JS values. The syntax is its own: expression-oriented, newline-terminated, with braces for blocks. Files use the `.krasl` extension (`.kr` also works).

## Lexical basics

```krasl
# line comment
#[ block comment #[ nests ]# ]#
let a = 1; let b = 2      # `;` separates statements on one line
let long = 1 +
  2                       # a trailing operator continues the line
let chained = [3, 1, 2]
  |> sorted               # a leading |> . ?. and/or && || ?? continues the line
  |> .reverse()
```

Inside `()`, `[]` and dict braces, newlines are ignored.

### Literals

| kind | examples |
|---|---|
| numbers | `42`, `3.14`, `1_000_000`, `0xff`, `0b1010`, `1e-9` |
| big integers | `123456789012345678901234567890n` |
| strings | `"interpolated {expr}"`, `'no interpolation'`, `` `raw, no escapes` `` |
| multi-line strings | `"""..."""` and `'''...'''` (common indentation is removed) |
| tagged multi-line strings | `"""sql` or `'''css` and a newline: the tag names the body's language for highlighting |
| booleans / nil | `true`, `false`, `nil` |
| lists | `[1, 2, ...rest]` |
| dicts | `{name: "Ada", "key with space": 1, [computed]: 2, shorthand, ...other}` |
| ranges | `0..10` (exclusive), `0..=10` (inclusive), `(0..100).step(5)` |

String interpolation accepts any expression, plus an optional format spec in Python's mini-language (`[[fill]align][sign][#][0][width][,|_][.precision][type]`): `"{price:.2f}"`, `"{total:,}"`, `"{ratio:.1%}"`, `"{n:>8}"`, `"{name:*^10}"`, `"{delta:+.3f}"`, `"{n:08.2f}"`, `"{n:#x}"`, `"{n:b}"`, `"{big:.2e}"`. Write `\{` for a literal brace.

### Multi-line strings

When a triple-quoted string starts with a newline, its common indentation is removed, and so is the line holding the closing quotes if it's blank. `"""` interpolates like `"`, and `'''` is raw like `'`:

```krasl
let name = "Ada"
let letter = """
  Dear {name},
    thanks for the notes.
  """
print(letter)    # "Dear Ada,\n  thanks for the notes."
```

### Language-tagged strings

Put a language name right after the opening quotes, like a Markdown code fence, and editors highlight the body in that language. The tag is only a hint. The string's value is exactly what it would be without it.

```krasl
let user_id = 42
let query = """sql
  SELECT name
    FROM users
   WHERE id = {user_id}
  """
let style = '''css
  .card { padding: 4px; }
  .card:hover { color: tomato; }
  '''
```

- The tag matches `[A-Za-z][A-Za-z0-9_+#.-]*`, so `c++` and `c#` work. Only spaces or tabs may follow it before the newline. `"""Hello world"""` is an ordinary string.
- The tag line is removed, and the body is dedented like any other triple-quoted string.
- `"""` bodies still interpolate `{expr}` (write `\{` for a literal brace). `'''` bodies don't, so prefer `'''css`, `'''json` or `'''js` for languages full of braces.
- Nothing is parsed, checked or escaped for you. With untrusted values, build SQL with your driver's query parameters rather than interpolation.
- The compiler records the tag as `lang` on the string token and AST node, for tools. The [VS Code extension](editor.md) and this site highlight the body with that language's grammar.

Compatibility note: a triple-quoted string whose first line is a single word, such as `"""Hello` followed by a newline, now reads that word as a tag. Move the word to the next line if it is meant as text.

## Language plugin embeds

Put the tag before the quotes to compile the body with a registered language plugin. The opening quotes are followed by a newline, and the matching closing quotes go on their own line. Both `'''` and `"""` delimiters preserve the body's indentation and pass the text to the plugin without Krasl interpolation.

```krasl
let settings = json'''
  { "title": "Hello", "count": 3 }
'''
print(settings.title)
```

| Tags | Packages and result |
| --- | --- |
| `json`, `yaml` or `yml`, `toml` | `@krasl/lang-json`, `@krasl/lang-yaml`, `@krasl/lang-toml` return data values. |
| `css`, `scss` | `@krasl/lang-css` returns validated stylesheet text. `@krasl/lang-scss` returns compiled CSS. |
| `html`, `svg` | `@krasl/lang-html`, `@krasl/lang-svg` return validated markup text. |
| `md` or `markdown`, `mdx` | `@krasl/lang-md` renders CommonMark as HTML with raw HTML escaped. `@krasl/lang-mdx` returns a component compiled from trusted MDX. |

SCSS and MDX compile in Node and in Node-hosted bundlers. The remaining plugins also support the in-browser compiler. JSX and TSX keep their existing syntax and are included by the standard compiler through `@krasl/lang-jsx` and `@krasl/lang-tsx`.

See [configuration](configuration.md#embedded-language-plugins) for installation and registration.

## Bindings

```krasl
let x = 1          # immutable binding (the compiler rejects reassignment)
var y = 2          # mutable
y += 1             # also -= *= /= %= **= //= ??=
let [a, b, ...rest] = [1, 2, 3, 4]
let {name, age = 30, address: {city}} = person
var p = 1
var q = 2
[p, q] = [q, p]    # destructuring assignment (swap)
let n: int = 5     # an optional type annotation
```

Type annotations are optional. `krasl check` and the editor check them, and the compiler erases them. See the [Type system](types.md) for types, `type` and `interface` declarations, generics and narrowing.

## Operators

| precedence (low → high) | operators |
|---|---|
| pipe | `x \|> f`, `x \|> f(a)`, `x \|> f(a, _)`, `x \|> .method()` |
| conditional | `cond ? a : b` |
| nil-coalescing | `??` |
| logical | `or` / `\|\|`, `and` / `&&`, `not` |
| comparison | `==` `!=` (structural), `===` `!==` (identity), `<` `>` `<=` `>=`, `in`, `not in`, `is`, `is not` |
| type assertion | `x as T`, `x satisfies T` (checked, then erased; see [Type system](types.md#assertions)) |
| bitwise | `\|` `^` `&` |
| range | `..` `..=` |
| additive | `+` `-` |
| multiplicative | `*` `/` `//` (floor division) `%` |
| unary | `-` `+` `!` `~` `await` |
| power | `**` (right-associative) |
| postfix | calls `f(x)`, members `a.b`, `a?.b`, index `a[i]`, `a?.[i]`, slices `a[1:3]`, `a[::-1]`, non-nil assertion `x!` |

- `==` compares structurally: `[1, [2]] == [1, [2]]` is `true`. Values from foreign languages are compared by their own language.
- `+` adds numbers, concatenates strings and lists, and merges dicts. `"ab" * 3` and `[0] * 4` repeat.
- Arithmetic on Python, R or Lua objects runs in that language, so `np_array * 2` is evaluated by NumPy.
- Krasl classes can overload operators with `__add__`, `__sub__`, `__mul__`, `__div__`, `__mod__`, `__pow__`, `__neg__` and `__eq__`.
- Negative indexes count from the end (`xs[-1]`). Slices follow Python rules.
- `x in c` works on lists, strings, dicts (keys), sets, maps, ranges and foreign containers.
- `x is T` tests a type: `str`, `num`, `int`, `float`, `bool`, `list`, `dict`, `set`, `fn`, `nil`, any class, or a Python class. The type checker narrows `x` after it.
- Pipes put the left value in as the first argument, or where `_` stands: `data |> filter(_, x => x > 0)`.

## Functions

```krasl
fn add(a, b) => a + b                     # expression body
fn greet(name = "world", ...others) {     # defaults and rest parameters
  print("hi {name}")
  "greeted {1 + len(others)}"             # the last expression is the return value
}
let sq = x => x * x                       # lambdas
let add3 = (a, b, c) => a + b + c
let f = fn(x) { let y = x * 2; y + 1 }    # anonymous fn with a block
greet(name="Ada")                         # named arguments work for every Krasl function
async fn load(url) { await fetch(url) }   # async functions; top-level await is allowed
fn countdown(n) { var i = n; while i > 0 { yield i; i -= 1 } }
```

Named functions are hoisted within their scope. Every function gives back its last expression implicitly, and `if`, `match` and `do { }` are expressions, so this works everywhere:

```krasl
let sign = if x > 0 { "+" } elif x < 0 { "-" } else { "0" }
let area = do { let r = 2; pi * r * r }
```

### Foreign function bodies

A function's body can be written in another language. Its parameters arrive as local variables:

```krasl
fn mean(xs) py { return sum(xs) / len(xs) }
fn sd(xs) r { sd(xs) }                     # R: the last value is returned
fn clamp(x, lo, hi) lua { return math.max(lo, math.min(hi, x)) }
fn now() js { return Date.now() }
fn dot(a: number[], b: number[]) ts { return a.reduce((s, x, i) => s + x * b[i], 0) }
```

### defer

`defer` runs code when the enclosing function exits, whether it returns or throws. Deferred blocks run in reverse order:

```krasl
fn process(path) {
  let f = open(path)
  defer { f.close() }
  parse(f)
}
```

## Control flow

```krasl
if a { } elif b { } else { }
while cond { }
loop { if done() { break } }          # infinite loop
for x in xs { }                       # lists, strings, ranges, sets, maps, generators, foreign iterables
for i, x in xs { }                    # index + value for lists, key + value for dicts and maps
for [k, v] in pairs { }               # destructuring
for i in 0..n { }                     # compiled to a plain counting loop
break; continue
```

Conditions don't need parentheses.

### Comprehensions

```krasl
let squares = [x * x for x in 1..=10 if x % 2 == 0]
let pairs = [[i, j] for i in 0..3 for j in 0..3 if i != j]
let index = {name: i for i, name in names}
```

### Pattern matching

```krasl
let msg = match value {
  nil                 => "nothing"
  0 | 1               => "zero or one"
  n: int if n < 0     => "negative {n}"        # type pattern + guard
  2..=9               => "small"
  s: str              => "string {s}"
  []                  => "empty list"
  [only]              => "one element: {only}"
  [first, ...rest]    => "starts with {first}"
  {kind: "circle", r} => "circle of radius {r}"  # dict pattern (extra keys allowed)
  Point{x, y}         => "a Point at {x},{y}"    # class pattern
  Color.Red           => "red"                    # match against a value
  _                   => "something else"
}
```

When no arm matches in expression position, it throws. As a statement, `match` simply does nothing.

## Errors

```krasl
try {
  risky()
} catch e {
  print(e.message)
  if e.lang == "py" and e.type == "KeyError" { ... }   # errors from other languages keep their type
} finally {
  cleanup()
}
throw "something went wrong"        # strings become Error objects
throw MyError("details")            # or throw any Error subclass
```

## Classes

```krasl
class Animal {
  sound = "..."                       # instance field with a default
  static count = 0                    # static field
  init(self.name, self.age = 1) {     # `self.x` parameters assign the field directly
    Animal.count += 1
  }
  fn speak() => "{self.name} says {self.sound}"
  get label => self.name.upper()      # getter
  set label(v) { self.name = v }      # setter
  static fn create(name) => Animal(name)
}

class Dog extends Animal {
  sound = "woof"
  fn speak() => super.speak() + "!"
}

let d = Dog("Rex")                    # no `new` needed (it still works for JS classes)
d is Animal                           # true
```

`fn` is optional before a method name. Methods implicitly return their last expression. Classes can extend JavaScript classes, including `Error`, and the result of a call (`extends Mixin(Base)`). Brackets after the base class are its type arguments (`extends Box[int]`), so index a value inside parentheses: `extends (bases[0])`.

## Modules

```krasl
use "./geometry" { area, Point }       # another .krasl file (the extension is optional)
use "./geometry" as geo
use "./geometry" { type Shape, area }  # a type-only import (erased at runtime)
use js "lodash" as _                   # npm package (from esm.sh in browsers)
use js "node:fs" { readFileSync }
use ts "./types.ts" { parse }
use py numpy as np                     # Python package
use py os.path { join, exists }
use py "./helpers.py" as helpers       # Python file
use r ggplot2                          # R package (attached, like library())
use r "./model.R" as model             # R script, sourced into its own environment
use lua "./util.lua" as util           # Lua file
use lua "inspect"                      # Lua module on package.path / lua_modules

export let version = "1.0"
export fn helper() { }
export class Thing { }
export { a, b as c }
```

A JS/TS/Krasl `use` must sit at the top level. Python, R and Lua imports can appear anywhere.

## Standard library (prelude)

These are always available and are only imported when used:

- **I/O:** `print(...args, sep=" ", end="\n")`, `eprint`, `input(prompt)`, `readfile(path)`, `writefile(path, s)`, `args`, `env`, `exit(code)`
- **Conversion and types:** `str`, `num`, `int(x, base)`, `float`, `bool` (Python-style truthiness), `list`, `dict`, `set`, `type(x)`, `repr(x)`, `tojs(x)` (deep-converts foreign data to plain Krasl data), `json.parse`, `json.stringify(x, indent)`
- **Sequences:** `len`, `range(a, b, step)`, `map`, `filter`, `reduce`, `sum`, `min`, `max` (both accept `key=`), `sorted(xs, key, reverse=true)`, `sort_by`, `reversed`, `zip`, `enumerate`, `any`, `all`, `first`, `last`, `count`, `unique`, `flatten`, `chunk`, `group_by`, `keys`, `values`, `entries`/`items`, `join`, `split`, `chars`, `copy`, `deepcopy`
- **Math:** `abs`, `round(x, digits)`, `floor`, `ceil`, `sqrt`, `pow`, `log(x, base)`, `exp`, `sin`, `cos`, `tan`, `atan2`, `divmod`, `clamp`, `lerp`, `pi`, `inf`, `nan`, `random`, `randint`, `choice`, `shuffle`
- **Time:** `now()` (seconds since the epoch), `time()` (high-resolution seconds), `await sleep(seconds)`
- **Text:** `format('{} and {name:.2f}', a, {name: x})` (single quotes: double-quoted strings interpolate), `ord`, `chr`, `hex`, `bin`, `hash`. Strings also get Python-style methods: `upper`, `lower`, `strip`, `lstrip`, `rstrip`, `startswith`, `endswith`, `title`, `capitalize`, `isdigit`, `isalpha`, `lines`, `words`, plus every JS string method.
- **Polyglot:** `pyimport(name)`, `rlib(name)`, `luareq(name)`, `polyglot.py(code)`, `polyglot.r(code)`, `polyglot.lua(code)`, `polyglot.js(code)`, `inspect(x)`
- **Testing:** `assert(cond, message)`

Every JavaScript global (`Math`, `JSON`, `Date`, `Map`, `fetch`, `console`, `document`, ...) is also available.

## Semantics notes

- Truthiness in conditions follows JavaScript: `0`, `""`, `nil`, `false` and `NaN` are false, while `[]` and `{}` are true. Use `bool(x)` or `len(x) > 0` for Python-style emptiness checks.
- Integer and float are both JS numbers. Use `n` suffixes for big integers.
- `%` follows JavaScript's sign rules, and `divmod` follows Python's.
- `nil` covers both JS `null` and `undefined`, so `x == nil` matches either.
- Identifiers that are JavaScript reserved words (`default`, `new`, `this`, ...) are renamed automatically.
