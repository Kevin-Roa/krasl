// Types for `@krasl/krasl/types/node` (src/types/node.js).
import type { Analysis, CheckMode, InferHost, TypeDiagnostic } from './index.js';

export interface NodeHost extends InferHost {
  /** Analyse a file (cached until it changes on disk). */
  analyzeFile(file: string): Analysis | null;
  /** Tell the host which file an analysis belongs to (for resolving its relative imports). */
  register(a: Analysis, file: string): void;
  /** Refresh file metadata before a check. */
  refresh?(): void;
  /** Discard cached TypeScript projects after a workspace update. */
  invalidateTypeScript?(): void;
}

/** The file a relative Krasl `use` spec points to, if it exists. */
export declare function resolveKraslImport(from: string | null, spec: string): string | null;
/** A host that follows Krasl imports through the file system. */
export declare function createNodeHost(options?: { languageRegistry?: import('../language.js').LanguageRegistry; jsxImportSource?: string }): NodeHost;
/** Type-check a Krasl file (and what it imports) on disk. `source` overrides the file's text. */
export declare function checkFile(file: string, options?: { mode?: CheckMode; host?: NodeHost; source?: string; languageRegistry?: import('../language.js').LanguageRegistry; jsxImportSource?: string }): TypeDiagnostic[];
