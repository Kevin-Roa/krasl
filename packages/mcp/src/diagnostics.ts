// In-process parsing and compilation. These are pure transformations (no user
// code runs), so they are safe to do inside the server process.
import { isAbsolute } from 'node:path';
import { compile, parse } from '@krasl/krasl/compiler';
import { checkSource as checkTypes } from '@krasl/krasl/types';
import { checkFile as checkTypesOnDisk } from '@krasl/krasl/types/node';

export interface Diagnostic {
  severity: 'error' | 'warning';
  /** Short message without the file:line:col prefix or code frame. */
  message: string;
  file: string;
  /** 1-based line, when known. */
  line: number | null;
  /** 1-based column, when known. */
  column: number | null;
  /** The offending source line with a caret under the column. */
  frame?: string;
  /** Suggested fix for common mistakes. */
  hint?: string;
  /** Kind of type error (`type-mismatch`, `arg-type`, `unknown-member`, ...). */
  code?: string;
}

export interface CheckResult {
  ok: boolean;
  diagnostics: Diagnostic[];
}

/** Known error messages and how to fix them. */
const HINTS: Array<[RegExp, string]> = [
  [/cannot reassign '([^']+)'/, "Bindings declared with `let` are immutable. Declare it with `var` if it needs to change."],
  [/block assigns '([^']+)'.*immutable/, 'A foreign block reassigns a Krasl `let` binding. Declare it with `var` in Krasl, or use a different name inside the block.'],
  [/cannot assign to undeclared variable/, 'Krasl requires declarations: write `var x = ...` (mutable) or `let x = ...` (immutable) before assigning.'],
  [/is already declared in this scope/, 'Each name can be declared once per scope. Reuse it with plain assignment (requires `var`) or pick a new name.'],
  [/unterminated block|missing '\}'/, "A `{` is never closed. Check foreign blocks too: the block ends at the `}` matching its `{`, using the embedded language's own string/comment rules."],
  [/'return' outside of a function/, 'Top-level code cannot `return`. Use `exit(code)` to stop a script, or wrap the code in a function.'],
  [/must be at the top level/, 'JS/TS/Krasl `use` imports must be top-level statements. Python, R and Lua imports can go anywhere (or use `pyimport` / `rlib` / `luareq`).'],
  [/invalid interpolation/, 'Double-quoted strings interpolate `{expr}`. Escape a literal brace as `\\{`, or use single quotes (no interpolation).'],
  [/expected '\{' after language tag/, "Language tags take one of: `lang> line`, `lang { block }`, `` lang`inline` ``, or `fn f() lang { body }`."],
  [/unexpected '=>'/, 'Lambdas are written `x => expr` or `(a, b) => expr`; function declarations use `fn name(args) => expr` or `fn name(args) { ... }`.'],
  [/expected 'in' in for loop/, 'Loops are written `for x in xs { }`, `for i, x in xs { }` or `for i in 0..n { }` (no parentheses).'],
  [/try needs 'catch' or 'finally'/, 'Write `try { ... } catch e { ... }` (no parentheses around `e`) and/or `finally { ... }`.'],
];

/** Look up a fix suggestion for a message. */
export function hintFor(message: string): string | undefined {
  for (const [re, hint] of HINTS) if (re.test(message)) return hint;
  return undefined;
}

/** Turn any compiler exception into a structured diagnostic. */
export function toDiagnostic(e: unknown, file: string): Diagnostic {
  const err = (
    e && typeof e === 'object' ? e : { message: String(e) }
  ) as {name?: string, message?: string, line?: number, col?: number, file?: string, loc?: {line: number, column: number}};
  let message = String(err.message ?? e);
  let frame: string | undefined;
  let line = typeof err.line === 'number' ? err.line : null;
  let column = typeof err.col === 'number' ? err.col : null;
  if (err.name === 'KraslSyntaxError') {
    // "<file>:<line>:<col>: <msg>\n  <n> | <src>\n    | ^"
    const nl = message.indexOf('\n');
    if (nl >= 0) { frame = message.slice(nl + 1); message = message.slice(0, nl); }
    const m = /^.*?:(\d+):(\d+): ([\s\S]*)$/.exec(message);
    if (m) { line ??= Number(m[1]); column ??= Number(m[2]); message = m[3]; }
  } else if (err.loc && typeof err.loc.line === 'number') {
    // sucrase (TS/JSX blocks) reports positions relative to the block
    line = err.loc.line; column = err.loc.column + 1;
    message = `in an embedded TS/JSX block: ${message}`;
  }
  const d: Diagnostic = { severity: 'error', message, file: err.file || file, line, column };
  if (frame) d.frame = frame;
  const hint = hintFor(message);
  if (hint) d.hint = hint;
  return d;
}

export interface CheckOptions {
  /** Type checking after a successful compile. Default: `basic`. */
  typeCheck?: 'off' | 'basic' | 'strict';
}

/** Parse, compile and type-check Krasl source, reporting problems as diagnostics. Type errors make
 * the result not ok; type warnings (such as an unknown type name) do not. */
export function checkSource(source: string, file: string = 'main.krasl', options: CheckOptions = {}): CheckResult {
  try {
    parse(source, file);
    compile(source, { file });
  } catch (e) {
    return { ok: false, diagnostics: [toDiagnostic(e, file)] };
  }
  const mode = options.typeCheck ?? 'basic';
  if (mode === 'off') return { ok: true, diagnostics: [] };
  // An absolute file path locates imports even when the supplied source has not been saved yet.
  const found = isAbsolute(file) ? checkTypesOnDisk(file, { mode, source }) : checkTypes(source, { file, mode });
  const diagnostics: Diagnostic[] = [];
  for (const { severity, message, line, column, code } of found) {
    if (severity === 'error' || severity === 'warning') diagnostics.push({ severity, message, file, line, column, code });
  }
  return { ok: !diagnostics.some((d) => d.severity === 'error'), diagnostics };
}

export interface CompileOptions {
  /** File name used in messages and source maps. */
  file?: string;
  /** `browser` uses the browser runtime (Pyodide, webR, R calls become async). */
  target?: 'node' | 'browser';
  /** Module specifier the output imports the runtime from. */
  runtimeUrl?: string;
  /** Append an inline source map. */
  sourceMap?: boolean;
}

export interface CompileResult {
  ok: boolean;
  /** Generated ES module. */
  code?: string;
  runtimeUrl: string;
  diagnostics: Diagnostic[];
}

/** Compile Krasl source to a JavaScript ES module. */
export function compileSource(source: string, opts: CompileOptions = {}): CompileResult {
  const file = opts.file ?? 'main.krasl';
  const browser = opts.target === 'browser';
  const runtimeUrl = opts.runtimeUrl ?? (browser ? '@krasl/krasl/runtime/browser' : '@krasl/krasl/runtime');
  try {
    const { code } = compile(source, {
      file,
      runtimeUrl,
      asyncLangs: browser ? ['r'] : [],
      ...(opts.sourceMap ? { sourceMap: 'inline' } : {}),
    });
    return { ok: true, code, runtimeUrl, diagnostics: [] };
  } catch (e) {
    return { ok: false, runtimeUrl, diagnostics: [toDiagnostic(e, file)] };
  }
}
