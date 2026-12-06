// A file-system host for the Krasl type system (`@krasl/krasl/types/node`): reads the Krasl files a
// program imports with `use "./other"` so their exported types flow into the checked file.
import { readFileSync, statSync } from 'node:fs';
import { resolve as resolvePath, dirname, normalize } from 'node:path';
import { analyze } from './analyzer.js';
import { typeIssues } from './checker.js';
import { getInferHost, setInferHost } from './infer.js';
import { diagnosticsFor } from './index.js';

/** @typedef {import('./index.js').Analysis} Analysis */

const EXTS = ['', '.krasl', '.kr'];

/** The file a relative Krasl `use` spec points to, if it exists. @param {string | null} from @param {string} spec */
export function resolveKraslImport(from, spec) {
  if (!from || !/^\.{1,2}[/\\]/.test(spec)) return null;
  const base = resolvePath(dirname(from), spec);
  for (const ext of EXTS) {
    try { if (statSync(base + ext).isFile()) return normalize(base + ext); } catch { /* next */ }
  }
  return null;
}

/**
 * A host that follows Krasl imports through the file system. Analyses are cached per file.
 * @returns {import('./node.js').NodeHost}
 */
export function createNodeHost(options = {}) {
  /** @type {Map<string, { mtime: number, analysis: Analysis }>} */
  const cache = new Map();
  /** @type {WeakMap<Analysis, string>} */
  const fileOf = new WeakMap();
  /** @param {string} file @returns {Analysis | null} */
  const load = (file) => {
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
    followImport(a, sym) {
      if (!sym.use || sym.use.lang !== 'krasl') return null;
      const target = resolveKraslImport(fileOf.get(a) ?? null, sym.use.spec);
      if (!target) return null;
      const ta = load(target);
      if (!ta) return null;
      if (sym.use.name === null) return { analysis: ta, sym: null, file: target };
      const name = sym.use.name;
      const s = ta.root.symbols.find((x) => x.name === name && x.exported) ?? ta.root.symbols.find((x) => x.name === name);
      return s ? { analysis: ta, sym: s, file: target } : null;
    },
  };
}

/**
 * Type-check a Krasl file (and what it imports) on disk.
 * @param {string} file @param {{ mode?: import('./index.js').CheckMode, host?: import('./node.js').NodeHost, source?: string, languageRegistry?: import('../language.js').LanguageRegistry }} [options]
 * @returns {import('./index.js').TypeDiagnostic[]}
 */
export function checkFile(file, options = {}) {
  const { mode = 'basic' } = options;
  const host = options.host ?? createNodeHost(options);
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
