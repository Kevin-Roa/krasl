import type { JsGlobal, JsMember, JsType } from '../src/types/contracts.js';

interface Token { v: string; s: number; id?: boolean; doc: string | null }
interface TypeEntry {
  e: string[];
  g: string[];
  m: Map<string, Omit<JsMember, 'ro'> & { ro?: boolean }>;
  new: string[];
  call: string[];
  origin: string;
}
interface GlobalEntry { t?: string; f?: string[]; d?: string; origin: string }
// Generates src/types/js-globals.ts: a compact catalog of the JavaScript globals a Krasl
// program can use (Krasl compiles to JS), with members, signatures and one-line docs. The type
// checker (src/types) reads it the way TypeScript reads its lib .d.ts files.
//
// Source of truth: TypeScript's lib .d.ts files (ES2023 + DOM) and @types/node. TypeScript 7
// has no JavaScript compiler API, so this is a small, forgiving .d.ts reader that understands
// what those files use: interfaces (merged across files), `declare var/let/const/function/class`,
// namespaces and `declare module "x" { global { ... } }`.
//
//   node scripts/build-js-globals.ts
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const repo = path.resolve(root, '../..');
const nm = path.join(repo, 'node_modules');

function tsLibDir() {
  const dirs = [path.join(nm, 'typescript', 'lib')];
  const scoped = path.join(nm, '@typescript');
  if (fs.existsSync(scoped)) for (const d of fs.readdirSync(scoped)) dirs.push(path.join(scoped, d, 'lib'));
  for (const d of dirs) if (fs.existsSync(path.join(d, 'lib.es5.d.ts'))) return d;
  throw new Error('TypeScript lib .d.ts files not found (looked in typescript/lib and @typescript/*/lib)');
}

const lib = tsLibDir();
const esFiles = fs.readdirSync(lib).filter((f) => /^lib\.(es5|es20(1[5-9]|2[0-3])(\.\w+)?)\.d\.ts$/.test(f) && !/\.full\./.test(f));
const files = [
  ...esFiles.map((f) => ({ file: path.join(lib, f), origin: 'es' })),
  { file: path.join(lib, 'lib.dom.d.ts'), origin: 'dom' },
  { file: path.join(lib, 'lib.dom.iterable.d.ts'), origin: 'dom' },
];
const nodeTypes = path.join(nm, '@types', 'node');
if (fs.existsSync(nodeTypes)) {
  for (const f of ['globals.d.ts', 'process.d.ts', 'buffer.d.ts', 'timers.d.ts', 'console.d.ts', 'module.d.ts', 'url.d.ts', 'events.d.ts']) {
    if (fs.existsSync(path.join(nodeTypes, f))) files.push({ file: path.join(nodeTypes, f), origin: 'node' });
  }
}

// ------------------------------------------------------------------ tokenizer

function tokenize(src: string) {
  const toks: Token[] = [];
  let doc: string | null = null;
  let i = 0;
  const n = src.length;
  while (i < n) {
    const c = src[i];
    if (c === ' ' || c === '\t' || c === '\r' || c === '\n') { i++; continue; }
    if (c === '/' && src[i + 1] === '/') { while (i < n && src[i] !== '\n') i++; continue; }
    if (c === '/' && src[i + 1] === '*') {
      const j = src.indexOf('*/', i + 2);
      const text = src.slice(i, j < 0 ? n : j + 2);
      if (text.startsWith('/**')) doc = text;
      i = j < 0 ? n : j + 2;
      continue;
    }
    const start = i;
    if (c === '"' || c === "'" || c === '`') {
      i++;
      while (i < n && src[i] !== c) { if (src[i] === '\\') i++; i++; }
      i++;
      toks.push({ v: src.slice(start, i), s: start, doc: take() });
      continue;
    }
    if (/[A-Za-z_$]/.test(c)) {
      while (i < n && /[\w$]/.test(src[i])) i++;
      toks.push({ v: src.slice(start, i), s: start, id: true, doc: take() });
      continue;
    }
    if (/[0-9]/.test(c)) { while (i < n && /[\w.]/.test(src[i])) i++; toks.push({ v: src.slice(start, i), s: start, doc: take() }); continue; }
    if (src.startsWith('=>', i) || src.startsWith('...', i)) { const v = src.startsWith('=>', i) ? '=>' : '...'; i += v.length; toks.push({ v, s: start, doc: take() }); continue; }
    i++;
    toks.push({ v: c, s: start, doc: take() });
  }
  return toks;
  function take() { const d = doc; doc = null; return d; }
}

function cleanDoc(d: string | null) {
  if (!d) return undefined;
  let text = d.replace(/^\/\*\*|\*\/$/g, '').split('\n').map((l) => l.replace(/^\s*\* ?/, '')).join('\n');
  text = text.split(/\n\s*@/)[0].replace(/\{@link\s+([^}|]+)(\|[^}]*)?\}/g, '$1').trim();
  const para = text.split(/\n\s*\n/)[0].replace(/\s+/g, ' ').trim();
  if (!para) return undefined;
  const sentence = /^(.{20,220}?[.!?])(\s|$)/.exec(para);
  return (sentence ? sentence[1] : para).slice(0, 240);
}

// ------------------------------------------------------------------ parser

const types = new Map<string, TypeEntry>(); // name -> { e: [], g: [], m: Map, new: [], call: [], origin }
const globals = new Map<string, GlobalEntry>(); // name -> { t?: type text, f?: signatures, d?: doc, origin }

function typeEntry(name: string, origin: string) {
  let t = types.get(name);
  if (!t) { t = { e: [], g: [], m: new Map(), new: [], call: [], origin }; types.set(name, t); }
  return t;
}

const CLOSERS: Partial<Record<string, string>> = { '{': '}', '(': ')', '[': ']', '<': '>' };

class P {
  src: string;
  t: Token[];
  i: number;
  origin: string;

  constructor(src: string, toks: Token[], origin: string) { this.src = src; this.t = toks; this.i = 0; this.origin = origin; }
  peek(k = 0) { return this.t[this.i + k]; }
  next() { return this.t[this.i++]; }
  is(v: string, k = 0) { const x = this.t[this.i + k]; return !!x && x.v === v; }
  /** index of the token matching the bracket at i */
  match(i: number) {
    const open = this.t[i].v;
    const close = CLOSERS[open];
    let d = 0;
    for (let j = i; j < this.t.length; j++) {
      const v = this.t[j].v;
      if (v === open) d++;
      else if (v === close) { d--; if (d === 0) return j; }
      else if (open === '<' && v === '=>') continue;
    }
    return this.t.length - 1;
  }
  text(a: number, b: number) { return a > b ? '' : this.src.slice(this.t[a].s, this.t[b].s + this.t[b].v.length).replace(/\s+/g, ' ').trim(); }
  /** skip a statement: up to `;` at depth 0, or a balanced {...} block */
  skipStatement() {
    let d = 0;
    while (this.i < this.t.length) {
      const v = this.t[this.i].v;
      if (v === '{' || v === '(' || v === '[') d++;
      else if (v === '}' || v === ')' || v === ']') { d--; if (d < 0) return; if (d === 0 && v === '}') { this.i++; if (this.is(';')) this.i++; return; } }
      else if (v === ';' && d === 0) { this.i++; return; }
      this.i++;
    }
  }

  statements(prefix: string, end: number, inModule: boolean) {
    while (this.i < this.t.length && this.i < end) {
      const tok = this.peek();
      const doc = tok.doc;
      let v = tok.v;
      if (v === '}' ) return;
      if (v === 'export' || v === 'declare' || v === 'abstract') { this.i++; continue; }
      if (inModule) {
        // inside `declare module "x" { }` only `global { }` contributes globals
        if (v === 'global' && this.is('{', 1)) { const close = this.match(this.i + 1); this.i += 2; this.statements('', close, false); this.i = close + 1; continue; }
        this.skipStatement();
        continue;
      }
      if (v === 'interface') { this.interface(prefix); continue; }
      if (v === 'class') { this.klass(prefix, doc); continue; }
      if (v === 'var' || v === 'let' || v === 'const') { this.variable(prefix, doc); continue; }
      if (v === 'function') { this.func(prefix, doc); continue; }
      if (v === 'namespace' || (v === 'module' && this.peek(1)?.id)) {
        this.i++;
        let name = this.next().v;
        while (this.is('.')) { this.i++; name += '.' + this.next().v; }
        if (this.is('{')) { const close = this.match(this.i); this.i++; this.statements(prefix + name + '.', close, false); this.i = close + 1; }
        continue;
      }
      if (v === 'module' && this.peek(1) && /^["']/.test(this.peek(1).v)) {
        this.i += 2;
        if (this.is('{')) { const close = this.match(this.i); this.i++; this.statements('', close, true); this.i = close + 1; }
        continue;
      }
      if (v === 'global' && this.is('{', 1)) { const close = this.match(this.i + 1); this.i += 2; this.statements('', close, false); this.i = close + 1; continue; }
      this.skipStatement();
    }
  }

  generics() {
    if (!this.is('<')) return [];
    const close = this.match(this.i);
    const out = [];
    let depth = 0, expect = true;
    for (let j = this.i + 1; j < close; j++) {
      const v = this.t[j].v;
      if (v === '<' || v === '(' || v === '{' || v === '[') depth++;
      else if (v === '>' || v === ')' || v === '}' || v === ']') depth--;
      else if (v === ',' && depth === 0) expect = true;
      else if (expect && depth === 0 && this.t[j].id) { out.push(v); expect = false; }
    }
    this.i = close + 1;
    return out;
  }

  interface(prefix: string) {
    this.i++;
    const name = prefix + this.next().v;
    const entry = typeEntry(name, this.origin);
    const g = this.generics();
    if (g.length && !entry.g.length) entry.g = g;
    if (this.is('extends')) {
      this.i++;
      const start = this.i;
      while (this.i < this.t.length && !this.is('{')) this.i++;
      for (const part of this.text(start, this.i - 1).split(/,(?![^<]*>)/)) {
        const base = part.trim().replace(/<.*$/, '');
        if (base && !entry.e.includes(base)) entry.e.push(base);
      }
    }
    if (this.is('{')) this.members(entry);
  }

  klass(prefix: string, doc: string | null) {
    this.i++;
    const name = prefix + this.next().v;
    const entry = typeEntry(name, this.origin);
    const g = this.generics();
    if (g.length && !entry.g.length) entry.g = g;
    while (this.i < this.t.length && !this.is('{')) {
      if (this.is('extends')) { this.i++; const b = this.next().v; if (!entry.e.includes(b)) entry.e.push(b); continue; }
      this.i++;
    }
    const ctor = typeEntry(name + '$Constructor', this.origin);
    if (this.is('{')) this.members(entry, ctor);
    if (!ctor.new.length) ctor.new.push(`(): ${name}`);
    if (!prefix && !globals.has(name)) globals.set(name, { t: name + '$Constructor', d: cleanDoc(doc), origin: this.origin });
  }

  members(entry: TypeEntry, staticEntry?: TypeEntry) {
    const close = this.match(this.i);
    this.i++;
    while (this.i < close) {
      // one member: up to `;` or `,` at depth 0
      const start = this.i;
      const doc = this.t[start].doc;
      let d = 0;
      while (this.i < close) {
        const v = this.t[this.i].v;
        if (v === '{' || v === '(' || v === '[') d++;
        else if (v === '}' || v === ')' || v === ']') d--;
        else if ((v === ';' || v === ',') && d === 0) break;
        this.i++;
      }
      const end = this.i - 1;
      this.i++;
      if (end < start) continue;
      let text = this.text(start, end);
      let target = entry;
      if (/^static\s/.test(text)) { text = text.replace(/^static\s+/, ''); target = staticEntry ?? entry; }
      text = text.replace(/^(public|private|protected|abstract|declare)\s+/, '');
      addMember(target, text, cleanDoc(doc));
    }
    this.i = close + 1;
  }

  variable(prefix: string, doc: string | null) {
    this.i++;
    const name = prefix + this.next().v;
    let type = 'any';
    if (this.is(':')) {
      this.i++;
      if (this.is('{')) {
        const synthetic = `${name}$Type`;
        const entry = typeEntry(synthetic, this.origin);
        this.members(entry);
        type = synthetic;
      } else {
        const start = this.i;
        let d = 0;
        while (this.i < this.t.length) {
          const v = this.t[this.i].v;
          if (v === '{' || v === '(' || v === '[' || v === '<') d++;
          else if (v === '}' || v === ')' || v === ']' || v === '>') d--;
          else if ((v === ';' || v === ',') && d <= 0) break;
          if (d < 0) break;
          this.i++;
        }
        type = this.text(start, this.i - 1);
      }
    }
    if (this.is(';') || this.is(',')) this.i++;
    if (!globals.has(name) || globals.get(name)?.t === 'any') globals.set(name, { t: type, d: cleanDoc(doc), origin: this.origin });
  }

  func(prefix: string, doc: string | null) {
    this.i++;
    const name = prefix + this.next().v;
    const start = this.i;
    while (this.i < this.t.length && !this.is(';') && !this.is('{')) {
      if (this.is('(')) { this.i = this.match(this.i) + 1; continue; }
      this.i++;
    }
    const sig = this.text(start, this.i - 1);
    if (this.is('{')) this.i = this.match(this.i) + 1; else this.i++;
    const g = globals.get(name);
    if (g && g.f) { if (g.f.length < 3) g.f.push(sig); }
    else if (!g) globals.set(name, { f: [sig], d: cleanDoc(doc), origin: this.origin });
  }
}

function addMember(entry: TypeEntry, text: string, doc?: string) {
  let m;
  if (/^\[/.test(text)) return; // index signatures, [Symbol.iterator]
  if ((m = /^new\s*(.*)$/.exec(text)) && /^[<(]/.test(m[1])) { if (entry.new.length < 3) entry.new.push(m[1]); return; }
  if (/^[<(]/.test(text)) { if (entry.call.length < 3) entry.call.push(text); return; }
  if ((m = /^(?:readonly\s+)?(get|set)\s+([\w$]+)\s*\((.*?)\)\s*(?::\s*(.*))?$/.exec(text))) {
    const [, kind, name, , ret] = m;
    if (kind === 'set') { if (!entry.m.has(name)) entry.m.set(name, { k: 'p', t: 'any', d: doc }); return; }
    entry.m.set(name, { k: 'p', t: ret || 'any', d: doc ?? entry.m.get(name)?.d, ro: true });
    return;
  }
  if ((m = /^(readonly\s+)?([\w$]+|"[^"]+")(\?)?\s*(<.*?>)?\s*\((.*)$/.exec(text)) && !/^\w+\??\s*:/.test(text)) {
    const name = m[2].replace(/"/g, '');
    const sig = text.slice(text.indexOf(m[2]) + m[2].length).replace(/^\?/, '').trim();
    const prev = entry.m.get(name);
    if (prev && prev.k === 'm') { if ((prev.s ??= []).length < 3) prev.s.push(sig); if (!prev.d && doc) prev.d = doc; }
    else entry.m.set(name, { k: 'm', s: [sig], d: doc, o: m[3] ? 1 : undefined });
    return;
  }
  if ((m = /^(readonly\s+)?([\w$]+|"[^"]+")(\?)?\s*:\s*(.*)$/.exec(text))) {
    const name = m[2].replace(/"/g, '');
    if (!entry.m.has(name)) entry.m.set(name, { k: 'p', t: m[4], d: doc, ro: m[1] ? true : undefined, o: m[3] ? 1 : undefined });
  }
}

for (const { file, origin } of files) {
  const src = fs.readFileSync(file, 'utf8');
  const p = new P(src, tokenize(src), origin);
  p.statements('', Infinity, false);
}

// ------------------------------------------------------------------ prune: which types get member tables

const DOM_SEEDS = ['document', 'window', 'navigator', 'location', 'localStorage', 'sessionStorage', 'history', 'performance',
  'crypto', 'fetch', 'Response', 'Request', 'Headers', 'URL', 'URLSearchParams', 'Blob', 'File', 'FormData', 'Event',
  'CustomEvent', 'EventTarget', 'Element', 'HTMLElement', 'Node', 'NodeList', 'Storage', 'AbortController', 'AbortSignal',
  'TextEncoder', 'TextDecoder', 'WebSocket', 'Worker', 'structuredClone', 'requestAnimationFrame', 'alert', 'confirm', 'prompt',
  'queueMicrotask', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'atob', 'btoa', 'HTMLCanvasElement',
  'CanvasRenderingContext2D', 'HTMLInputElement', 'KeyboardEvent', 'MouseEvent', 'DOMParser', 'ReadableStream', 'console'];

const referenced = (text: string) => (String(text).match(/[A-Za-z_$][\w$.]*/g) ?? []);
const keep = new Set<string>();
function visit(name: string, depth: number) {
  const t = types.get(name);
  if (!t || keep.has(name)) return;
  keep.add(name);
  if (depth <= 0) return;
  const next = [...t.e];
  for (const m of t.m.values()) next.push(...referenced(m.t ?? ''), ...(m.s ?? []).flatMap((s) => referenced(s.replace(/^.*\)\s*:/, ''))));
  for (const s of [...t.new, ...t.call]) next.push(...referenced(s.replace(/^.*\)\s*:/, '')));
  for (const n of next) visit(n, depth - 1);
}
const DOM_SEED_SET = new Set(DOM_SEEDS);
for (const [name, g] of globals) {
  const domGlobal = g.origin === 'dom';
  if (domGlobal && !DOM_SEED_SET.has(name)) continue;
  const depth = domGlobal ? 1 : 3;
  for (const r of referenced(g.t ?? '')) visit(r, depth);
  for (const s of g.f ?? []) for (const r of referenced(s.replace(/^.*\)\s*:/, ''))) visit(r, depth - 1);
}
// interfaces that back Krasl values
for (const n of ['String', 'Number', 'Boolean', 'Array', 'ReadonlyArray', 'Object', 'Function', 'Promise', 'Map', 'Set', 'RegExp', 'Error', 'Date', 'Iterator', 'IterableIterator', 'BigInt']) visit(n, 2);

const out: { globals: Record<string, JsGlobal>; types: Record<string, JsType> } = { globals: {}, types: {} };
for (const [name, g] of [...globals].sort((a, b) => a[0].localeCompare(b[0]))) {
  if (name.includes('.')) continue; // namespace members are reached through their namespace type
  const e: JsGlobal = {};
  if (g.t) e.t = g.t.length > 200 ? 'any' : g.t;
  if (g.f) e.f = g.f.map((s) => s.slice(0, 220));
  if (g.d && (g.origin !== 'dom' || DOM_SEED_SET.has(name))) e.d = g.d;
  if (g.origin !== 'es') e.o = g.origin;
  out.globals[name] = e;
}
for (const name of [...keep].sort()) {
  const t = types.get(name);
  if (!t) continue;
  const e: JsType = { m: {} };
  if (t.e.length) e.e = t.e;
  if (t.g.length) e.g = t.g;
  if (t.new.length) e.new = t.new.map((s) => s.slice(0, 220));
  if (t.call.length) e.call = t.call.map((s) => s.slice(0, 220));
  const m: Record<string, JsMember> = {};
  for (const [k, v] of [...t.m].sort((a, b) => a[0].localeCompare(b[0]))) {
    const mm: JsMember = { k: v.k };
    if (v.t) mm.t = v.t.length > 160 ? 'any' : v.t;
    if (v.s) mm.s = v.s.map((s) => s.slice(0, 220));
    if (v.d) mm.d = v.d;
    if (v.ro) mm.ro = 1;
    if (v.o) mm.o = 1;
    m[k] = mm;
  }
  e.m = m;
  out.types[name] = e;
}
// namespaces (Intl, NodeJS, WebAssembly...): expose their members as a synthetic type
for (const [name, g] of globals) {
  if (!name.includes('.')) continue;
  const ns = name.slice(0, name.lastIndexOf('.'));
  const member = name.slice(ns.length + 1);
  const tn = `${ns}$Namespace`;
  out.types[tn] ??= { m: {} };
  out.types[tn].m[member] = g.f ? { k: 'm', s: g.f.map((s) => s.slice(0, 220)), d: g.d } : { k: 'p', t: g.t, d: g.d };
  if (!ns.includes('.') && !out.globals[ns]) out.globals[ns] = { t: tn };
}

// TypeScript intrinsics that the lib files do not declare
out.globals.globalThis ??= { t: 'any', d: 'The global object (`window` in browsers, `global` in Node.js).' };
out.globals.undefined ??= { t: 'undefined', d: 'The JavaScript `undefined` value (Krasl `nil` covers it).' };

const target = path.join(root, 'src', 'types', 'js-globals.ts');
const json = JSON.stringify(out);
// an ES module (plain Node ESM cannot import JSON without import attributes); JSON.parse of a
// string literal also loads faster than an object literal this size
fs.writeFileSync(target, `// Generated by scripts/build-js-globals.ts. Do not edit.\nconst catalog: unknown = JSON.parse(${JSON.stringify(json)});\nexport default catalog;\n`);
console.log(`wrote ${path.relative(process.cwd(), target)}: ${Object.keys(out.globals).length} globals, ${Object.keys(out.types).length} types, ${(json.length / 1024).toFixed(0)} KB (from ${files.length} .d.ts files in ${path.relative(repo, lib)} and @types/node)`);
