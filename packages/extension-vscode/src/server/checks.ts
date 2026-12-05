// Unused-symbol diagnostics, conservative type checks, inlay hints and code actions.
import * as path from 'node:path';
import {
  type Analysis, type Sym, type Call, resolve, classMembers, enclosingClassAt, regionAt, tokenAt, positionAt, refAt,
} from './analyzer';
import { BUILTINS } from './builtins';
import { jsGlobal } from './jsglobals';
import {
  type Type, inferFor, isCertain, show, callableParams, jsGlobalType, type ParamInfo,
} from './types';
import { KEYWORDS } from 'krasl-lexer';

export interface Issue {
  start: number;
  end: number;
  message: string;
  severity: 'error' | 'warning' | 'info' | 'hint';
  code: string;
  unnecessary?: boolean;
  /** offset of the declaration the issue is about */
  symStart?: number;
}

// ------------------------------------------------------------------ unused declarations

export function unusedIssues(a: Analysis): Issue[] {
  const out: Issue[] = [];
  for (const s of a.symbols) {
    if (!s.scope || s.exported || s.name.startsWith('_')) continue;
    if (!['constant', 'variable', 'import', 'function', 'class'].includes(s.kind)) continue;
    if (s.iter || s.catchVar || s.matchSubject || s.lambda) continue;
    // positional placeholders in list destructuring (`let [_, b] = ...` style) are intentional
    if (s.path && s.path.some((p) => typeof p === 'number')) continue;
    if (a.src.slice(s.start, s.end) !== s.name) continue; // default aliases sit on the module path
    if (s.kind === 'import' && s.use) {
      // `use r ggplot2` attaches the package; `use lua "x"` may only be wanted for its side effects
      if ((s.use.lang === 'r' || s.use.lang === 'lua') && s.use.name === null && s.start === s.use.specStart) continue;
    }
    if (regionAt(a, s.start)) continue;
    const refs = a.refsBySym.get(s) ?? [];
    const reads = refs.filter((r) => !r.write || !r.rhs);
    if (reads.length) continue;
    const message = s.kind === 'import' ? `'${s.name}' is imported but never used`
      : refs.length ? `'${s.name}' is assigned but never read`
        : s.kind === 'function' ? `function '${s.name}' is never called` : s.kind === 'class' ? `class '${s.name}' is never used` : `'${s.name}' is declared but never used`;
    out.push({ start: s.start, end: s.end, message, severity: 'hint', code: 'unused', unnecessary: true, symStart: s.start });
  }
  return out;
}

// ------------------------------------------------------------------ type checks

const NOT_CALLABLE = new Set(['int', 'float', 'num', 'str', 'bool', 'nil', 'list', 'set', 'dict', 'range', 'bigint']);
const OBJECT_PROTO = new Set(['toString', 'valueOf', 'hasOwnProperty', 'isPrototypeOf', 'propertyIsEnumerable', 'toLocaleString', 'constructor', '__proto__']);

export type CheckMode = 'off' | 'basic' | 'strict';

/** Callee type of a call record. */
export function calleeType(a: Analysis, c: Call): Type | null {
  const inf = inferFor(a);
  if (!c.name) return null;
  if (!c.dotted) return inf.identType(c.name, c.calleeStart);
  const recv = inf.receiverType(c.objStart, c.calleeStart);
  const m = inf.member(recv, c.name);
  return m ? m.type() : null;
}

function isLocalClassChain(a: Analysis, cls: Sym): boolean {
  for (let c: Sym | undefined = cls, k = 0; c && k < 20; k++) {
    if (!c.superName) return true;
    const sup: Sym | undefined = resolve(a, c.superName, c.start);
    if (!sup || sup.kind !== 'class') return false;
    c = sup;
  }
  return false;
}

/** Classes in this file that extend `cls` (directly or not). */
function subclasses(a: Analysis, cls: Sym): Sym[] {
  const out: Sym[] = [];
  for (const c of a.symbols) {
    if (c.kind !== 'class' || c === cls) continue;
    for (let p: Sym | undefined = c, k = 0; p && k < 20; k++) {
      const sup: Sym | undefined = p.superName ? resolve(a, p.superName, p.start) : undefined;
      if (sup === cls) { out.push(c); break; }
      p = sup && sup.kind === 'class' ? sup : undefined;
    }
  }
  return out;
}

export function typeIssues(a: Analysis, mode: CheckMode): Issue[] {
  if (mode === 'off') return [];
  const out: Issue[] = [];
  const inf = inferFor(a);
  const strict = mode === 'strict';
  const warn = (start: number, end: number, message: string, code: string) => out.push({ start, end, message, severity: 'warning', code });

  // calls: non-callable values, argument counts
  for (const c of a.calls) {
    if (!c.name || regionAt(a, c.open)) continue;
    if (!c.dotted && !c.optional) {
      const ref = refAt(a, c.calleeStart);
      const sym = ref?.sym;
      if (sym && (sym.kind === 'constant' || (strict && sym.kind === 'variable')) && !sym.annotation) {
        const t = inf.typeOfSym(sym);
        if (isCertain(t) && NOT_CALLABLE.has(t.k)) { warn(c.calleeStart, c.calleeEnd, `'${c.name}' is not callable: it is ${show(t)}`, 'not-callable'); continue; }
      }
    }
    let target: Sym | undefined;
    let targetA = a;
    if (!c.dotted) {
      const sym = refAt(a, c.calleeStart)?.sym;
      if (sym && (sym.kind === 'function' || sym.kind === 'class')) target = sym;
      else if (sym && sym.kind === 'import') {
        const t = inf.typeOfSym(sym);
        if (t.k === 'fn' && t.sym && t.a && (t.sym.kind === 'function')) { target = t.sym; targetA = t.a; }
        if (t.k === 'class') { target = t.sym; targetA = t.a; }
      }
    } else {
      const recv = inf.receiverType(c.objStart, c.calleeStart);
      if (recv.k === 'instance' || recv.k === 'class') {
        const m = classMembers(recv.a, recv.sym).find((s) => s.name === c.name);
        if (m && m.kind === 'method' && (recv.k === 'class') === !!m.isStatic) { target = m; targetA = recv.a; }
      }
    }
    if (!target) continue;
    let params = target.params;
    if (target.kind === 'class') {
      const init = classMembers(targetA, target).find((m) => m.name === 'init');
      if (!init) continue;
      params = init.params;
    }
    if (!params || params.some((p) => p.rest)) continue;
    if (c.args.some((x) => x.spread || /^\*\*/.test(a.src.slice(x.start, x.start + 2)))) continue;
    const positional = c.args.filter((x) => !x.name).length;
    const name = target.kind === 'class' ? target.name : `${target.name}()`;
    if (positional > params.length) {
      const extra = c.args.filter((x) => !x.name)[params.length];
      warn(extra.start, c.args[c.args.length - 1].end, `${name} takes ${params.length} argument${params.length === 1 ? '' : 's'}, but ${positional} were given`, 'arg-count');
      continue;
    }
    if (strict) {
      const names = new Set(params.map((p) => p.name));
      for (const x of c.args) if (x.name && !names.has(x.name)) warn(x.nameStart ?? x.start, x.end, `${name} has no parameter named '${x.name}'`, 'unknown-arg');
      const given = new Set(c.args.filter((x) => x.name).map((x) => x.name!));
      const missing = params.slice(positional).filter((p) => !p.default && !given.has(p.name));
      if (missing.length) warn(c.calleeStart, c.close, `${name} is missing argument${missing.length > 1 ? 's' : ''} ${missing.map((p) => `'${p.name}'`).join(', ')}`, 'arg-count');
    }
  }

  // members on closed shapes: dict literals that never escape, Krasl class instances
  const writtenMembers = new Set(a.members.filter((m) => m.write).map((m) => m.name));
  for (const m of a.members) {
    if (m.write || regionAt(a, m.start)) continue;
    // `x?.name`, `x.name?.y`, `x.name ?? d`: the code expects the member may be missing
    if (a.src.startsWith('?.', m.dot) || /^\s*(\?\.|\?\?)/.test(a.src.slice(m.end, m.end + 8))) continue;
    const recvText = a.src.slice(m.objStart, m.dot).trim();
    if (!/^[A-Za-z_]\w*$/.test(recvText)) continue;
    if (recvText === 'self') {
      const cls = enclosingClassAt(a, m.start);
      if (!cls || !isLocalClassChain(a, cls) || writtenMembers.has(m.name)) continue;
      const known = new Set(classMembers(a, cls).map((s) => s.name));
      for (const sub of subclasses(a, cls)) for (const s of classMembers(a, sub)) known.add(s.name);
      if (known.has('__getattr__') || known.has(m.name) || OBJECT_PROTO.has(m.name)) continue;
      warn(m.start, m.end, `'${m.name}' is not a field or method of ${cls.name}`, 'unknown-member');
      continue;
    }
    const ref = refAt(a, m.objStart);
    const sym = ref?.sym;
    if (!sym || sym.annotation || sym.path) continue;
    if (sym.kind === 'constant' && sym.init) {
      const t = inf.typeOfSym(sym);
      if (t.k === 'dict' && t.fields && !t.open && t.fields.size > 0) {
        // every use of the binding must be a member read on it (otherwise keys may be added elsewhere)
        const refs = a.refsBySym.get(sym) ?? [];
        const memberRecv = new Set(a.members.filter((x) => !x.write).map((x) => x.objStart));
        const closed = refs.every((r) => !r.foreign && memberRecv.has(r.start) && /^\s*\??\.\s*[A-Za-z_]/.test(a.src.slice(r.end, r.end + 40)));
        if (closed && !t.fields.has(m.name) && !OBJECT_PROTO.has(m.name)) {
          warn(m.start, m.end, `'${m.name}' does not exist on ${show(t)}`, 'unknown-member');
        }
        continue;
      }
    }
    if (sym.kind === 'constant' || sym.kind === 'variable') {
      const t = inf.typeOfSym(sym);
      if (t.k === 'instance' && t.a === a && isLocalClassChain(a, t.sym) && !writtenMembers.has(m.name)) {
        const known = new Set(classMembers(a, t.sym).map((s) => s.name));
        for (const sub of subclasses(a, t.sym)) for (const s of classMembers(a, sub)) known.add(s.name);
        if (!known.has(m.name) && !known.has('__getattr__') && !OBJECT_PROTO.has(m.name)) {
          warn(m.start, m.end, `'${m.name}' is not a field or method of ${t.sym.name}`, 'unknown-member');
        }
      } else if (strict && isCertain(t) && ['str', 'list', 'int', 'float', 'num', 'bool'].includes(t.k)) {
        if (!inf.member(t, m.name)) warn(m.start, m.end, `'${m.name}' does not exist on ${show(t)}`, 'unknown-member');
      }
    }
  }

  // strict: names that are not declared anywhere we can see
  if (strict) {
    for (const r of a.refs) {
      if (r.sym || r.foreign || BUILTINS.has(r.name) || jsGlobal(r.name) || KEYWORDS.has(r.name)) continue;
      warn(r.start, r.end, `cannot find name '${r.name}'`, 'undefined-name');
    }
  }
  return out;
}

// ------------------------------------------------------------------ inlay hints

export interface Hint { off: number; label: string; kind: 'type' | 'parameter'; padLeft?: boolean; padRight?: boolean }

const LITERAL = /^(-?\d[\d_]*(\.\d+)?([eE][+-]?\d+)?n?|"[^"{}]*"|'[^']*'|`[^`]*`|true|false|nil)$/;

export function inlayHints(a: Analysis, start: number, end: number, opts: { types: boolean; parameterNames: boolean }): Hint[] {
  const out: Hint[] = [];
  const inf = inferFor(a);
  if (opts.types) {
    for (const s of a.symbols) {
      if (s.start < start || s.start > end) continue;
      if ((s.kind !== 'constant' && s.kind !== 'variable') || !s.scope || !s.init || s.annotation || s.iter) continue;
      if (a.src.slice(s.start, s.end) !== s.name || regionAt(a, s.start)) continue;
      const initText = a.src.slice(s.init.start, s.init.end).trim();
      if (!s.path && (LITERAL.test(initText) || /^[A-Z]\w*\s*\(/.test(initText))) continue;
      const t = inf.typeOfSym(s);
      if (t.k === 'unknown' || t.k === 'any' || t.k === 'foreign' || t.k === 'module') continue;
      let label = show(t);
      if (label === 'unknown') continue;
      if (label.length > 48) label = label.slice(0, 47) + '…';
      out.push({ off: s.end, label: `: ${label}`, kind: 'type' });
    }
  }
  if (opts.parameterNames) {
    for (const c of a.calls) {
      if (c.open < start || c.open > end || !c.name || regionAt(a, c.open) || c.args.length === 0) continue;
      let t: Type | null = null;
      try { t = calleeType(a, c); } catch { t = null; }
      if (!t) continue;
      const sig = callableParams(t);
      if (!sig) continue;
      const params: ParamInfo[] = sig.params;
      const fromLibrary = (t.k === 'fn' && !!t.builtin) || t.k === 'jsfn' || t.k === 'js';
      if (fromLibrary && params.length <= 1) continue;
      for (let k = 0; k < c.args.length && k < params.length; k++) {
        const arg = c.args[k];
        if (arg.name || arg.spread) break;
        const p = params[k];
        const name = p.name.replace(/^\.\.\./, '');
        if (!/^[A-Za-z_$][\w$]*$/.test(name)) continue;
        const text = a.src.slice(arg.start, arg.end).trim();
        if (text === name || text.endsWith(`.${name}`) || text === `"${name}"`) { if (p.rest) break; continue; }
        out.push({ off: arg.start, label: `${p.rest ? '...' : ''}${name}:`, kind: 'parameter', padRight: true });
        if (p.rest) break;
      }
    }
  }
  return out;
}

// ------------------------------------------------------------------ code actions

export interface Edit { start: number; end: number; text: string }
export interface Action { title: string; kind: 'quickfix' | 'refactor.rewrite'; edits: Edit[]; uriEdits?: never; preferred?: boolean; diagnostic?: number }

/** Whole lines covering [start, end), including the newline. */
function lineSpan(a: Analysis, start: number, end: number): Edit {
  const ls = a.lineStarts[positionAt(a, start).line];
  const endLine = positionAt(a, end).line;
  const le = endLine + 1 < a.lineStarts.length ? a.lineStarts[endLine + 1] : a.src.length;
  return { start: ls, end: le, text: '' };
}

/** `let x = ...` -> `var x = ...` for "cannot reassign 'x'". */
export function fixLetReassign(a: Analysis, off: number, message: string): Action | null {
  const m = /cannot reassign '([^']+)'/.exec(message);
  if (!m) return null;
  const sym = resolve(a, m[1], off);
  if (!sym || sym.kind !== 'constant') return null;
  const head = a.src.slice(sym.declStart, sym.start);
  const k = head.search(/\blet\b/);
  if (k < 0) return null;
  return { title: `Change 'let ${sym.name}' to 'var ${sym.name}'`, kind: 'quickfix', preferred: true, edits: [{ start: sym.declStart + k, end: sym.declStart + k + 3, text: 'var' }] };
}

export function unusedFixes(a: Analysis, symStart: number): Action[] {
  const sym = a.symbols.find((s) => s.start === symStart);
  if (!sym) return [];
  const out: Action[] = [];
  const refs = a.refsBySym.get(sym) ?? [];
  if (sym.kind === 'import' && sym.use) {
    const siblings = a.symbols.filter((s) => s.use && s.declStart === sym.declStart);
    if (siblings.length <= 1) {
      out.push({ title: `Remove unused import '${sym.name}'`, kind: 'quickfix', preferred: true, edits: [lineSpan(a, sym.declStart, sym.declEnd)] });
    } else if (sym.importedName) {
      let s = sym.importedName.start, e = sym.end;
      const after = /^\s*,\s*/.exec(a.src.slice(e));
      if (after) e += after[0].length;
      else { const before = /\s*,\s*$/.exec(a.src.slice(0, s)); if (before) s -= before[0].length; }
      out.push({ title: `Remove unused import '${sym.name}'`, kind: 'quickfix', preferred: true, edits: [{ start: s, end: e, text: '' }] });
    }
    return out;
  }
  out.push({
    title: `Rename to '_${sym.name}' (mark as intentionally unused)`, kind: 'quickfix',
    edits: [{ start: sym.start, end: sym.end, text: `_${sym.name}` }, ...refs.map((r) => ({ start: r.start, end: r.end, text: `_${sym.name}` }))],
  });
  // removing the declaration is safe when it has no side effects and stands on its own lines
  if ((sym.kind === 'constant' || sym.kind === 'variable') && !sym.path && sym.init && refs.length === 0) {
    const init = a.src.slice(sym.init.start, sym.init.end).trim();
    const pure = LITERAL.test(init) || /^[A-Za-z_][\w.]*$/.test(init) || /^\[[^()]*\]$/.test(init) || /^\{[^()]*\}$/.test(init);
    const lineStart = a.lineStarts[positionAt(a, sym.declStart).line];
    const alone = /^\s*$/.test(a.src.slice(lineStart, sym.declStart)) && /^\s*(#.*)?(\n|$)/.test(a.src.slice(sym.init.end));
    if (pure && alone) out.push({ title: `Remove unused variable '${sym.name}'`, kind: 'quickfix', edits: [lineSpan(a, sym.declStart, sym.init.end)] });
  }
  if (sym.kind === 'function' && !refs.length && sym.declEnd > sym.declStart) {
    const lineStart = a.lineStarts[positionAt(a, sym.declStart).line];
    if (/^\s*$/.test(a.src.slice(lineStart, sym.declStart))) out.push({ title: `Remove unused function '${sym.name}'`, kind: 'quickfix', edits: [lineSpan(a, sym.declStart, sym.declEnd)] });
  }
  return out;
}

/** Insert `use "<rel>" { name }` (or add `name` to an existing `use` of that file). */
export function addImportAction(a: Analysis, docFile: string, name: string, exportFile: string, resolveSpec: (spec: string) => string | null): Action {
  let rel = path.relative(path.dirname(docFile), exportFile).replace(/\\/g, '/').replace(/\.(krasl|kr)$/, '');
  if (!rel.startsWith('.')) rel = './' + rel;
  const existing = a.root.symbols.filter((s) => { const f = s.use && s.use.lang === 'krasl' && s.use.name !== null ? resolveSpec(s.use.spec) : null; return !!f && path.normalize(f).toLowerCase() === path.normalize(exportFile).toLowerCase(); });
  if (existing.length) {
    const last = existing.reduce((x, y) => (y.end > x.end ? y : x));
    return { title: `Add '${name}' to the import from "${last.use!.spec}"`, kind: 'quickfix', preferred: true, edits: [{ start: last.end, end: last.end, text: `, ${name}` }] };
  }
  const uses = a.root.symbols.filter((s) => s.use);
  let at = 0;
  if (uses.length) {
    const lastUse = uses.reduce((x, y) => (y.declEnd > x.declEnd ? y : x));
    const line = positionAt(a, lastUse.declEnd).line;
    at = line + 1 < a.lineStarts.length ? a.lineStarts[line + 1] : a.src.length;
  } else {
    // after a shebang and the leading comment block
    const lines = a.src.split('\n');
    let k = 0;
    while (k < lines.length && (/^#!/.test(lines[k]) || /^\s*#/.test(lines[k]))) k++;
    at = k < a.lineStarts.length ? a.lineStarts[k] : a.src.length;
  }
  const prefix = at > 0 && a.src[at - 1] !== '\n' ? '\n' : '';
  return { title: `Add import: use "${rel}" { ${name} }`, kind: 'quickfix', preferred: true, edits: [{ start: at, end: at, text: `${prefix}use "${rel}" { ${name} }\n` }] };
}

/** `"a" + x + "b"` -> `"a{x}b"` when the cursor is on such a concatenation. */
export function concatToInterpolation(a: Analysis, off: number): Action | null {
  const toks = a.tokens;
  let k = toks.findIndex((t) => t.s <= off && off <= t.e);
  if (k < 0) return null;
  // walk to the start of the expression at this bracket depth
  const isStop = (t: (typeof toks)[number]) => t.t === 'eof' || (t.t === 'op' && ['=', ',', '(', '[', '{', ')', ']', '}', ';', '=>', '+=', 'return'].includes(String(t.v))) || (t.t === 'kw' && ['return', 'let', 'var', 'if', 'elif', 'while', 'in', 'and', 'or', 'not', 'yield'].includes(String(t.v)));
  let s = k;
  while (s > 0 && !isStop(toks[s - 1]) && !(toks[s].nl)) s--;
  let e = k;
  while (e + 1 < toks.length && !isStop(toks[e + 1]) && !toks[e + 1].nl) e++;
  // split at depth-0 `+`
  const operands: Array<[number, number]> = [];
  let depth = 0, segStart = s;
  for (let j = s; j <= e; j++) {
    const t = toks[j];
    if (t.t === 'op' && (t.v === '(' || t.v === '[' || t.v === '{')) depth++;
    else if (t.t === 'op' && (t.v === ')' || t.v === ']' || t.v === '}')) depth--;
    else if (depth === 0 && t.t === 'op' && t.v !== '+' && t.v !== '.' && t.v !== '?.') return null; // other operators: unclear precedence
    if (depth === 0 && t.t === 'op' && t.v === '+') { operands.push([segStart, j - 1]); segStart = j + 1; }
  }
  operands.push([segStart, e]);
  if (operands.length < 2 || operands.some(([x, y]) => y < x)) return null;
  const isPlainStr = (x: number, y: number) => x === y && toks[x].t === 'str' && a.src[toks[x].s] === '"' && !a.src.startsWith('"""', toks[x].s);
  const first = operands[0];
  if (!isPlainStr(first[0], first[1])) return null;
  if (!operands.some(([x, y]) => !isPlainStr(x, y))) return null;
  let out = '"';
  for (const [x, y] of operands) {
    if (isPlainStr(x, y)) out += a.src.slice(toks[x].s + 1, toks[x].e - 1);
    else {
      const text = a.src.slice(toks[x].s, toks[y].e);
      if (text.includes('\n') || /(^|[^\\])["]/.test(text) && /\{|\}/.test(text)) return null;
      out += `{${text}}`;
    }
  }
  out += '"';
  return { title: 'Convert to string interpolation', kind: 'refactor.rewrite', edits: [{ start: toks[s].s, end: toks[e].e, text: out }] };
}

/** Names used but not declared (candidates for "add import"). */
export function undefinedRefAt(a: Analysis, off: number): string | null {
  const r = refAt(a, off);
  if (!r || r.sym || r.foreign || BUILTINS.has(r.name) || jsGlobalType(r.name) || KEYWORDS.has(r.name)) return null;
  void tokenAt;
  return r.name;
}
