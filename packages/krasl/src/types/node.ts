import type { Analysis, InferHost } from './index.js';
// A file-system host for the Krasl type system (`@krasl/krasl/types/node`): reads the Krasl files a
// program imports with `use "./other"` so their exported types flow into the checked file.
import { readFileSync, statSync } from 'node:fs';
import { resolve as resolvePath, dirname, normalize } from 'node:path';
import { analyze, exportedSymbols } from './analyzer.js';
import { typeIssues } from './checker.js';
import { getInferHost, setInferHost, invalidateInference } from './infer.js';
import { diagnosticsFor } from './index.js';
import { createTypeScriptHost } from './typescript.js';
import { createForeignHost, resolveForeignDeclaration } from './foreign-host.js';
import { ANY, deref } from './model.js';

const EXTS = ['', '.krasl', '.kr'];

/** The file a relative Krasl `use` spec points to, if it exists. */
export function resolveKraslImport(from: string | null, spec: string) {
  if (!from || !/^\.{1,2}[/\\]/.test(spec)) return null;
  const base = resolvePath(dirname(from), spec);
  for (const ext of EXTS) {
    try { if (statSync(base + ext).isFile()) return normalize(base + ext); } catch { /* next */ }
  }
  return null;
}

/** A host that follows Krasl imports through the file system. Analyses are cached per file. */
export function createNodeHost(options: {languageRegistry?: import('../language.js').LanguageRegistry, jsxImportSource?: string} = {}): import('./node.js').NodeHost {
  const ts = createTypeScriptHost();
  const foreign = createForeignHost(ts);
  const cache: Map<string, { mtime: number, analysis: Analysis }> = new Map();
  const fileOf: WeakMap<Analysis, string> = new WeakMap();
  const load = (file: string): Analysis | null => {
    let mtime = 0;
    try { mtime = statSync(file).mtimeMs; } catch { return null; }
    const hit = cache.get(file);
    if (hit && hit.mtime === mtime) return hit.analysis;
    let text;
    try { text = readFileSync(file, 'utf8'); } catch { return null; }
    const analysis = analyze(text, options);
    cache.set(file, { mtime, analysis });
    fileOf.set(analysis, file);
    return analysis;
  };
  return {
    analyzeFile: load,
    register(a, file) { fileOf.set(a, normalize(file)); },
    refresh() { ts.refresh(); foreign.refresh(); invalidateInference(); },
    invalidateTypeScript() { ts.invalidate(); foreign.invalidate(); invalidateInference(); },
    typeScriptModule(a, spec) {
      const from = fileOf.get(a);
      return from ? ts.module(from, spec) : null;
    },
    foreignModule(a, lang, spec) {
      const from = fileOf.get(a);
      return from ? foreign.module(from, lang, spec) : null;
    },
    foreignDeclarations(a, region) { return foreign.declarations(a, region, fileOf.get(a)); },
    jsxRuntimeType(a, source = options.jsxImportSource) {
      if (!source || source === 'react') return null;
      const from = fileOf.get(a);
      const runtime = from ? ts.module(from, source) : null;
      const element = runtime?.child('JSX')?.child('Element')?.type()?.type;
      if (element) return element;
      const factory = deref(runtime?.child('createElement')?.value() ?? ANY);
      return factory.k === 'fn' ? (factory.overloads?.at(-1) ?? factory).ret() : ANY;
    },
    fileOf(a) { return fileOf.get(a) ?? null; },
    readFile(file) { try { return readFileSync(file, 'utf8'); } catch { return null; } },
    followImport(a, sym) {
      if (!sym.use) return null;
      const from = fileOf.get(a);
      const target = sym.use.lang === 'krasl' ? resolveKraslImport(from ?? null, sym.use.spec)
        : from ? resolveForeignDeclaration(from, sym.use.lang, sym.use.spec) : null;
      if (!target) return null;
      const ta = load(target);
      if (!ta) return null;
      if (sym.use.name === null) return { analysis: ta, sym: null, file: target };
      const name = sym.use.name;
      const s = exportedSymbols(ta.root).get(name);
      return s ? { analysis: ta, sym: s, file: target } : null;
    },
  };
}

/** Type-check a Krasl file (and what it imports) on disk. */
export function checkFile(file: string, options: { mode?: import('./index.js').CheckMode, host?: import('./node.js').NodeHost, source?: string, languageRegistry?: import('../language.js').LanguageRegistry, jsxImportSource?: string } = {}): import('./index.js').TypeDiagnostic[] {
  const { mode = 'basic' } = options;
  const host = options.host ?? createNodeHost(options);
  host.refresh?.();
  const path = normalize(resolvePath(file));
  const a = options.source !== undefined ? analyze(options.source, options) : host.analyzeFile(path);
  if (!a) throw new Error(`cannot read ${file}`);
  host.register(a, path);
  const prev = getInferHost();
  setInferHost(host);
  try {
    return diagnosticsFor(a, typeIssues(a, mode), file);
  } finally {
    setInferHost(prev);
  }
}

// Types for `@krasl/krasl/types/node` (src/types/node.js).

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
