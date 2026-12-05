// Types for compiler internals that @krasl/krasl does not export (its public entry points ship
// their own .d.ts).
// `krasl-lexer` and `krasl-builtins` are esbuild aliases for files the package does not export
// (see scripts/build.mjs).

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

declare module 'krasl-parser' {
  /** AST node: `type`, position of its first token (`pos`, relative to the parsed text), and node-specific fields. */
  export interface Node {
    type: string;
    pos: number;
    line: number;
    col: number;
    [key: string]: any;
  }
  export class Parser {
    constructor(src: string, file?: string, opts?: { posOffset?: number });
    tok: { t: string; v: unknown; s: number; e: number };
    parenStack: boolean[];
    parseExpr(): Node;
    parseProgram(): { type: 'Program'; body: Node[] };
  }
}
