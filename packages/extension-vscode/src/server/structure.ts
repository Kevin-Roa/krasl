// Semantic tokens, folding ranges, selection ranges and document links.
import {
  type Analysis, type Sym, type SymKind, positionAt, wordAt, regionAt, BUILTINS, jsGlobal, BUILTIN_TYPE_NAMES,
} from '@krasl/krasl/types';
import { qualifierBefore, resolveTypePath, foreignDeclarationKind } from './type-features';

// ------------------------------------------------------------------ semantic tokens

export const TOKEN_TYPES = ['namespace', 'class', 'function', 'method', 'property', 'variable', 'parameter', 'type', 'interface', 'typeParameter', 'enum', 'enumMember'] as const;
export const TOKEN_MODIFIERS = ['declaration', 'readonly', 'defaultLibrary', 'static', 'async', 'foreign'] as const;
const T = Object.fromEntries(TOKEN_TYPES.map((t, k) => [t, k])) as Record<(typeof TOKEN_TYPES)[number], number>;
const M = Object.fromEntries(TOKEN_MODIFIERS.map((m, k) => [m, 1 << k])) as Record<(typeof TOKEN_MODIFIERS)[number], number>;

function typeOfKind(kind: SymKind): number {
  switch (kind) {
    case 'import': case 'namespace': return T.namespace;
    case 'enum': return T.enum;
    case 'enumMember': return T.enumMember;
    case 'class': return T.class;
    case 'function': return T.function;
    case 'method': return T.method;
    case 'field': case 'property': return T.property;
    case 'parameter': return T.parameter;
    case 'type': return T.type;
    case 'interface': return T.interface;
    case 'typeParam': return T.typeParameter;
    default: return T.variable;
  }
}

function modsOf(s: Sym): number {
  let m = 0;
  if (s.kind === 'constant' || s.kind === 'import' || s.kind === 'enumMember') m |= M.readonly;
  if (s.kind === 'foreign') m |= M.foreign;
  if (s.isStatic) m |= M.static;
  if (s.async) m |= M.async;
  return m;
}

/** Encoded LSP semantic tokens for a document. */
export function semanticTokens(a: Analysis): number[] {
  const entries: Array<[number, number, number, number]> = []; // start, length, type, modifiers
  const inForeign = (off: number) => !!regionAt(a, off);
  for (const r of a.regions) if (r.mode === 'plugin') entries.push([r.tokStart, r.tag.length, T.namespace, M.foreign]);
  for (const s of a.symbols) {
    if (s.end <= s.start || a.src.slice(s.start, s.end) !== s.name || inForeign(s.start)) continue;
    entries.push([s.start, s.end - s.start, typeOfKind(s.kind), modsOf(s) | M.declaration]);
  }
  for (const r of a.refs) {
    if (r.foreign) continue;
    if (r.sym) { entries.push([r.start, r.end - r.start, typeOfKind(r.sym.kind), modsOf(r.sym)]); continue; }
    const b = BUILTINS.get(r.name);
    if (b) { entries.push([r.start, r.end - r.start, b.value ? T.variable : T.function, M.defaultLibrary | (b.value ? M.readonly : 0)]); continue; }
    const g = jsGlobal(r.name);
    if (g) {
      const isClass = !!g.t && (/Constructor$|\$Type$/.test(g.t) || /^[A-Z]/.test(r.name) && /^[A-Z]/.test(g.t));
      entries.push([r.start, r.end - r.start, g.f ? T.function : isClass ? T.class : T.variable, M.defaultLibrary]);
    }
  }
  // builtin type names in annotations (`int`, `list`, `Partial`, ...)
  const builtinTypes = new Set(BUILTIN_TYPE_NAMES);
  const refStarts = new Set(a.refs.map((r) => r.start));
  const anns = [...a.annotations].sort((x, y) => x[0] - y[0]);
  let k = 0;
  for (const t of a.tokens) {
    while (k < anns.length && anns[k][1] <= t.s) k++;
    if (k >= anns.length) break;
    if (t.s < anns[k][0]) continue;
    if ((t.t === 'id' || (t.t === 'kw' && t.v === 'nil')) && builtinTypes.has(String(t.v)) && !refStarts.has(t.s)) {
      entries.push([t.s, t.e - t.s, T.type, M.defaultLibrary]);
    }
  }
  for (const m of a.members) {
    if (inForeign(m.start)) continue;
    if (m.type) {
      const target = resolveTypePath(a, [...qualifierBefore(a, m.start), m.name], m.start);
      const kind = target && ('entry' in target ? foreignDeclarationKind(target.entry) : target.sym?.kind);
      entries.push([m.start, m.end - m.start, typeOfKind(kind && kind !== 'value' ? kind : 'type'), 0]);
      continue;
    }
    const call = /^\s*\(/.test(a.src.slice(m.end, m.end + 8));
    entries.push([m.start, m.end - m.start, call ? T.method : T.property, 0]);
  }
  entries.sort((x, y) => x[0] - y[0]);
  const data: number[] = [];
  let prevLine = 0, prevChar = 0, lastStart = -1;
  for (const [start, length, type, mods] of entries) {
    if (start === lastStart) continue;
    lastStart = start;
    const p = positionAt(a, start);
    const dl = p.line - prevLine;
    const dc = dl === 0 ? p.character - prevChar : p.character;
    data.push(dl, dc, length, type, mods);
    prevLine = p.line;
    prevChar = p.character;
  }
  return data;
}

// ------------------------------------------------------------------ folding

export interface Fold { startLine: number; endLine: number; kind?: 'comment' | 'imports' | 'region' }

export function foldingRanges(a: Analysis): Fold[] {
  const out: Fold[] = [];
  const lineOf = (off: number) => positionAt(a, off).line;
  /** a range that ends with a closing delimiter on its own line keeps that line visible */
  const add = (start: number, end: number, kind?: Fold['kind']) => {
    const sl = lineOf(start);
    let el = lineOf(Math.max(start, end - 1));
    const closingLine = a.src.slice(a.lineStarts[el], end);
    if (/^\s*[}\])"'`]/.test(closingLine) && el > sl) el--;
    if (el > sl) out.push({ startLine: sl, endLine: el, kind });
  };
  const walk = (s: Analysis['root']) => {
    for (const c of s.children) {
      if (c.kind !== 'line') add(c.start, c.end);
      walk(c);
    }
  };
  walk(a.root);
  for (const r of a.regions) if (r.mode !== 'inline') add(r.tokStart, r.tokEnd);
  for (const [s, e] of a.strings) add(s, e);
  // comments: block comments, and runs of whole-line comments
  let run: [number, number] | null = null;
  const flush = () => { if (run && run[1] > run[0]) out.push({ startLine: run[0], endLine: run[1], kind: 'comment' }); run = null; };
  for (const [s, e, block] of a.comments) {
    if (block) { flush(); const sl = lineOf(s), el = lineOf(e); if (el > sl) out.push({ startLine: sl, endLine: el, kind: 'comment' }); continue; }
    const line = lineOf(s);
    const wholeLine = /^\s*$/.test(a.src.slice(a.lineStarts[line], s));
    if (!wholeLine) { flush(); continue; }
    if (run && run[1] === line - 1) run[1] = line; else { flush(); run = [line, line]; }
  }
  flush();
  // consecutive top-level `use` statements
  const uses = a.root.symbols.filter((s) => s.use).map((s) => lineOf(s.declStart)).sort((x, y) => x - y);
  let us = -1, ue = -1;
  for (const l of [...new Set(uses)]) {
    if (us >= 0 && l <= ue + 1) ue = l;
    else { if (ue > us) out.push({ startLine: us, endLine: ue, kind: 'imports' }); us = ue = l; }
  }
  if (ue > us) out.push({ startLine: us, endLine: ue, kind: 'imports' });
  return out;
}

// ------------------------------------------------------------------ selection ranges

const pairCache = new WeakMap<Analysis, Array<[number, number]>>();
function bracketPairs(a: Analysis): Array<[number, number]> {
  let pairs = pairCache.get(a);
  if (pairs) return pairs;
  pairs = [];
  const stack: number[] = [];
  for (const t of a.tokens) {
    if (t.t !== 'op') continue;
    if (t.v === '(' || t.v === '[' || t.v === '{') stack.push(t.s);
    else if (t.v === ')' || t.v === ']' || t.v === '}') {
      const s = stack.pop();
      if (s !== undefined) pairs.push([s, t.e]);
    }
  }
  pairCache.set(a, pairs);
  return pairs;
}

/** Nested ranges around `off`, innermost first. */
export function selectionChain(a: Analysis, off: number): Array<[number, number]> {
  const cands: Array<[number, number]> = [];
  const w = wordAt(a, off);
  if (w) cands.push([w.start, w.end]);
  for (const [s, e] of a.strings) if (s <= off && off <= e) { cands.push([s, e]); cands.push([s + 1, e - 1]); }
  for (const [s, e] of a.interps) if (s <= off && off <= e) cands.push([s, e], [s - 1, e + 1]);
  for (const [s, e] of bracketPairs(a)) if (s <= off && off <= e) { cands.push([s, e]); if (e - s > 2) cands.push([s + 1, e - 1]); }
  for (const r of a.regions) if (r.tokStart <= off && off <= r.tokEnd) { cands.push([r.start, r.end], [r.tokStart, r.tokEnd]); }
  for (const s of a.symbols) if (s.declStart <= off && off <= s.declEnd) cands.push([s.declStart, s.declEnd]);
  const line = positionAt(a, off).line;
  const ls = a.lineStarts[line], le = line + 1 < a.lineStarts.length ? a.lineStarts[line + 1] - 1 : a.src.length;
  const text = a.src.slice(ls, le);
  const lead = text.length - text.trimStart().length;
  const trail = text.length - text.trimEnd().length;
  if (le - trail > ls + lead) cands.push([ls + lead, le - trail]);
  cands.push([0, a.src.length]);
  const uniq = [...new Map(cands.filter(([s, e]) => s <= off && off <= e && e >= s).map((c) => [`${c[0]}:${c[1]}`, c])).values()];
  uniq.sort((x, y) => (x[1] - x[0]) - (y[1] - y[0]));
  const chain: Array<[number, number]> = [];
  for (const c of uniq) {
    const prev = chain[chain.length - 1];
    if (!prev || (c[0] <= prev[0] && c[1] >= prev[1] && (c[0] !== prev[0] || c[1] !== prev[1]))) chain.push(c);
  }
  return chain;
}
