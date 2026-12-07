// Access to the JavaScript globals catalog (js-globals.js, generated from TypeScript's lib .d.ts
// files and @types/node by scripts/build-js-globals.mjs).
import catalog from './js-globals.js';

/** @typedef {import('./index.js').JsGlobal} JsGlobal */
/** @typedef {import('./index.js').JsType} JsType */
/** @typedef {import('./index.js').JsMember} JsMember */

const C = /** @type {{ globals: Record<string, JsGlobal>, types: Record<string, JsType> }} */ (catalog);
const has = Object.prototype.hasOwnProperty;

export function jsGlobal(name) {
  return has.call(C.globals, name) ? C.globals[name] : undefined;
}

export function jsGlobalNames() {
  return Object.keys(C.globals);
}

export function jsType(name) {
  return has.call(C.types, name) ? C.types[name] : undefined;
}

export function jsTypeNames() {
  return Object.keys(C.types);
}

/** Members of a catalog type, including inherited ones (`extends`). */
export function jsMembers(name) {
  const out = new Map();
  const seen = new Set();
  const visit = (n) => {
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

/** Split a signature `<T>(a: number, b?: string): R` into its parts. */
export function splitSig(sig) {
  let s = sig.trim();
  const generics = [];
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
export function splitTop(s, sep) {
  const out = [];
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
