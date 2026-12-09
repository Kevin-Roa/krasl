// Documentation for the Krasl prelude, keywords and language tags (hover, completion, signature help).
// The authoritative list of builtin names comes from the compiler (krasl-builtins); names missing
// here still complete, with a generic description.
import { BUILTIN_NAMES } from '../compiler/builtins-list.js';

const D: Record<string, [string, string]> = {
  print: ['print(...args, sep=" ", end="\\n")', 'Write the arguments to standard output, separated by `sep` and followed by `end`.'],
  eprint: ['eprint(...args)', 'Like `print`, but writes to standard error.'],
  input: ['input(prompt)', 'Read a line from standard input (Node.js) or show a prompt (browser).'],
  readfile: ['readfile(path)', 'Read a UTF-8 text file and return its contents.'],
  writefile: ['writefile(path, s)', 'Write the string `s` to a file.'],
  exit: ['exit(code)', 'Terminate the process with the given exit code.'],
  len: ['len(x)', 'Length of a string, list, dict (number of keys), set, map, range or foreign container.'],
  range: ['range(a, b, step)', 'A range of numbers. `range(n)` counts from 0 to n-1. Ranges can also be written `a..b` and `a..=b`.'],
  str: ['str(x)', 'Convert to a string (foreign objects use their own `str`/`print` representation).'],
  num: ['num(x)', 'Convert to a number.'],
  int: ['int(x, base)', 'Convert to an integer, optionally parsing in `base`.'],
  float: ['float(x)', 'Convert to a floating-point number.'],
  bool: ['bool(x)', 'Python-style truthiness: empty strings, lists and dicts are `false`.'],
  list: ['list(iterable)', 'Build a list from any iterable (generators, sets, ranges, foreign iterables).'],
  dict: ['dict(entries)', 'Build a dict from entries or another mapping.'],
  set: ['set(iterable)', 'Build a set.'],
  type: ['type(x)', 'Name of the type of `x` (`"int"`, `"str"`, `"list"`, a class name, or the foreign type).'],
  keys: ['keys(d)', 'Keys of a dict or map, as a list.'],
  values: ['values(d)', 'Values of a dict or map, as a list.'],
  entries: ['entries(d)', '`[key, value]` pairs of a dict or map.'],
  items: ['items(d)', 'Alias of `entries`: `[key, value]` pairs.'],
  map: ['map(xs, f)', 'Apply `f` to every element. Works with pipes: `xs |> map(_, x => x * 2)`.'],
  filter: ['filter(xs, pred)', 'Elements for which `pred` returns a truthy value.'],
  reduce: ['reduce(xs, f, init)', 'Fold the elements with `f(acc, x)`, starting from `init`.'],
  sum: ['sum(xs)', 'Sum of the elements.'],
  min: ['min(...xs, key=)', 'Smallest element (of a list or of the arguments). `key=` picks the comparison value.'],
  max: ['max(...xs, key=)', 'Largest element (of a list or of the arguments). `key=` picks the comparison value.'],
  abs: ['abs(x)', 'Absolute value.'],
  round: ['round(x, digits)', 'Round to `digits` decimal places (0 by default).'],
  floor: ['floor(x)', 'Round down.'],
  ceil: ['ceil(x)', 'Round up.'],
  sqrt: ['sqrt(x)', 'Square root.'],
  pow: ['pow(x, y)', '`x` to the power `y` (same as `x ** y`).'],
  log: ['log(x, base)', 'Logarithm (natural by default).'],
  exp: ['exp(x)', '*e* to the power `x`.'],
  sin: ['sin(x)', 'Sine (radians).'],
  cos: ['cos(x)', 'Cosine (radians).'],
  tan: ['tan(x)', 'Tangent (radians).'],
  atan2: ['atan2(y, x)', 'Angle of the point (x, y) in radians.'],
  divmod: ['divmod(a, b)', '`[a // b, a % b]` with Python sign rules.'],
  clamp: ['clamp(x, lo, hi)', 'Limit `x` to the range `lo..=hi`.'],
  lerp: ['lerp(a, b, t)', 'Linear interpolation between `a` and `b`.'],
  sorted: ['sorted(xs, key, reverse=true)', 'A sorted copy of `xs`. `key` maps elements to sort values.'],
  sort_by: ['sort_by(xs, key)', 'A copy of `xs` sorted by `key(x)`.'],
  reversed: ['reversed(xs)', 'A reversed copy of a list or string.'],
  zip: ['zip(...lists)', 'Lists of corresponding elements: `zip([1, 2], ["a", "b"])` is `[[1, "a"], [2, "b"]]`.'],
  enumerate: ['enumerate(xs, start)', '`[index, value]` pairs.'],
  any: ['any(xs, pred)', '`true` if any element (or `pred(element)`) is truthy.'],
  all: ['all(xs, pred)', '`true` if every element (or `pred(element)`) is truthy.'],
  join: ['join(xs, sep)', 'Join the elements into a string with `sep`.'],
  split: ['split(s, sep)', 'Split a string by `sep` (whitespace by default).'],
  repr: ['repr(x)', 'A debugging representation of `x` (strings are quoted).'],
  sleep: ['sleep(seconds)', 'A promise resolved after `seconds`: `await sleep(0.5)`.'],
  assert: ['assert(cond, message)', 'Throw an error with `message` when `cond` is falsy.'],
  json: ['json', '`json.parse(s)` and `json.stringify(x, indent)`.'],
  tojs: ['tojs(x)', 'Deep-convert foreign data (Python, R, Lua) to plain Krasl lists and dicts. DataFrames become lists of records.'],
  now: ['now()', 'Seconds since the Unix epoch.'],
  time: ['time()', 'High-resolution time in seconds (for measuring durations).'],
  random: ['random()', 'A random float in `[0, 1)`.'],
  randint: ['randint(a, b)', 'A random integer in `a..=b`.'],
  choice: ['choice(xs)', 'A random element of `xs`.'],
  shuffle: ['shuffle(xs)', 'A shuffled copy of `xs`.'],
  chars: ['chars(s)', 'The characters of a string, as a list.'],
  first: ['first(xs, n)', 'The first element (or the first `n` elements).'],
  last: ['last(xs, n)', 'The last element (or the last `n` elements).'],
  count: ['count(xs, x_or_pred)', 'Number of elements equal to `x` or matching a predicate.'],
  unique: ['unique(xs)', 'Elements with duplicates removed, in first-seen order.'],
  flatten: ['flatten(xs, depth)', 'Flatten nested lists.'],
  chunk: ['chunk(xs, n)', 'Split a list into lists of length `n`.'],
  group_by: ['group_by(xs, key)', 'A dict from `key(x)` to the list of elements with that key.'],
  format: ["format('{} and {name:.2f}', ...args, {name: x})", 'Python-style `str.format` (use single quotes: double-quoted strings interpolate).'],
  fn_name: ['fn_name(f)', 'The name of a function.'],
  is_nil: ['is_nil(x)', '`true` for `nil` (JS `null` or `undefined`).'],
  freeze: ['freeze(x)', 'Make a list or dict immutable.'],
  copy: ['copy(x)', 'A shallow copy.'],
  deepcopy: ['deepcopy(x)', 'A deep copy.'],
  hash: ['hash(x)', 'A hash of a value.'],
  ord: ['ord(c)', 'Code point of a character.'],
  chr: ['chr(n)', 'Character for a code point.'],
  hex: ['hex(n)', 'Hexadecimal string: `hex(255)` is `"0xff"`.'],
  bin: ['bin(n)', 'Binary string: `bin(5)` is `"0b101"`.'],
  polyglot: ['polyglot', 'Evaluate code in another language at run time: `polyglot.py(code)`, `polyglot.r(code)`, `polyglot.lua(code)`, `polyglot.js(code)`.'],
  env: ['env', 'Environment variables (a dict).'],
  args: ['args', 'Command-line arguments passed to the script.'],
  pyimport: ['pyimport(name)', 'Import a Python module at run time.'],
  rlib: ['rlib(name)', 'Load an R package at run time.'],
  luareq: ['luareq(name)', 'Lua `require` at run time.'],
  inspect: ['inspect(x)', 'Describe a value, including which language it lives in.'],
  pi: ['pi', 'π ≈ 3.14159.'],
  inf: ['inf', 'Positive infinity.'],
  nan: ['nan', 'Not-a-number.'],
};

const VALUES = new Set(['json', 'polyglot', 'env', 'args', 'pi', 'inf', 'nan']);

export const BUILTINS = new Map<string, import('./contracts.js').BuiltinDoc>();
for (const name of [...BUILTIN_NAMES].sort()) {
  const d = D[name];
  BUILTINS.set(name, d
    ? { sig: d[0], doc: d[1], value: VALUES.has(name) }
    : { sig: `${name}(...)`, doc: 'Krasl prelude function.' });
}

export const KEYWORD_DOCS: Record<string, string> = {
  let: 'Declare an immutable binding: `let x = 1`, `let [a, b] = pair`, `let {name} = person`.',
  var: 'Declare a mutable binding: `var count = 0`.',
  fn: 'Declare a function: `fn add(a, b) => a + b`, `fn f(x) { ... }`, or a foreign body `fn mean(xs) py { ... }`.',
  return: 'Return from a function (the last expression is returned implicitly).',
  if: 'Conditional (also an expression): `if a { } elif b { } else { }`.',
  elif: 'Else-if branch of an `if`.',
  else: 'Else branch.',
  match: 'Pattern matching: `match value { 0 | 1 => "small", n: int if n < 0 => "negative", _ => "other" }`.',
  for: 'Loop over an iterable: `for x in xs { }`, `for i, x in xs { }`, `for [k, v] in pairs { }`.',
  in: 'Membership test (`x in xs`) or the iterable of a `for` loop.',
  while: 'Loop while a condition holds.',
  loop: 'Infinite loop; leave it with `break`.',
  break: 'Leave the innermost loop.',
  continue: 'Skip to the next loop iteration.',
  try: 'Handle errors: `try { } catch e { } finally { }`. Errors from Python/R/Lua keep `e.lang` and `e.type`.',
  catch: 'Error handler of a `try`.',
  finally: 'Always runs after a `try`.',
  throw: 'Throw an error (strings become `Error` objects).',
  class: 'Declare a class: `class Dog extends Animal { init(self.name) { } fn speak() => "woof" }`.',
  extends: 'Inherit from a Krasl or JavaScript class.',
  self: 'The current instance inside a class.',
  super: 'The parent class: `super.speak()`.',
  use: 'Import a module: `use "./geo" { area }`, `use js "lodash" as _`, `use py numpy as np`, `use r ggplot2`, `use lua "./util.lua" as util`.',
  export: 'Export a declaration from this module.',
  as: 'Alias in `use ... as name` and `{ name as other }`; a type assertion in an expression: `x as int` (erased at runtime).',
  async: 'Declare an async function.',
  await: 'Wait for a promise (top-level `await` is allowed).',
  and: 'Logical and (also `&&`).',
  or: 'Logical or (also `||`).',
  not: 'Logical not; also `not in`.',
  is: 'Type test: `x is int`, `x is Animal`, `x is not nil`.',
  true: 'Boolean true.',
  false: 'Boolean false.',
  nil: '`nil` covers JS `null` and `undefined`, Python `None`, R `NULL`, Lua `nil`.',
  new: 'Construct an object (optional for Krasl classes).',
  do: 'Block expression: `let area = do { let r = 2; pi * r * r }`.',
  yield: 'Yield a value from a generator function.',
  static: 'Static class member.',
  defer: 'Run code when the enclosing function exits: `defer { f.close() }`.',
};

/** Contextual words of the type system (they are ordinary names elsewhere). */
export const TYPE_KEYWORD_DOCS: Record<string, string> = {
  type: 'Declare a type alias: `type Point = {x: num, y: num}`, `type Pair[A, B = A] = [A, B]`.',
  interface: 'Declare an interface (an object type): `interface Named { name: str, nick?: str }`; it can `extends` others.',
  implements: 'Declare that a class satisfies interfaces: `class Dog implements Pet { }` (checked, erased at runtime).',
  satisfies: 'Check a value against a type without changing its inferred type: `let cfg = {port: 80} satisfies Config`.',
  keyof: 'The union of the keys of an object type: `keyof Point` is `"x" | "y"`.',
  typeof: 'The type of a value: `typeof origin`.',
  readonly: 'A property or list that cannot be assigned: `{readonly id: int}`, `readonly list[int]`.',
  infer: 'Bind a type inside a conditional type: `T extends list[infer E] ? E : T`.',
};

export const LANGUAGE_TAGS: Record<string, string> = {
  py: 'Python', python: 'Python', r: 'R', lua: 'Lua', js: 'JavaScript', javascript: 'JavaScript',
  ts: 'TypeScript', typescript: 'TypeScript', jsx: 'JavaScript + JSX', tsx: 'TypeScript + JSX',
};

export function languageTagDoc(tag: string) {
  const name = LANGUAGE_TAGS[tag];
  return `**${tag}** — embed ${name}:\n\n` +
    `- line: \`${tag}> code\`\n- block: \`${tag} { code }\`\n- inline expression: \`${tag}\\\`code\\\`\`\n` +
    `- function body: \`fn f(a) ${tag} { ... }\`\n- import: \`use ${tag} "module"\``;
}
