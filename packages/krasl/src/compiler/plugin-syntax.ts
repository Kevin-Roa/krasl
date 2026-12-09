import type { LanguagePlugin, LanguageRegistry, LanguageSyntax, PluginScan } from '../language.js';
import { freeIdentifierSpans, scanForeign } from './foreign.js';

export interface PluginHole { name: string; start: number; end: number }
export interface ScopeSlot { name: string; find: string; parameter: string | null }
export interface SourceEdit { oldStart: number; oldEnd: number; newStart: number; newEnd: number }

export function pluginSyntax(plugin: Pick<LanguagePlugin, 'id' | 'syntax'> | undefined): LanguageSyntax {
  if (plugin?.syntax) return plugin.syntax;
  return { scan: 'js', extensions: plugin ? [`.${plugin.id}`] : [] };
}

export function resolvePluginPath(fromFile: string, spec: string, tag: string, extensions: readonly string[]) {
  if (!/^\.{1,2}(?:[/\\]|$)/.test(spec) && !/^(?:[A-Za-z]:)?[/\\]/.test(spec)) {
    throw new Error(`plugin file imports use a relative path ("./file"), not ${JSON.stringify(spec)}`);
  }
  const ext = /[.][^/\\]+$/.test(spec) ? '' : extensions.find((item) => item.slice(1).toLowerCase() === tag.toLowerCase()) ?? extensions[0] ?? '';
  const target = spec + ext;
  if (/^(?:[A-Za-z]:)?[/\\]/.test(target)) return target;
  let base = fromFile;
  if (base.startsWith('file:')) {
    base = decodeURIComponent(new URL(base).pathname);
    if (/^\/[A-Za-z]:\//.test(base)) base = base.slice(1);
  }
  const dir = /[/\\]/.test(base) ? base.slice(0, Math.max(base.lastIndexOf('/'), base.lastIndexOf('\\'))) : '.';
  const sep = dir.includes('\\') && !dir.includes('/') ? '\\' : '/';
  const parts = (dir || '.').split(/[/\\]/);
  for (const part of target.split(/[/\\]/)) {
    if (!part || part === '.') continue;
    if (part === '..') parts.pop();
    else parts.push(part);
  }
  return parts.join(sep);
}

export function lexerPlugins(registry: LanguageRegistry | undefined) {
  if (!registry) return undefined;
  return {
    has: (tag: string) => registry.get(tag) !== undefined,
    scan: (tag: string) => pluginSyntax(registry.get(tag)).scan,
  };
}

interface ScanOpts { stopAtClose?: boolean; stopAtAnyClose?: boolean }

/** Brace-aware scan used to find the end of a plugin block or line. */
export function scanPlugin(scan: PluginScan, src: string, start = 0, opts: ScanOpts = {}) {
  if (scan === 'js') return scanForeign('js', src, start, opts);
  return scanStyled(scan, src, start, opts);
}

export function pluginHoles(scan: PluginScan, source: string): PluginHole[] {
  if (scan === 'js') return freeIdentifierSpans('js', source);
  if (scan === 'mdx') return mdxHoles(source);
  if (scan === 'markup' || scan === 'md') return textHoles(source, scan === 'md');
  return scanStyled(scan, source, 0, {}).holes;
}

export function rewriteHoles(scan: PluginScan, source: string, holes: readonly PluginHole[]) {
  const edits: SourceEdit[] = [];
  const slots: ScopeSlot[] = [];
  let out = '';
  let cursor = 0;
  holes.forEach((hole, index) => {
    if (hole.start < cursor || hole.end > source.length) return;
    out += source.slice(cursor, hole.start);
    const token = holeToken(scan, index);
    const newStart = out.length;
    out += token.source;
    edits.push({ oldStart: hole.start, oldEnd: hole.end, newStart, newEnd: out.length });
    slots.push({ name: hole.name, find: token.find, parameter: token.parameter });
    cursor = hole.end;
  });
  return { source: out + source.slice(cursor), edits, slots };
}

export function mapOffset(offset: number, edits: readonly SourceEdit[]) {
  let delta = 0;
  for (const edit of edits) {
    if (offset < edit.newStart) return offset - delta;
    if (offset < edit.newEnd) return edit.oldStart;
    delta += (edit.newEnd - edit.newStart) - (edit.oldEnd - edit.oldStart);
  }
  return offset - delta;
}

function holeToken(scan: PluginScan, index: number) {
  const id = `__krasl_scope_${index}__`;
  if (scan === 'json' || scan === 'yaml' || scan === 'toml') {
    const find = `\uE000${index}\uE000`;
    return { source: JSON.stringify(find), find, parameter: null };
  }
  if (scan === 'css' || scan === 'scss') {
    const find = `var(--krasl-scope-${index})`;
    return { source: find, find, parameter: null };
  }
  if (scan === 'md' || scan === 'markup') {
    const find = `KRASLSCOPE${index}TOKEN`;
    return { source: find, find, parameter: null };
  }
  return { source: id, find: id, parameter: id };
}

const JSON_WORDS = new Set(['true', 'false', 'null']);
const YAML_WORDS = new Set(['true', 'false', 'null', 'yes', 'no', 'on', 'off', '~']);
const TOML_WORDS = new Set(['true', 'false', 'inf', 'nan']);

function scanStyled(scan: PluginScan, src: string, start: number, opts: ScanOpts) {
  const holes: PluginHole[] = [];
  let i = start;
  let depth = 0;
  const n = src.length;
  const lineComment = scan === 'yaml' || scan === 'toml' ? '#' : scan === 'scss' ? '//' : '';
  let lastNumber = false;
  const pushHole = (name: string, from: number, to: number) => {
    holes.push({ name, start: from, end: to });
    lastNumber = false;
  };
  while (i < n) {
    const c = src[i];
    const c2 = src[i + 1];
    if (c === ' ' || c === '\t' || c === '\r' || c === '\n') { i++; lastNumber = false; continue; }
    if ((scan === 'md' || scan === 'mdx') && (src.startsWith('```', i) || src.startsWith('~~~', i))) {
      const fence = src.slice(i, i + 3);
      const nl = src.indexOf('\n', i);
      const close = src.indexOf(`\n${fence}`, nl < 0 ? i : nl);
      i = close < 0 ? n : close + 1 + fence.length;
      lastNumber = false;
      continue;
    }
    if ((scan === 'md' || scan === 'mdx') && c === '`') {
      const j = src.indexOf('`', i + 1);
      i = j < 0 ? n : j + 1;
      lastNumber = false;
      continue;
    }
    if ((scan === 'css' || scan === 'scss') && c === '-' && c2 === '-') {
      i += 2;
      while (i < n && /[A-Za-z0-9_-]/.test(src[i])) i++;
      lastNumber = false;
      continue;
    }
    if (lineComment && src.startsWith(lineComment, i)) { while (i < n && src[i] !== '\n') i++; continue; }
    if ((scan === 'css' || scan === 'scss') && c === '/' && c2 === '*') {
      const j = src.indexOf('*/', i + 2);
      i = j < 0 ? n : j + 2;
      continue;
    }
    if (scan === 'md' || scan === 'markup' || scan === 'mdx') {
      if (src.startsWith('<!--', i)) {
        const j = src.indexOf('-->', i + 4);
        i = j < 0 ? n : j + 3;
        continue;
      }
    }
    if (c === '"' || c === "'" || (scan === 'toml' && (src.startsWith('"""', i) || src.startsWith("'''", i)))) {
      const q = src.startsWith('"""', i) || src.startsWith("'''", i) ? src.slice(i, i + 3) : c;
      i += q.length;
      while (i < n) {
        if (src[i] === '\\' && q !== "'") { i += 2; continue; }
        if (src.startsWith(q, i)) { i += q.length; break; }
        if (q.length === 1 && src[i] === '\n' && scan !== 'yaml') break;
        i++;
      }
      lastNumber = false;
      continue;
    }
    if (/[0-9]/.test(c)) {
      while (i < n && /[0-9A-Za-z_%.-]/.test(src[i])) i++;
      lastNumber = true;
      continue;
    }
    const ident = readIdent(scan, src, i);
    if (ident) {
      const next = src.slice(ident.end).match(/^[ \t]*(\S)?/);
      const after = next?.[1] ?? '';
      const key = (scan === 'yaml' && after === ':') || (scan === 'toml' && (after === '=' || after === '.'));
      const property = (scan === 'css' || scan === 'scss') && after === ':';
      const dotted = i > 0 && '.#@'.includes(src[i - 1]);
      const scalar = scan === 'yaml' || scan === 'toml';
      const glued = scalar && ((i > 0 && /[\w-]/.test(src[i - 1])) || /[\w-]/.test(src[ident.end] ?? ''));
      const word = scan === 'json' ? JSON_WORDS : scan === 'yaml' ? YAML_WORDS : scan === 'toml' ? TOML_WORDS : null;
      if (!key && !property && !dotted && !glued && !lastNumber && !ident.name.startsWith('--') && !word?.has(ident.name)) {
        pushHole(ident.name, i, ident.end);
      } else lastNumber = false;
      i = ident.end;
      continue;
    }
    if (c === '(' || c === '[' || c === '{') {
      depth++;
      i++;
      lastNumber = false;
      continue;
    }
    if (c === ')' || c === ']' || c === '}') {
      if (depth === 0 && (opts.stopAtAnyClose || (opts.stopAtClose && c === '}'))) return { tokens: [], end: i, depth, holes };
      depth = Math.max(0, depth - 1);
      i++;
      lastNumber = false;
      continue;
    }
    i++;
    lastNumber = false;
  }
  return { tokens: [], end: i, depth, holes, unterminated: !!opts.stopAtClose };
}

function readIdent(scan: PluginScan, src: string, i: number) {
  const css = scan === 'css' || scan === 'scss';
  const start = src[i] === '-' && css ? i + 1 : i;
  if (!/[A-Za-z_]/.test(src[start] ?? '')) return null;
  let j = start + 1;
  while (j < src.length && (css ? /[A-Za-z0-9_-]/.test(src[j]) : /[A-Za-z0-9_]/.test(src[j]))) j++;
  return { name: src.slice(i, j), end: j };
}

function mdxHoles(source: string): PluginHole[] {
  const holes: PluginHole[] = [];
  let i = 0;
  while (i < source.length) {
    if (source.startsWith('```', i) || source.startsWith('~~~', i)) {
      const fence = source.slice(i, i + 3);
      const nl = source.indexOf('\n', i);
      const close = source.indexOf(`\n${fence}`, nl < 0 ? i : nl);
      i = close < 0 ? source.length : close + 1 + fence.length;
      continue;
    }
    if (source[i] === '`') {
      const j = source.indexOf('`', i + 1);
      i = j < 0 ? source.length : j + 1;
      continue;
    }
    if (source[i] === '{') {
      const sub = scanForeign('js', source, i + 1, { stopAtClose: true });
      if (!sub.unterminated) {
        const expr = source.slice(i + 1, sub.end);
        for (const hole of freeIdentifierSpans('js', expr)) holes.push({ name: hole.name, start: i + 1 + hole.start, end: i + 1 + hole.end });
        i = sub.end + 1;
        continue;
      }
    }
    i++;
  }
  return holes;
}

function textHoles(source: string, markdown: boolean): PluginHole[] {
  const skipped: [number, number][] = [];
  const add = (re: RegExp) => {
    for (const match of source.matchAll(re)) if (match.index !== undefined) skipped.push([match.index, match.index + match[0].length]);
  };
  add(/<!--[\s\S]*?-->/g);
  if (markdown) {
    add(/```[\s\S]*?```/g);
    add(/~~~[\s\S]*?~~~/g);
    add(/`[^`\n]*`/g);
  }
  const holes: PluginHole[] = [];
  for (const match of source.matchAll(/\{([A-Za-z_][A-Za-z0-9_]*)\}/g)) {
    const index = match.index ?? 0;
    if (skipped.some(([from, to]) => index >= from && index < to)) continue;
    holes.push({ name: match[1], start: index, end: index + match[0].length });
  }
  return holes;
}
