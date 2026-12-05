// Access to the JavaScript globals catalog (src/server/js-globals.json, generated from
// TypeScript's lib .d.ts files and @types/node by scripts/build-js-globals.mjs).
import catalog from './js-globals.json';

export interface JsMember {
  /** p = property, m = method */
  k: 'p' | 'm';
  /** property type (TypeScript syntax) */
  t?: string;
  /** method signatures: `(x: number): number` */
  s?: string[];
  d?: string;
  ro?: 1;
  o?: 1;
}

export interface JsType {
  e?: string[];
  g?: string[];
  new?: string[];
  call?: string[];
  m: Record<string, JsMember>;
}

export interface JsGlobal {
  t?: string;
  f?: string[];
  d?: string;
  /** origin: dom | node (absent = ECMAScript) */
  o?: string;
}

const C = catalog as unknown as { globals: Record<string, JsGlobal>; types: Record<string, JsType> };
const has = Object.prototype.hasOwnProperty;

export function jsGlobal(name: string): JsGlobal | undefined {
  return has.call(C.globals, name) ? C.globals[name] : undefined;
}

export function jsGlobalNames(): string[] {
  return Object.keys(C.globals);
}

export function jsType(name: string): JsType | undefined {
  return has.call(C.types, name) ? C.types[name] : undefined;
}

/** Members of a catalog type, including inherited ones (`extends`). */
export function jsMembers(name: string): Map<string, { m: JsMember; owner: string }> {
  const out = new Map<string, { m: JsMember; owner: string }>();
  const seen = new Set<string>();
  const visit = (n: string) => {
    if (seen.has(n)) return;
    seen.add(n);
    const t = jsType(n);
    if (!t) return;
    for (const [k, m] of Object.entries(t.m)) if (!out.has(k)) out.set(k, { m, owner: n });
    for (const e of t.e ?? []) visit(e);
  };
  visit(name);
  return out;
}

export interface SigParam { name: string; label: string; optional: boolean; rest: boolean; type: string }
export interface SplitSig { generics: string[]; params: SigParam[]; paramsText: string; ret: string }

/** Split a signature `<T>(a: number, b?: string): R` into its parts. */
export function splitSig(sig: string): SplitSig {
  let s = sig.trim();
  const generics: string[] = [];
  if (s.startsWith('<')) {
    let depth = 0, k = 0;
    for (; k < s.length; k++) { if (s[k] === '<') depth++; else if (s[k] === '>' && s[k - 1] !== '=') { depth--; if (depth === 0) break; } }
    for (const g of splitTop(s.slice(1, k), ',')) { const name = /^\s*([\w$]+)/.exec(g)?.[1]; if (name) generics.push(name); }
    s = s.slice(k + 1).trim();
  }
  if (!s.startsWith('(')) return { generics, params: [], paramsText: '', ret: s.replace(/^:\s*/, '') || 'any' };
  let depth = 0, k = 0;
  for (; k < s.length; k++) { if ('([{<'.includes(s[k]) && !(s[k] === '<' && s[k - 1] === '=')) depth++; else if (')]}>'.includes(s[k]) && s[k - 1] !== '=') { depth--; if (depth === 0) break; } }
  const paramsText = s.slice(1, k);
  const ret = s.slice(k + 1).replace(/^\s*:\s*/, '').trim() || 'void';
  const params = splitTop(paramsText, ',').filter((p) => p.trim()).map((p) => {
    const text = p.trim();
    const m = /^(\.\.\.)?([\w$]+)(\?)?\s*(?::\s*([\s\S]*))?$/.exec(text);
    return m
      ? { name: m[2], label: text, optional: !!m[3], rest: !!m[1], type: (m[4] ?? 'any').trim() }
      : { name: text, label: text, optional: false, rest: false, type: 'any' };
  });
  return { generics, params, paramsText, ret };
}

/** Split at top-level separators (outside (), [], {}, <>). */
export function splitTop(s: string, sep: string): string[] {
  const out: string[] = [];
  let depth = 0, cur = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if ('([{'.includes(c) || (c === '<')) depth++;
    else if (')]}'.includes(c) || (c === '>' && s[i - 1] !== '=')) depth--;
    if (depth === 0 && s.startsWith(sep, i)) { out.push(cur); cur = ''; i += sep.length - 1; continue; }
    cur += c;
  }
  out.push(cur);
  return out;
}
