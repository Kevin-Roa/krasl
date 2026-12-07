// Types for `@krasl/krasl/compiler/foreign` (src/compiler/foreign.js): language-aware scanning of
// embedded Python, R, Lua, JavaScript and TypeScript code.

/** Language names and aliases accepted by Krasl, mapped to their internal codes (`py`, `r`, `lua`, `js`, `ts`). */
export declare const LANG_ALIASES: Record<string, string>;
/** Every key of `LANG_ALIASES`. */
export declare const LANGS: Set<string>;
export interface ForeignToken {
  /** `id`, `op`, `nl`, ... */
  t: string;
  v: string;
  /** offset in the scanned source */
  s: number;
  /** end offset for a captured JSX expression */
  e?: number;
  /** bracket depth */
  depth: number;
  [key: string]: unknown;
}
export interface ScanResult {
  tokens: ForeignToken[];
  /** Index where scanning stopped (the closing brace with `stopAtClose`). */
  end: number;
  /** Bracket depth at `end`. */
  depth: number;
  /** With `stopAtClose`: true when no closing brace was found. */
  unterminated?: boolean;
}
/** Tokenize foreign code, skipping strings and comments. `stopAtClose` stops at the first unmatched `}`. */
export declare function scanForeign(lang: string, src: string, start?: number, opts?: {
  stopAtClose?: boolean;
  stopAtAnyClose?: boolean;
  jsx?: boolean;
  jsxTokens?: boolean;
  onJsxTag?: (name: string, start: number, end: number) => void;
  inner?: boolean;
}): ScanResult;
/** Find the end of a `{ ... }` foreign block (`start` is just after the opening brace): index of the closing brace, or -1. */
export declare function findBlockEnd(lang: string, src: string, start: number): number;
/** Bracket depth at the end of a line of foreign code. */
export declare function bracketDepth(lang: string, code: string): number;
/** Identifiers read by foreign code (free-variable candidates), excluding member accesses and keywords. */
export declare function freeIdentifiers(lang: string, code: string): Set<string>;
/** Remove the common leading indentation of every line. */
export declare function dedent(code: string): string;
/** Names defined at the top level of a foreign block (these flow back into Krasl scope). */
export declare function definedNames(lang: string, code: string): string[];
/** True when `code` is a single JavaScript expression. */
export declare function isSingleJsExpression(code: string, jsx?: boolean): boolean;
/** Rewrite a JavaScript block so that it returns the value of its last expression statement. */
export declare function returnLastJsExpression(code: string, jsx?: boolean): string;
