// Types for compiler internals that @krasl/krasl does not export (its public entry points ship
// their own .d.ts).
// `krasl-lexer` is an esbuild alias for a file the package does not export (see scripts/build.mjs).
// The type system (analysis, inference, checking) comes from `@krasl/krasl/types`.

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

declare module 'krasl-config-loader' {
  export function findConfigFile(cwd: string, options: {
    stopAt: string;
    useEnv: boolean;
    warn: (message: string) => void;
  }): { file: string } | null;
}
