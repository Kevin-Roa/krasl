// Types for the parts of @krasl/krasl (plain JavaScript) that the server bundles.
// `krasl-lexer` and `krasl-builtins` are esbuild aliases for files the package does not export
// (see scripts/build.mjs).

declare module '@krasl/krasl/compiler' {
  export class KraslSyntaxError extends Error {
    file: string;
    line: number;
    col: number;
  }
  export function compile(src: string, opts?: { file?: string; [k: string]: unknown }): { code: string };
  export function parse(src: string, file?: string): unknown;
}

declare module '@krasl/krasl/compiler/foreign' {
  export const LANG_ALIASES: Record<string, string>;
  export function definedNames(lang: string, code: string): string[] | Set<string>;
  export function freeIdentifiers(lang: string, code: string): string[] | Set<string>;
}

declare module 'krasl-lexer' {
  export interface Token {
    /** kind: id | kw | op | num | bigint | str | tmpl | foreign | eof */
    t: string;
    v: any;
    /** start / end offsets in the (CRLF-normalised) source */
    s: number;
    e: number;
    line: number;
    col: number;
    nl?: boolean;
  }
  export const KEYWORDS: Set<string>;
  export class Lexer {
    constructor(src: string, file?: string);
    src: string;
    pos: number;
    noForeignBlock: boolean;
    prevType: string | null;
    prevValue: unknown;
    skipTrivia(): boolean;
    next(): Token;
  }
}

declare module 'krasl-builtins' {
  export const BUILTIN_NAMES: Set<string>;
}
