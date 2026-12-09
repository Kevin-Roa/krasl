import type { Analysis, Region, TypedExport } from './contracts.js';
import type { createTypeScriptHost } from './typescript.js';
type Position = (offset: number) => { line: number; character: number };
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve, delimiter } from 'node:path';
import { pythonDeclarations } from './python-types.js';
import { luaDeclarations, rDeclarations } from './lua-r-types.js';
import { positionAt } from './analyzer.js';

const SOURCE_EXTENSIONS: Partial<Record<string, RegExp>> = { py: /\.pyi?$/i, lua: /\.lua$/i, r: /\.r$/i, js: /\.[cm]?jsx?$/i, ts: /\.[cm]?tsx?$/i };
const SOURCE_SUFFIX: Record<string, string> = { py: '.py', lua: '.lua', r: '.R', js: '.js', ts: '.ts' };
const relative = /^\.{1,2}[/\\]/;

function fileTime(file: string) {
  try { const stat = statSync(file); return stat.isFile() ? stat.mtimeMs : null; }
  catch { return null; }
}

function ancestors(from: string) {
  const paths = [];
  for (let dir = dirname(from); ; dir = dirname(dir)) {
    paths.push(dir);
    if (dirname(dir) === dir) return paths;
  }
}

/** Find an optional Krasl declaration beside a foreign module or in an importing project. */
export function resolveForeignDeclaration(from: string, lang: string, spec: string) {
  const ext = SOURCE_EXTENSIONS[lang];
  if (!ext) return null;
  const paths = relative.test(spec) || isAbsolute(spec) ? [resolve(dirname(from), spec)]
    : ancestors(from).flatMap((dir) => {
      const module = lang === 'py' || lang === 'lua' ? spec.replaceAll('.', '/') : spec;
      return [...new Set([join(dir, spec), join(dir, module)])];
    });
  for (const path of paths) {
    const stem = path.replace(ext, '');
    const source = stem === path ? path + SOURCE_SUFFIX[lang] : path;
    for (const file of [source + '.d.krasl', stem + '.d.krasl', join(stem, 'index.d.krasl')]) {
      if (fileTime(file) !== null) return file;
    }
  }
  return null;
}

function pythonSites(dir: string) {
  const paths = [join(dir, '.venv', 'Lib', 'site-packages')];
  try {
    const lib = join(dir, '.venv', 'lib');
    for (const entry of readdirSync(lib)) if (/^python\d/.test(entry)) paths.push(join(lib, entry, 'site-packages'));
  } catch { /* there may be no project environment */ }
  return paths;
}

function nativePaths(from: string, lang: string, spec: string, pythonRelative = false) {
  if (relative.test(spec) || isAbsolute(spec) || SOURCE_EXTENSIONS[lang]?.test(spec)) return [resolve(dirname(from), spec)];
  if (lang === 'r') return [];
  if (lang === 'py' && pythonRelative) {
    const dots = /^\.+/.exec(spec)?.[0].length ?? 0;
    let dir = dirname(from);
    for (let i = 1; i < dots; i++) dir = dirname(dir);
    return [join(dir, spec.slice(dots).replaceAll('.', '/'), '')];
  }
  const roots = ancestors(from);
  const module = spec.replaceAll('.', '/');
  const external = lang === 'py' ? (process.env.PYTHONPATH ?? '').split(delimiter).filter(Boolean) : [];
  const search = lang === 'py' ? [...roots, ...roots.flatMap(pythonSites), ...external] : roots;
  return search.map((root) => resolve(root, module));
}

function resolveNative(from: string, lang: string, spec: string, pythonRelative = false) {
  for (const base of nativePaths(from, lang, spec, pythonRelative)) {
    const candidates = lang === 'py'
      ? /\.pyi$/i.test(base) ? [base]
        : /\.py$/i.test(base) ? [base + 'i', base] : [base + '.pyi', base + '.py', join(base, '__init__.pyi'), join(base, '__init__.py')]
      : lang === 'lua' ? /\.lua$/i.test(base) ? [base] : [base + '.lua', join(base, 'init.lua')]
        : /\.r$/i.test(base) ? [base] : [base + '.R', base + '.r'];
    for (const file of candidates) if (fileTime(file) !== null) return file;
  }
  return null;
}

export function createForeignHost(typescript: ReturnType<typeof createTypeScriptHost>) {
  const cache: Map<string, {mtime: number | null, declarations: import('./index.js').TypedExport | null}> = new Map();
  let regions = new WeakMap<Region, TypedExport | null>();
  const resolved = new Map<string, string | null>();

  function module(from: string, lang: string, spec: string, pythonRelative = false): TypedExport | null {
    if (lang === 'js' || lang === 'ts') return typescript.module(from, spec, lang);
    if (!['py', 'lua', 'r'].includes(lang)) return null;
    const key = JSON.stringify([from, lang, spec, pythonRelative]);
    if (!resolved.has(key)) resolved.set(key, resolveNative(from, lang, spec, pythonRelative));
    const file = resolved.get(key);
    if (!file) return null;
    const hit = cache.get(file);
    if (hit) return hit.declarations;
    const mtime = fileTime(file);
    if (mtime === null) return null;
    let source;
    try { source = readFileSync(file, 'utf8'); } catch { return null; }
    const slot: { mtime: number; declarations: TypedExport | null } = { mtime, declarations: null };
    cache.set(file, slot);
    slot.declarations = declarations(file, lang, source);
    return slot.declarations;
  }

  function declarations(file: string, lang: string, source: string, position?: Position): TypedExport | null {
    if (lang === 'py') return pythonDeclarations(file, source, (name) => module(file, 'py', name, name.startsWith('.')), position);
    if (lang === 'lua') return luaDeclarations(file, source, position);
    if (lang === 'r') return rDeclarations(file, source, position);
    return typescript.fragment(file, lang, source, position);
  }

  return {
    module,
    invalidate() { cache.clear(); resolved.clear(); regions = new WeakMap<Region, TypedExport | null>(); },
    refresh() {
      resolved.clear();
      if ([...cache].some(([file, item]) => fileTime(file) !== item.mtime)) { cache.clear(); regions = new WeakMap<Region, TypedExport | null>(); }
    },
    declarations(a: Analysis, region: Region, file?: string | null) {
      if (!regions.has(region)) {
        const position = (off: number) => positionAt(a, region.start + off);
        const fileName = file ?? '<krasl>';
        regions.set(region, declarations(fileName, region.lang, a.src.slice(region.start, region.end), position));
      }
      return regions.get(region) ?? null;
    },
  };
}
