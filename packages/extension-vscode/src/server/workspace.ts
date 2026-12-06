// Index of the .krasl files in the workspace, for cross-file references, rename, workspace
// symbols and "add import" quick fixes. Files are discovered once (lazily), kept up to date from
// file-watcher events, and analysed on demand (cached by modification time). Open documents
// always win over the copy on disk.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { type Analysis, type Sym, analyze } from '@krasl/krasl/types';
import type { LanguageRegistry } from '@krasl/krasl/language';

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'out', 'build', '.vscode-test', 'coverage', '.next', '.turbo', '__pycache__', '.venv', 'venv']);
const MAX_FILES = 5000;

export function uriToPath(uri: string): string | null {
  try { return uri.startsWith('file:') ? path.normalize(fileURLToPath(uri)) : null; } catch { return null; }
}

export function pathToUri(file: string): string {
  return pathToFileURL(file).toString();
}

export function isKraslFile(file: string): boolean {
  return /\.(krasl|kr)$/i.test(file);
}

/** File a `use` spec points to, if it is a relative path that exists. */
export function resolveUseFile(fromFile: string | null, lang: string, spec: string): string | null {
  if (!fromFile || !/^\.{1,2}[/\\]/.test(spec)) return null;
  const base = path.resolve(path.dirname(fromFile), spec);
  const exts: Record<string, string[]> = {
    krasl: ['', '.krasl', '.kr'], py: ['', '.py'], r: ['', '.R', '.r'], lua: ['', '.lua'],
    js: ['', '.js', '.mjs', '.cjs', '.jsx', '/index.js'], ts: ['', '.ts', '.tsx', '.mts', '/index.ts'],
  };
  for (const ext of exts[lang] ?? ['']) {
    const f = base + ext;
    try { if (fs.statSync(f).isFile()) return path.normalize(f); } catch { /* next */ }
  }
  return null;
}

export class Workspace {
  roots: string[] = [];
  private files = new Set<string>();
  private scanned = false;
  private cache = new Map<string, { mtime: number; analysis: Analysis }>();
  /** analyses of open documents, keyed by normalised path (provided by the server) */
  openAnalysis: (file: string) => Analysis | null = () => null;
  languageRegistryFor: (file: string) => LanguageRegistry | undefined = () => undefined;

  setRoots(roots: string[]): void {
    this.roots = roots.map((r) => path.normalize(r));
    this.scanned = false;
  }

  private scan(): void {
    if (this.scanned) return;
    this.scanned = true;
    this.files.clear();
    const walk = (dir: string, depth: number) => {
      if (this.files.size >= MAX_FILES || depth > 20) return;
      let entries: fs.Dirent[];
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name) && !e.name.startsWith('.')) walk(path.join(dir, e.name), depth + 1); }
        else if (e.isFile() && isKraslFile(e.name)) this.files.add(path.normalize(path.join(dir, e.name)));
        if (this.files.size >= MAX_FILES) return;
      }
    };
    for (const r of this.roots) walk(r, 0);
  }

  /** All known .krasl files (workspace scan plus anything seen open). */
  allFiles(): string[] {
    this.scan();
    return [...this.files];
  }

  addFile(file: string): void {
    if (isKraslFile(file)) this.files.add(path.normalize(file));
  }

  /** A file-watcher event: forget cached analyses (and deleted files). */
  changed(file: string, deleted: boolean): void {
    const f = path.normalize(file);
    this.cache.delete(f);
    if (deleted) this.files.delete(f);
    else this.addFile(f);
  }

  analysis(file: string): Analysis | null {
    const f = path.normalize(file);
    const open = this.openAnalysis(f);
    if (open) return open;
    try {
      const st = fs.statSync(f);
      const hit = this.cache.get(f);
      const languageRegistry = this.languageRegistryFor(f);
      if (hit && hit.mtime === st.mtimeMs && hit.analysis.languageRegistry === languageRegistry) return hit.analysis;
      const analysis = analyze(fs.readFileSync(f, 'utf8'), { languageRegistry });
      this.cache.set(f, { mtime: st.mtimeMs, analysis });
      return analysis;
    } catch {
      return null;
    }
  }

  /** Exported top-level declarations named `name`, across the workspace. */
  findExports(name: string): Array<{ file: string; sym: Sym }> {
    const out: Array<{ file: string; sym: Sym }> = [];
    for (const f of this.allFiles()) {
      const a = this.analysis(f);
      if (!a) continue;
      for (const s of a.root.symbols) if (s.exported && s.name === name) out.push({ file: f, sym: s });
    }
    return out;
  }
}

/** Same file? (case-insensitive on Windows, where VS Code and Node may disagree on drive-letter case) */
export function samePath(a: string, b: string): boolean {
  const na = path.normalize(a), nb = path.normalize(b);
  return process.platform === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}
