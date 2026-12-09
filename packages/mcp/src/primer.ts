// A compact Krasl primer used by the `write_krasl` prompt and the server instructions.

export const PRIMER = `# Krasl in one page

Krasl is a scripting language (files: .krasl) that compiles to JavaScript ES modules and lets you embed
Python, R, Lua, JavaScript, TypeScript and JSX at any granularity. Values are JS values; foreign values
cross language boundaries automatically.

## Core syntax
\`\`\`krasl
# comment            #[ block comment ]#
let x = 1            # immutable (reassigning is a compile error)
var y = 2            # mutable; y += 1
let s = "interpolated {x + 1} and formatted {pi:.3f}"   # 'single quotes' do not interpolate
let xs = [1, 2, 3]; let d = {name: "Ada", age: 36}
let r = 0..10        # exclusive; 0..=10 inclusive
fn add(a, b) => a + b
fn greet(name = "world") { print("hi {name}"); "done" }   # last expression is returned
let sq = x => x * x
if a { } elif b { } else { }          # no parentheses needed
for i, x in xs { }   while c { }   loop { break }
let evens = [x for x in 0..20 if x % 2 == 0]
let label = match v { 0 => "zero", n: int if n < 0 => "neg", [a, ...rest] => "list", _ => "other" }
try { risky() } catch e { print(e.message) } finally { }
class Point { init(self.x, self.y) { }  fn len() => sqrt(self.x ** 2 + self.y ** 2) }
let p = Point(3, 4)  # no \`new\`
data |> filter(_, x => x > 0) |> sorted
\`\`\`
Prelude (always available): print, len, range, map, filter, reduce, sum, min, max, sorted, zip, enumerate,
keys, values, items, join, split, str, int, float, num, bool, list, dict, set, type, repr, tojs, json.parse,
json.stringify, readfile, writefile, args, env, exit, round, sqrt, floor, ceil, random, randint, choice,
now, time, await sleep(s), format, assert. Every JS global (Math, JSON, Map, fetch, console) also works.

## Types (optional, checked by krasl_check, erased at runtime)
\`\`\`krasl
let n: int = 5                       # int float num str bool nil any unknown never; T? = T | nil
fn first[T](xs: list[T]) -> T? => xs[0]          # generics use brackets: list[int], dict[str, int], Box[T]
type Shape = {kind: "circle", r: num} | {kind: "square", side: num}
interface Named { name: str, nick?: str }        # also: class Dog implements Named { }
fn area(s: Shape) -> num { if s.kind == "circle" { s.r * s.r } else { s.side ** 2 } }   # narrowing
let cfg = {port: 80} satisfies {port: int}; let x = value as str; let y = maybe!
use "./shapes" { type Point, area }             # types are imported with \`type\`
\`\`\`
Unannotated code is inferred; anything dynamic (foreign values, JSON) is \`any\`, so only certain mistakes are reported.

## Embedding other languages (tags: py, r, lua, js, ts, jsx, tsx)
\`\`\`krasl
use py numpy as np                  # module: Python/R/Lua package or file, npm package (use js "lodash" as _)
fn mean(xs) py { return sum(xs) / len(xs) }   # foreign function body; params arrive as locals
py {                                # block; common indentation is removed
  def scale(xs, k): return [x * k for x in xs]
}
lua> function inc(x) return x + 1 end          -- line (comments use that language's syntax)
let n = py\`len([1, 2, 3])\` + 1     # inline expression
let m = r { mean(c(1, 2, 3)) }      # a block in expression position yields its last value
\`\`\`
- Krasl variables a foreign snippet mentions are passed in; top-level names it defines come back as Krasl variables.
- Functions cross every boundary (Python can call a Krasl fn that calls R...).
- A foreign block that assigns to an existing Krasl name needs that name declared with \`var\`.
- Python lists/dicts arrive as proxies; call tojs(x) for plain Krasl data. NumPy/pandas/R objects keep their own operators.
- Python needs python on PATH (or KRASL_PYTHON); R needs Rscript (or KRASL_RSCRIPT). Lua, JS and TS need nothing.
- After if/while/for/match, \`r { }\` is parsed as a condition + block; wrap foreign blocks in parentheses there.

## Workflow with this MCP server
1. Write the program. 2. Call krasl_check and fix every diagnostic. 3. Call krasl_run (if enabled) and read stdout/stderr.
Use krasl_docs to search the reference (language, interop, react, bundlers) and krasl_get_example for full programs.
`;
