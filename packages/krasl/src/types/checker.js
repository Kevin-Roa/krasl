// Type checking: diagnostics for a Krasl document.
//
// Two passes. The token pass works on the analyzer's tables, so it runs on half-typed code too:
// calling a value that is certainly not a function, too many arguments, members that do not exist
// on closed dicts and Krasl class instances, and (strict) undeclared names. The AST pass parses
// the whole file with the compiler's parser and checks it against the declared types, like
// TypeScript: assignments, arguments, returns, properties, operators, assertions, `implements`,
// type names and type arguments. It is skipped when the file does not parse (the syntax error is
// reported by the compiler).
import { Parser } from '../compiler/parser.js';
import { KEYWORDS } from '../compiler/lexer.js';
import { resolve, resolveType, refAt, regionAt, classMembers, enclosingClassAt, matchOpenBackIn } from './analyzer.js';
import { BUILTINS } from './builtins.js';
import { jsGlobal, jsType } from './jsglobals.js';
import { inferFor, getInferHost, namedParameter } from './infer.js';
import {
  NIL, deref, widen, isCertain, isLoose, isNumeric, hasNil, nonNil, parts, show, subst, union,
} from './model.js';
import { relation, assignable } from './relate.js';
import { resolveTypeNode, makeEnv } from './typeexpr.js';

/** @typedef {import('./index.js').Analysis} Analysis */
/** @typedef {import('./index.js').Sym} Sym */
/** @typedef {import('./index.js').Type} Type */
/** @typedef {import('./index.js').Issue} Issue */
/** @typedef {import('./index.js').CheckMode} CheckMode */
/** @typedef {import('./infer.js').Infer} Infer */
/** @typedef {{ type: string, pos: number, [key: string]: any }} Node */

const NOT_CALLABLE = new Set(['int', 'float', 'num', 'str', 'bool', 'nil', 'list', 'set', 'dict', 'range', 'bigint', 'tuple', 'namespace']);
const OBJECT_PROTO = new Set(['toString', 'valueOf', 'hasOwnProperty', 'isPrototypeOf', 'propertyIsEnumerable', 'toLocaleString', 'constructor', '__proto__']);

/**
 * All type diagnostics for an analysis.
 * @param {Analysis} a @param {CheckMode} mode @returns {Issue[]}
 */
export function typeIssues(a, mode) {
  if (mode === 'off') return [];
  /** @type {Issue[]} */
  const out = [];
  // a bug in one pass never fails the whole check (set KRASL_TYPES_DEBUG=1 to see it)
  const debug = (/** @type {unknown} */ e) => { if (globalThis.process?.env?.KRASL_TYPES_DEBUG) console.error(e); };
  try { tokenPass(a, mode, out); } catch (e) { debug(e); }
  try { astPass(a, mode, out); } catch (e) { debug(e); }
  // one diagnostic per place and kind (the passes overlap on purpose)
  const seen = new Set();
  return out.filter((i) => {
    const k = `${i.start}:${i.code}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  }).sort((x, y) => x.start - y.start);
}

// ------------------------------------------------------------------ token pass

/** @param {Analysis} a @param {Sym} cls */
function isLocalClassChain(a, cls) {
  for (let c = /** @type {Sym | undefined} */ (cls), k = 0; c && k < 20; k++) {
    if (!c.superName) return true;
    const sup = resolve(a, c.superName, c.start);
    if (!sup || sup.kind !== 'class') return false;
    c = sup;
  }
  return false;
}

/** Classes in this file that extend `cls` (directly or not). @param {Analysis} a @param {Sym} cls @returns {Sym[]} */
function subclasses(a, cls) {
  /** @type {Sym[]} */
  const out = [];
  for (const c of a.symbols) {
    if (c.kind !== 'class' || c === cls) continue;
    for (let p = /** @type {Sym | undefined} */ (c), k = 0; p && k < 20; k++) {
      const sup = p.superName ? resolve(a, p.superName, p.start) : undefined;
      if (sup === cls) { out.push(c); break; }
      p = sup && sup.kind === 'class' ? sup : undefined;
    }
  }
  return out;
}

/** @param {Analysis} a @param {CheckMode} mode @param {Issue[]} out */
function tokenPass(a, mode, out) {
  const inf = inferFor(a);
  const strict = mode === 'strict';
  const warn = (/** @type {number} */ start, /** @type {number} */ end, /** @type {string} */ message, /** @type {string} */ code) => out.push({ start, end, message, severity: 'warning', code });

  // calls: non-callable values, argument counts
  for (const c of a.calls) {
    if (!c.name || c.typeArgs || regionAt(a, c.open)) continue;
    if (!c.dotted && !c.optional) {
      const sym = refAt(a, c.calleeStart)?.sym;
      if (sym && (sym.kind === 'constant' || (strict && sym.kind === 'variable')) && !sym.annotation) {
        const t = widen(deref(inf.typeOfSym(sym)));
        if (isCertain(t) && NOT_CALLABLE.has(t.k)) { warn(c.calleeStart, c.calleeEnd, `'${c.name}' is not callable: it is ${show(inf.typeOfSym(sym))}`, 'not-callable'); continue; }
      }
    }
    /** @type {Sym | undefined} */
    let target;
    let targetA = a;
    if (!c.dotted) {
      const sym = refAt(a, c.calleeStart)?.sym;
      if (sym && (sym.kind === 'function' || sym.kind === 'class')) target = sym;
      else if (sym && sym.kind === 'import') {
        const t = deref(inf.typeOfSym(sym));
        if (t.k === 'fn' && t.sym && t.a && t.sym.kind === 'function') { target = t.sym; targetA = t.a; }
        if (t.k === 'class') { target = t.sym; targetA = t.a; }
      }
    } else {
      const recv = deref(inf.receiverType(c.objStart, c.calleeStart));
      if (recv.k === 'instance' || recv.k === 'class') {
        const m = classMembers(recv.a, recv.sym).find((s) => s.name === c.name);
        if (m && m.kind === 'method' && (recv.k === 'class') === !!m.isStatic) { target = m; targetA = recv.a; }
      }
    }
    if (!target || target.overloads?.length) continue;
    let params = target.params;
    if (target.kind === 'class') {
      const init = classMembers(targetA, target).find((m) => m.name === 'init');
      if (!init || init.overloads?.length) continue;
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
      const given = new Set(c.args.filter((x) => x.name).map((x) => /** @type {string} */ (x.name)));
      const missing = params.slice(positional).filter((p) => !p.default && !given.has(p.name));
      if (missing.length) warn(c.calleeStart, c.close, `${name} is missing argument${missing.length > 1 ? 's' : ''} ${missing.map((p) => `'${p.name}'`).join(', ')}`, 'arg-count');
    }
  }

  // members on closed shapes: dict literals that never escape, Krasl class instances
  const writtenMembers = new Set(a.members.filter((m) => m.write).map((m) => m.name));
  for (const m of a.members) {
    if (m.type || m.write || regionAt(a, m.start)) continue;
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
    const sym = refAt(a, m.objStart)?.sym;
    if (!sym || sym.annotation || sym.path) continue;
    if (sym.kind === 'constant' && sym.init) {
      const t = deref(inf.typeOfSym(sym));
      if (t.k === 'dict' && t.fields && !t.open && !t.decl && t.fields.size > 0) {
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
      const t = widen(deref(inf.typeOfSym(sym)));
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
}

// ------------------------------------------------------------------ AST pass

/** @param {Analysis} a @param {CheckMode} mode @param {Issue[]} out */
function astPass(a, mode, out) {
  /** @type {{ body: Node[] }} */
  let prog;
  try { prog = new Parser(a.src, '<check>', { languageRegistry: a.languageRegistry }).parseProgram(); } catch { return; }
  new AstChecker(a, mode, out).run(prog.body);
}

/**
 * @typedef {object} FnFrame
 * @property {Type | null} declared  declared return type (unwrapped for async functions)
 * @property {string} name
 */

class AstChecker {
  /** @param {Analysis} a @param {CheckMode} mode @param {Issue[]} out */
  constructor(a, mode, out) {
    this.a = a;
    this.inf = inferFor(a);
    this.strict = mode === 'strict';
    this.out = out;
    /** @type {FnFrame[]} */
    this.fns = [];
    /** @type {Map<number, Sym>} */
    this.symAt = new Map();
    for (const s of a.symbols) if (!this.symAt.has(s.start)) this.symAt.set(s.start, s);
  }

  /** @param {number} start @param {number} end @param {string} message @param {string} code @param {Issue['severity']} [severity] */
  report(start, end, message, code, severity = 'error') {
    if (regionAt(this.a, start)) return;
    this.out.push({ start, end: Math.max(end, start + 1), message, severity, code });
  }

  /** Index of the token starting at `off`, or -1. @param {number} off */
  tokenIndexAt(off) {
    const toks = this.a.tokens;
    let lo = 0, hi = toks.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (toks[mid].s < off) lo = mid + 1; else if (toks[mid].s > off) hi = mid - 1; else return mid;
    }
    return -1;
  }

  /** Start offset of an expression (call and member nodes sit at their `(` / `.`). @param {Node} n @param {number} base @returns {number} */
  startOf(n, base) {
    let cur = n;
    for (let k = 0; k < 50 && cur; k++) {
      const next = cur.callee ?? (cur.type === 'Member' || cur.type === 'Index' || cur.type === 'Slice' ? cur.object : null) ??
        (cur.type === 'Binary' || cur.type === 'Pipe' ? cur.left : null) ?? (cur.type === 'Cond' ? cur.test : null) ??
        (cur.type === 'As' || cur.type === 'Satisfies' || cur.type === 'NonNull' ? cur.expr : null) ?? (cur.type === 'Range' ? cur.start : null);
      if (!next || typeof next !== 'object' || typeof next.pos !== 'number') break;
      cur = next;
    }
    return base + Math.min(cur.pos, n.pos);
  }

  /** End offset of an expression: the end of its last token, including closing brackets. @param {Node} n @param {number} base */
  endOf(n, base) {
    if (typeof n.end === 'number') return base + n.end;
    let maxPos = n.pos;
    const visit = (/** @type {any} */ x, depth = 0) => {
      if (!x || typeof x !== 'object' || depth > 40) return;
      if (Array.isArray(x)) { for (const y of x) visit(y, depth + 1); return; }
      if (typeof x.type === 'string' && typeof x.pos === 'number' && !x.type.startsWith('T') && x.type !== 'Template') { if (x.pos > maxPos) maxPos = x.pos; }
      if (x.type === 'Template') { if (x.pos > maxPos) maxPos = x.pos; return; }
      for (const k in x) if (k !== 'type' && x[k] && typeof x[k] === 'object') visit(x[k], depth + 1);
    };
    visit(n);
    const toks = this.a.tokens;
    const first = this.tokenIndexAt(this.startOf(n, base));
    let j = this.tokenIndexAt(base + maxPos);
    if (j < 0 || first < 0) {
      const start = base + maxPos;
      const m = /^[\w$.]*/.exec(this.a.src.slice(start, start + 120));
      return start + Math.max(1, (m?.[0] ?? '').length);
    }
    // `a.b`: the member name after the last dot
    while (j + 1 < toks.length && toks[j].t === 'op' && (toks[j].v === '.' || toks[j].v === '?.')) j++;
    // closing brackets opened inside the expression
    while (j + 1 < toks.length && toks[j + 1].t === 'op' && [')', ']', '}'].includes(toks[j + 1].v) && matchOpenBackIn(toks, j + 1) >= first) j++;
    return toks[j].e;
  }

  /** @param {Node[]} body */
  run(body) { this.stmts(body, 0); }

  /** @param {Node[]} list @param {number} base */
  stmts(list, base) { for (const s of list ?? []) this.stmt(s, base); }

  /** @param {Node | null} b @param {number} base */
  block(b, base) { if (b && Array.isArray(b.body)) this.stmts(b.body, base); }

  /** @param {Node} s @param {number} base */
  stmt(s, base) {
    if (!s || typeof s !== 'object') return;
    switch (s.type) {
      case 'Let': {
        if (s.value) this.expr(s.value, base);
        if (s.typeAnn) this.checkTypeNode(s.typeAnn, base);
        const declared = s.typeAnn ? resolveTypeNode(s.typeAnn, makeEnv(this.inf, base)) : null;
        if (declared && s.value) this.checkAssign(s.value, base, declared);
        this.checkBinding(s.target, base, declared);
        return;
      }
      case 'Assign': {
        this.expr(s.value, base);
        const t = s.target;
        if (t.type === 'Ident') {
          const sym = resolve(this.a, t.name, base + t.pos);
          if (sym && s.op === '=' && (sym.kind === 'variable' || sym.kind === 'parameter') && sym.annotation) {
            const declared = this.inf.declaredType(sym);
            if (declared) this.checkAssign(s.value, base, declared);
          }
        } else if (t.type === 'Member') {
          this.expr(t.object, base);
          const recv = deref(this.inf.typeOf(t.object, base));
          const m = isCertain(recv) ? this.inf.member(recv, String(t.prop)) : undefined;
          if (m?.readonly) this.report(this.startOf(t, base), this.endOf(t, base), `Cannot assign to '${t.prop}' because it is a read-only property`, 'readonly');
          else if (m && s.op === '=' && (m.sym ? !!m.sym.annotation : recv.k === 'dict' && !!recv.decl)) this.checkAssign(s.value, base, m.type());
        } else if (t.type === 'Index') {
          this.expr(t.object, base);
          this.expr(t.index, base);
          const recv = deref(this.inf.typeOf(t.object, base));
          if ((recv.k === 'list' || recv.k === 'tuple') && recv.ro) this.report(base + t.pos, this.endOf(t, base), `Index signature in type '${show(recv)}' only permits reading`, 'readonly');
          if (recv.k === 'namespace') this.report(base + t.pos, this.endOf(t, base), `'${show(recv)}' only permits reading`, 'readonly');
        } else this.expr(t, base);
        return;
      }
      case 'ExprStmt': this.expr(s.expr, base); return;
      case 'ForeignStmt': this.foreignCall(s, base); return;
      case 'Return': {
        if (s.value) this.expr(s.value, base);
        const fn = this.fns[this.fns.length - 1];
        if (fn?.declared) {
          if (s.value) this.checkAssign(s.value, base, fn.declared);
          else if (!assignable(NIL, fn.declared, this.inf)) this.report(base + s.pos, base + s.pos + 6, `Type 'nil' is not assignable to type '${show(fn.declared)}'`, 'type-mismatch');
        }
        return;
      }
      case 'Throw': this.expr(s.value, base); return;
      case 'FnDecl': this.fn(s, base, this.symAt.get(base + s.namePos) ?? null); return;
      case 'Class': this.cls(s, base); return;
      case 'Namespace': this.block(s.body, base); return;
      case 'If': this.expr(s.test, base); this.block(s.cons, base); if (s.alt) { if (s.alt.type === 'If') this.stmt(s.alt, base); else this.block(s.alt, base); } return;
      case 'While': this.expr(s.test, base); this.block(s.body, base); return;
      case 'Loop': this.block(s.body, base); return;
      case 'For': this.expr(s.iter, base); this.block(s.body, base); return;
      case 'Try': this.block(s.block, base); this.block(s.handler, base); this.block(s.finalizer, base); return;
      case 'Defer': if (s.body?.type === 'Block') this.block(s.body, base); else this.expr(s.body, base); return;
      case 'Match': this.match(s, base); return;
      case 'TypeAlias': {
        for (const tp of s.typeParams ?? []) { if (tp.constraint) this.checkTypeNode(tp.constraint, base); if (tp.default) this.checkTypeNode(tp.default, base); }
        this.checkTypeNode(s.value, base);
        return;
      }
      case 'Interface': {
        for (const tp of s.typeParams ?? []) if (tp.constraint) this.checkTypeNode(tp.constraint, base);
        for (const e of s.extends ?? []) this.checkTypeNode(e, base);
        this.checkTypeNode({ type: 'TObject', pos: s.pos, members: s.members }, base);
        return;
      }
      case 'Use': this.use(s, base); return;
    }
  }

  /** @param {Node} s @param {number} base */
  match(s, base) {
    this.expr(s.subject, base);
    for (const arm of s.arms ?? []) {
      if (arm.guard) this.expr(arm.guard, base);
      if (arm.body?.type === 'DoExpr') this.block(arm.body.body, base);
      else if (arm.body) this.expr(arm.body, base);
    }
  }

  /** `use "./x" { Point }` where Point is a type: it must be imported with `type`. @param {Node} s @param {number} base */
  use(s, base) {
    if (!s.names) return;
    const host = getInferHost();
    for (const n of s.names) {
      const sym = this.a.symbols.find((x) => x.kind === 'import' && x.use?.spec === s.spec && x.name === n.as && x.declStart === base + s.pos);
      if (!sym) continue;
      const at = sym.importedName ?? { start: sym.start, end: sym.end };
      const target = host.followImport(this.a, sym);
      if (!target && s.lang !== 'krasl') {
        const mod = host.foreignModule?.(this.a, s.lang, s.spec) ?? (s.lang === 'ts' ? host.typeScriptModule?.(this.a, s.spec) : null);
        const entry = mod?.child(n.name);
        if (mod && !entry && (s.lang === 'ts' || n.typeOnly)) this.report(at.start, at.end, `Module '${s.spec}' has no exported member '${n.name}'`, 'unknown-export');
        else if (entry && !n.typeOnly && entry.type() && !entry.value()) this.report(at.start, at.end, `'${n.name}' is a type and must be imported with 'type'`, 'type-import');
        else if (entry && n.typeOnly && !entry.type() && !entry.names().length) this.report(at.start, at.end, `'${n.name}' refers to a value, but is being imported as a type`, 'value-as-type');
        continue;
      }
      if (n.typeOnly) continue;
      if (target?.sym && (target.sym.kind === 'type' || target.sym.kind === 'interface' || target.sym.use?.typeOnly)) {
        this.report(at.start, at.end, `'${n.name}' is a type and must be imported with 'type': use "${s.spec}" { type ${n.name} }`, 'type-import');
      }
    }
  }

  /**
   * A function declaration, method or lambda.
   * @param {Node} n @param {number} base @param {Sym | null} sym @param {string} [name]
   */
  fn(n, base, sym, name) {
    for (const signature of n.overloads ?? []) this.fn(signature, base, null, name);
    if (sym && n.decorators) this.decorators(n.decorators, base, this.inf.fnType(sym));
    if (sym?.overloads) {
      const implementation = this.inf.fnType(sym);
      for (const signature of implementation.overloads ?? []) {
        const map = new Map();
        signature.tparams?.forEach((p, i) => {
          const impl = implementation.tparams?.[i];
          if (impl) map.set(p.id, impl);
        });
        const actual = implementation.params ?? [];
        const exposed = signature.params ?? [];
        const required = (ps) => ps.filter((p) => !p.optional && !p.rest).length;
        const safe = required(actual) <= required(exposed) &&
          (actual.some((p) => p.rest) || (!exposed.some((p) => p.rest) && actual.length >= exposed.length)) &&
          exposed.every((p, i) => {
            const q = actual[i] ?? actual.find((x) => x.rest);
            if (q && !q.rest && !p.rest && !p.positionalOnly && (q.positionalOnly || p.name !== q.name)) return false;
            const from = p.type;
            const to = q?.type ? deref(q.type) : null;
            return !from || !to || assignable(subst(from, map), !p.rest && q?.rest && to.k === 'list' ? to.of : to, this.inf);
          });
        const a = implementation.ret(), b = subst(signature.ret(), map);
        const resultFits = n.kind === 'init' || isLoose(a) || isLoose(b) || assignable(b, a, this.inf) || assignable(a, b, this.inf);
        if (!safe || !resultFits) {
          const at = signature.sym ?? sym;
          this.report(at.start, at.end, `Overload for '${sym.name}' is incompatible with its implementation`, 'overload-implementation');
        }
      }
    }
    for (const tp of n.typeParams ?? []) { if (tp.constraint) this.checkTypeNode(tp.constraint, base); if (tp.default) this.checkTypeNode(tp.default, base); }
    for (const p of n.params ?? []) {
      if (p.typeAnn) this.checkTypeNode(p.typeAnn, base);
      const declared = p.typeAnn ? resolveTypeNode(p.typeAnn, makeEnv(this.inf, base)) : null;
      this.checkBinding(p.pattern, base, declared);
      if (p.default) {
        this.expr(p.default, base);
        if (declared) this.checkAssign(p.default, base, declared);
      }
    }
    if (n.ret) this.checkTypeNode(n.ret, base);
    /** @type {Type | null} */
    let declared = null;
    if (n.ret) {
      declared = resolveTypeNode(n.ret, makeEnv(this.inf, base));
      if (n.async) { const d = deref(declared); if (d.k === 'js' && d.name === 'Promise') declared = d.args?.[0] ?? null; }
    }
    if (declared && isLoose(declared)) declared = null;
    this.fns.push({ declared, name: name ?? n.name ?? 'fn' });
    try {
      const body = n.body;
      if (!body) return;
      if (body.foreign) {
        const actual = this.inf.jsxType(body.foreign, base, 'body');
        if (actual && declared && deref(declared).k !== 'nil') {
          this.checkAssign({ ...body.foreign, type: 'NativeLiteral', value: actual }, base, declared);
        }
        return;
      }
      if (body.expr) {
        this.expr(body.expr, base);
        if (declared && deref(declared).k !== 'nil') this.checkAssign(body.expr, base, declared);
        return;
      }
      const block = body.block ?? (body.type === 'Block' ? body : null);
      if (!block) return;
      this.stmts(block.body, base);
      // a `-> nil` function's last expression is not its result (like TypeScript's `void`)
      if (declared && n.kind !== 'init' && deref(declared).k !== 'nil') this.checkTail(block.body ?? [], base, declared, block);
    } finally { this.fns.pop(); }
    void sym;
  }

  /** Check defaults inside a binding pattern against the projected annotation. @param {Node | undefined} pattern @param {number} base @param {Type | null} declared */
  checkBinding(pattern, base, declared) {
    if (!pattern) return;
    if (pattern.type === 'DefaultPattern') {
      this.expr(pattern.value, base);
      if (declared && deref(declared).k !== 'nil') this.checkAssign(pattern.value, base, declared);
      this.checkBinding(pattern.target, base, declared ? nonNil(declared) : null);
    } else if (pattern.type === 'DictPattern') {
      for (const prop of pattern.props) {
        if (prop.rest) this.checkBinding(prop.value, base, null);
        else this.checkBinding(prop.value, base, declared ? this.inf.bindingType(declared, String(prop.key)) : null);
      }
    } else if (pattern.type === 'ListPattern') {
      pattern.elements.forEach((element, i) => {
        if (element?.type === 'Rest') this.checkBinding(element.arg, base, null);
        else this.checkBinding(element, base, declared ? this.inf.bindingType(declared, i) : null);
      });
    }
  }

  /**
   * The implicit return of a block body: the last expression (of every branch) must match the
   * declared type, and a body that can fall off the end returns nil.
   * @param {Node[]} stmts @param {number} base @param {Type} declared @param {Node} block
   */
  checkTail(stmts, base, declared, block) {
    const last = stmts[stmts.length - 1];
    const fallsOff = () => {
      if (assignable(NIL, declared, this.inf)) return;
      const at = base + (last?.pos ?? block.pos);
      this.report(at, at + 1, `Function lacks ending return statement and return type '${show(declared)}' does not include 'nil'`, 'missing-return');
    };
    if (!last) { fallsOff(); return; }
    switch (last.type) {
      case 'ExprStmt': this.checkAssign(last.expr, base, declared); return;
      case 'Return': case 'Throw': return;
      case 'If': {
        this.checkTail(last.cons?.body ?? [], base, declared, last.cons ?? last);
        if (!last.alt) fallsOff();
        else if (last.alt.type === 'If') this.checkTail([last.alt], base, declared, last.alt);
        else this.checkTail(last.alt.body ?? [], base, declared, last.alt);
        return;
      }
      case 'Match':
        for (const arm of last.arms ?? []) {
          if (arm.body?.type === 'DoExpr') this.checkTail(arm.body.body?.body ?? [], base, declared, arm.body);
          else if (arm.body) this.checkAssign(arm.body, base, declared);
        }
        return;
      case 'Loop': return;
      case 'ForeignStmt': {
        const actual = this.inf.jsxType(last, base, 'tail');
        if (actual) this.checkAssign({ ...last, type: 'NativeLiteral', value: actual }, base, declared);
        return;
      }
      case 'While': if (last.test?.type === 'Bool' && last.test.value) return; fallsOff(); return;
      case 'Try': {
        this.checkTail(last.block?.body ?? [], base, declared, last.block ?? last);
        if (last.handler) this.checkTail(last.handler.body ?? [], base, declared, last.handler);
        return;
      }
      default: fallsOff();
    }
  }

  /** @param {Node} n @param {number} base */
  cls(n, base) {
    const nameAt = base + n.pos + this.a.src.slice(base + n.pos).indexOf(n.name);
    const sym = this.symAt.get(nameAt);
    if (sym && n.decorators) this.decorators(n.decorators, base, this.inf.typeOfSym(sym));
    for (const tp of n.typeParams ?? []) if (tp.constraint) this.checkTypeNode(tp.constraint, base);
    if (n.superClass) this.expr(n.superClass, base);
    for (const t of n.superTypeArgs ?? []) this.checkTypeNode(t, base);
    for (const m of n.members ?? []) {
      if (m.kind === 'field') {
        if (m.typeAnn) this.checkTypeNode(m.typeAnn, base);
        if (m.value) {
          this.expr(m.value, base);
          if (m.typeAnn) this.checkAssign(m.value, base, resolveTypeNode(m.typeAnn, makeEnv(this.inf, base)));
        }
      } else {
        this.fn(m, base, this.symAt.get(base + m.namePos) ?? null, m.name);
      }
    }
    // implements
    if (sym && n.implements) {
      const self = this.inf.selfType(sym);
      for (const it of n.implements) {
        this.checkTypeNode(it, base);
        const target = resolveTypeNode(it, makeEnv(this.inf, base));
        if (isLoose(target)) continue;
        const why = relation(self, target, this.inf, { strict: this.strict });
        if (why !== null) {
          this.report(base + it.pos, base + (it.end ?? it.pos + 1), `Class '${n.name}' incorrectly implements '${show(target)}'${why ? `: ${why}` : ''}`, 'implements');
        }
      }
    }
  }

  /** @param {Node[]} decorators @param {number} base @param {Type} target */
  decorators(decorators, base, target) {
    for (const decorator of decorators) {
      this.expr(decorator, base);
      const callable = deref(this.inf.typeOf(decorator, base));
      if (isLoose(callable)) continue;
      const start = this.startOf(decorator, base), end = this.endOf(decorator, base);
      if (callable.k !== 'fn') {
        if (NOT_CALLABLE.has(widen(callable).k)) this.report(start, end, 'Decorator must be callable', 'decorator');
        continue;
      }
      const args = [target], named = new Map();
      const signature = this.inf.selectOverload(callable, args, named, null, this.strict);
      const params = signature?.params;
      if (!signature || (params && (!params.length || params.slice(1).some((p) => !p.optional && !p.rest)))) {
        this.report(start, end, 'Decorator must accept the decorated declaration as its argument', 'decorator');
        continue;
      }
      const map = this.inf.callMap(signature, args, named, null);
      const input = params?.[0]?.type;
      const expected = input ? deref(subst(input, map)) : null;
      const result = subst(signature.ret(), map);
      if ((expected && !assignable(target, params?.[0]?.rest && expected.k === 'list' ? expected.of : expected, this.inf, { strict: true })) ||
          !assignable(result, target, this.inf, { strict: true })) {
        this.report(start, end, `Decorator must accept and return a value compatible with '${show(target)}'`, 'decorator');
      }
    }
  }

  /**
   * Resolve a written type, reporting unknown names, wrong type arguments and constraint errors.
   * @param {Node} node @param {number} base
   */
  checkTypeNode(node, base) {
    resolveTypeNode(node, makeEnv(this.inf, base, (start, end, message, code) => {
      // unknown type names are warnings outside strict mode (annotations used to be unchecked)
      this.report(start, end, message, code, code === 'unknown-type' && !this.strict ? 'warning' : 'error');
    }));
  }

  /**
   * `value` must be assignable to `declared`.
   * @param {Node} value @param {number} base @param {Type} declared
   */
  checkAssign(value, base, declared) {
    if (!declared || isLoose(declared)) return;
    const actual = this.inf.literalTypeOf(value, base, declared);
    const why = relation(actual, declared, this.inf, { strict: this.strict });
    const start = this.startOf(value, base);
    if (why !== null) {
      this.report(start, this.endOf(value, base), `Type '${show(widenFresh(actual, declared))}' is not assignable to type '${show(declared)}'${why ? `: ${why}` : ''}`, 'type-mismatch');
      return;
    }
    this.excessProperties(value, base, declared);
  }

  /** Object literals may only name properties the declared object type has. @param {Node} value @param {number} base @param {Type} declared */
  excessProperties(value, base, declared) {
    let v = value;
    while (v.type === 'Paren') v = v.expr;
    if (v.type !== 'Dict') return;
    const targets = parts(nonNil(declared)).map(deref);
    if (!targets.length || !targets.every((t) => t.k === 'dict' && t.decl && !t.value && t.fields)) return;
    // a discriminated union: compare with the members the literal can be
    let cands = targets;
    for (const p of v.props ?? []) {
      if (p.spread || p.computed || p.value?.type !== 'Str') continue;
      const lt = { k: 'lit', base: 'str', v: p.value.value };
      const narrowed = cands.filter((t) => { const f = t.k === 'dict' ? t.fields?.get(String(p.key)) : undefined; return !f || assignable(/** @type {Type} */ (lt), f, this.inf); });
      if (narrowed.length) cands = narrowed;
    }
    if (v.props?.some((/** @type {any} */ p) => p.spread)) return;
    for (const p of v.props ?? []) {
      if (p.computed) continue;
      const key = String(p.key);
      if (cands.some((t) => t.k === 'dict' && t.fields?.has(key))) continue;
      const at = base + (p.value?.pos ?? v.pos);
      const keyAt = this.a.src.lastIndexOf(key, at);
      const start = keyAt >= base + v.pos ? keyAt : at;
      this.report(start, start + key.length, `Object literal may only specify known properties, and '${key}' does not exist in type '${show(declared)}'`, 'excess-property');
    }
  }

  // ---- expressions
  /** @param {Node} n @param {number} base */
  expr(n, base) {
    if (!n || typeof n !== 'object') return;
    const inf = this.inf;
    switch (n.type) {
      case 'Paren': case 'Await': case 'NonNull': this.expr(n.expr ?? n.arg, base); return;
      case 'Ident': this.ident(n, base); return;
      case 'Binary': this.binary(n, base); return;
      case 'Unary': {
        this.expr(n.arg, base);
        if (n.op === '-' || n.op === '+' || n.op === '~') {
          const t = widen(deref(inf.typeOf(n.arg, base)));
          if (isCertain(t) && !isNumeric(t) && t.k !== 'bigint' && t.k !== 'instance' && t.k !== 'tparam') {
            this.report(this.startOf(n, base), this.endOf(n, base), `Operator '${n.op}' cannot be applied to type '${show(t)}'`, 'operator');
          }
        }
        return;
      }
      case 'Cond':
        this.expr(n.test, base);
        inf.withFacts(inf.factsFrom(n.test, base, true), () => this.expr(n.cons, base));
        inf.withFacts(inf.factsFrom(n.test, base, false), () => this.expr(n.alt, base));
        return;
      case 'Member': this.expr(n.object, base); this.member(n, base); return;
      case 'Index': this.expr(n.object, base); this.expr(n.index, base); this.index(n, base); return;
      case 'Slice': this.expr(n.object, base); for (const k of ['start', 'end', 'step']) if (n[k]) this.expr(n[k], base); return;
      case 'Call': case 'New': this.call(n, base); return;
      case 'ForeignExpr': this.foreignCall(n, base); return;
      case 'Pipe': {
        this.expr(n.left, base);
        const r = n.right;
        if (r?.type === 'Call' && r.typeArgs && r.callee?.object?.type !== 'PipeHole') {
          const args = r.args.map((x) => x.value?.type === 'Ident' && x.value.name === '_' ? { ...x, value: n.left } : x);
          if (args.every((x, i) => x === r.args[i])) args.unshift({ value: n.left });
          this.call({ ...r, args }, base);
          return;
        }
        if (r?.type === 'Call') { if (r.callee?.type !== 'Member') this.expr(r.callee, base); for (const x of r.args ?? []) if (!(x.value?.type === 'Ident' && x.value.name === '_')) this.expr(x.value, base); }
        else if (r?.type !== 'Member') this.expr(r, base);
        return;
      }
      case 'List': for (const e of n.elements ?? []) this.expr(e.value, base); return;
      case 'Dict': for (const p of n.props ?? []) { if (p.keyExpr) this.expr(p.keyExpr, base); this.expr(p.value, base); } return;
      case 'ListComp': case 'DictComp':
        for (const c of n.clauses ?? []) this.expr(c.kind === 'for' ? c.iter : c.test, base);
        if (n.expr) this.expr(n.expr, base);
        if (n.key) this.expr(n.key, base);
        if (n.value) this.expr(n.value, base);
        return;
      case 'Range': this.expr(n.start, base); this.expr(n.end, base); return;
      case 'Template': for (const p of n.parts ?? []) if (p && typeof p === 'object' && p.expr) this.expr(p.expr, typeof p.pos === 'number' ? base + p.pos : base); return;
      case 'Lambda': this.fn(n, base, null, 'fn'); return;
      case 'If': case 'IfExpr': this.stmt({ ...n, type: 'If' }, base); return;
      case 'MatchExpr': this.match(n, base); return;
      case 'DoExpr': this.block(n.body, base); return;
      case 'As': case 'Satisfies': this.assertion(n, base); return;
      case 'Yield': if (n.arg) this.expr(n.arg, base); return;
    }
  }

  /** @param {Node} n @param {number} base */
  foreignCall(n, base) {
    const call = this.inf.directForeignCall({ ...n, end: this.endOf(n, base) - base }, base);
    if (call) this.call(call, base);
  }

  /** Types used as values. @param {Node} n @param {number} base */
  ident(n, base) {
    const sym = resolve(this.a, n.name, base + n.pos);
    if (!sym) return;
    const native = sym.foreignRegion && this.inf.foreignExport(sym);
    if (sym.kind === 'type' || sym.kind === 'interface' || sym.kind === 'typeParam' || (sym.kind === 'import' && sym.use?.typeOnly) ||
        (native && native.type() && !native.value())) {
      this.report(base + n.pos, base + n.pos + n.name.length, `'${n.name}' only refers to a type, but is being used as a value here`, 'type-as-value');
    }
  }

  /** @param {Node} n @param {number} base */
  binary(n, base) {
    const inf = this.inf;
    const op = n.op;
    if (op === 'and' || op === '&&' || op === 'or' || op === '||') {
      this.expr(n.left, base);
      inf.withFacts(inf.factsFrom(n.left, base, op === 'and' || op === '&&'), () => this.expr(n.right, base));
      return;
    }
    if (op === '??') {
      this.expr(n.left, base);
      inf.withFacts(inf.factsFrom({ type: 'Binary', pos: n.pos, op: '==', left: n.left, right: { type: 'Nil', pos: n.pos } }, base, true), () => this.expr(n.right, base));
      return;
    }
    this.expr(n.left, base);
    this.expr(n.right, base);
    const l = widen(deref(inf.typeOf(n.left, base))), r = widen(deref(inf.typeOf(n.right, base)));
    if (!isCertain(l) || !isCertain(r)) return;
    const overloadable = (/** @type {Type} */ t) => t.k === 'instance' || t.k === 'tparam' || t.k === 'js' || t.k === 'inter';
    if (overloadable(l) || overloadable(r)) return;
    const bad = () => this.report(this.startOf(n.left, base), this.endOf(n.right, base), `Operator '${op}' cannot be applied to types '${show(l)}' and '${show(r)}'`, 'operator');
    const num = (/** @type {Type} */ t) => isNumeric(t);
    switch (op) {
      case '-': case '/': case '//': case '%': case '**':
        if (!((num(l) && num(r)) || (l.k === 'bigint' && r.k === 'bigint'))) bad();
        return;
      case '*':
        if (!((num(l) && num(r)) || (l.k === 'bigint' && r.k === 'bigint') || ((l.k === 'str' || l.k === 'list') && num(r)) || (num(l) && (r.k === 'str' || r.k === 'list')))) bad();
        return;
      case '+': {
        const ok = (num(l) && num(r)) || l.k === 'str' || r.k === 'str' || (l.k === r.k && ['list', 'dict', 'bigint'].includes(l.k)) ||
          (l.k === 'list' && r.k === 'tuple') || (l.k === 'tuple' && (r.k === 'list' || r.k === 'tuple'));
        if (!ok && (this.strict || !(l.k === 'bool' || r.k === 'bool'))) bad();
        return;
      }
      case '<': case '>': case '<=': case '>=':
        if (!((num(l) && num(r)) || (l.k === 'str' && r.k === 'str') || (l.k === 'bigint' && (r.k === 'bigint' || num(r))) || (num(l) && r.k === 'bigint'))) bad();
        return;
      case '==': case '!=': case '===': case '!==': {
        if (l.k === 'nil' || r.k === 'nil') return;
        if (!assignable(l, r, inf) && !assignable(r, l, inf)) {
          this.report(this.startOf(n.left, base), this.endOf(n.right, base), `This comparison appears to be unintentional because the types '${show(l)}' and '${show(r)}' have no overlap`, 'no-overlap');
        }
      }
    }
  }

  /** @param {Node} n @param {number} base */
  member(n, base) {
    if (n.object?.type === 'PipeHole') return;
    const inf = this.inf;
    const recv = deref(inf.typeOf(n.object, base));
    const prop = String(n.prop);
    const propStart = this.a.src.indexOf(prop, base + n.pos);
    const at = propStart >= 0 ? propStart : base + n.pos;
    if (isLoose(recv)) return;
    if (!n.optional && hasNil(recv) && recv.k !== 'nil') {
      const rest = nonNil(recv);
      if (isCertain(rest) && (this.strict || this.declaredOptional(n.object, base))) {
        this.report(this.startOf(n.object, base), this.endOf(n.object, base), `'${this.a.src.slice(this.startOf(n.object, base), this.endOf(n.object, base))}' is possibly nil`, 'possibly-nil');
        return;
      }
    }
    if (recv.k === 'top') { this.report(this.startOf(n.object, base), this.endOf(n.object, base), `'${this.a.src.slice(this.startOf(n.object, base), this.endOf(n.object, base))}' is of type 'unknown'`, 'unknown-value'); return; }
    const t = deref(nonNil(recv));
    // `nil?.x` never evaluates the member
    if (t.k === 'never' || !isCertain(t) || inf.member(t, prop) || (t.k !== 'namespace' && OBJECT_PROTO.has(prop))) return;
    const w = widen(t);
    const declaredShape = parts(w).every((p) => {
      const d = deref(p);
      return (d.k === 'dict' && d.decl) || d.k === 'namespace' || d.k === 'instance' || d.k === 'foreignInstance' || d.k === 'tparam' || d.k === 'inter' ||
        (this.strict && ['str', 'list', 'tuple', 'int', 'float', 'num', 'bool', 'set', 'range'].includes(d.k));
    });
    if (!declaredShape) return;
    // an instance whose class defines `__getattr__`, or members added later (`obj.x = 1` elsewhere)
    if (parts(w).some((p) => { const d = deref(p); return d.k === 'instance' && !!inf.member(d, '__getattr__'); })) return;
    if (parts(w).some((p) => deref(p).k === 'instance') && this.a.members.some((m) => m.write && m.name === prop)) return;
    this.report(at, at + prop.length, `Property '${prop}' does not exist on type '${show(t)}'`, 'unknown-member');
  }

  /** Is `obj` a name declared with an optional type (`x: T?`)? @param {Node} obj @param {number} base */
  declaredOptional(obj, base) {
    if (obj.type === 'Ident') {
      const sym = resolve(this.a, obj.name, base + obj.pos);
      if (!sym || !sym.annotation) return false;
      const d = this.inf.declaredType(sym);
      return !!d && hasNil(d);
    }
    if (obj.type === 'Member') {
      const recv = deref(this.inf.typeOf(obj.object, base));
      const m = this.inf.member(recv, String(obj.prop));
      return !!m && (!!m.optional || (!!m.sym?.annotation && hasNil(m.type())) || (recv.k === 'dict' && !!recv.decl && hasNil(m.type())));
    }
    return false;
  }

  /** Tuple indexes out of range. @param {Node} n @param {number} base */
  index(n, base) {
    const t = deref(this.inf.typeOf(n.object, base));
    if (t.k !== 'tuple' || t.rest || n.optional) return;
    const i = deref(this.inf.typeOf(n.index, base));
    if (i.k === 'lit' && typeof i.v === 'number' && Number.isInteger(i.v) && (i.v >= t.of.length || i.v < -t.of.length)) {
      this.report(base + n.index.pos, this.endOf(n.index, base), `Tuple type '${show(t)}' of length ${t.of.length} has no element at index ${i.v}`, 'tuple-index');
    }
  }

  /** @param {Node} n @param {number} base */
  call(n, base) {
    const inf = this.inf;
    const callee = n.callee;
    if (callee?.type === 'Member') { this.expr(callee.object, base); this.member({ ...callee, optional: callee.optional || n.optional }, base); }
    else this.expr(callee, base);
    for (const x of n.args ?? []) this.expr(x.value, base);
    for (const type of n.typeArgs ?? []) this.checkTypeNode(type, base);
    const explicit = inf.explicitArgs(n, base);
    const argRange = n.typeArgRange ?? { start: callee.pos, end: callee.pos + 1 };
    const reportArgs = (message, code) => this.report(base + argRange.start, base + argRange.end, message, code);
    const spread = (n.args ?? []).some((/** @type {any} */ x) => x.spread || x.kwspread);
    /** @type {Type} */
    let f;
    if (callee?.type === 'Member') {
      const recv = inf.typeOf(callee.object, base);
      const m = inf.member(recv, String(callee.prop));
      if (!m) return;
      f = deref(m.type());
    } else f = deref(inf.typeOf(callee, base));
    // `f?.(x)` only calls a value that is not nil
    if (n.optional) f = deref(nonNil(f));
    if (f.k === 'never') return;
    if (f.k === 'class') {
      const signature = inf.constructorSignature(f);
      if (!signature || (!explicit && !signature.overloads && !signature.params?.some((p) => p.type))) return;
      f = signature;
    }
    // `Map()`: a JavaScript class that can only be constructed
    if (f.k === 'js' && !n.optional && n.type !== 'New') {
      const def = jsType(f.name);
      if (def?.new?.length && !def.call?.length) {
        const name = f.name.replace(/Constructor$/, '');
        this.report(this.startOf(callee, base), this.endOf(callee, base), `'${name}' is a class and must be called with 'new': new ${name}(...)`, 'needs-new');
        return;
      }
    }
    if (explicit) f = inf.catalogSignature(f, n.type === 'New') ?? f;
    if (f.k !== 'fn') {
      const w = widen(f);
      if (isCertain(w) && NOT_CALLABLE.has(w.k)) {
        this.report(this.startOf(callee, base), this.endOf(callee, base), `This expression is not callable: type '${show(f)}' has no call signatures`, 'not-callable');
      }
      return;
    }
    if (f.constructOnly && n.type !== 'New') {
      this.report(this.startOf(callee, base), this.endOf(callee, base), `'${f.name ?? 'This class'}' must be called with 'new'`, 'needs-new');
      return;
    }
    if (f.builtin) {
      if (explicit) reportArgs(`'${f.name ?? 'This callable'}' is not generic`, 'type-args');
      return;
    }
    if (f.foreign === 'lua' && (n.args ?? []).some((arg) => arg.name || arg.kwspread)) return;
    const argTypes = spread ? [] : (n.args ?? []).filter((x) => !x.name).map((x) => inf.literalTypeOf(x.value, base));
    /** @type {Map<string, Type>} */
    const named = new Map(spread ? [] : (n.args ?? []).filter((x) => x.name).map((x) => [x.name, inf.literalTypeOf(x.value, base)]));
    if (spread) {
      if (explicit && !f.overloads) inf.callMap(f, argTypes, named, explicit, reportArgs);
      return;
    }
    const selected = inf.selectOverload(f, argTypes, named, explicit, this.strict);
    if (!selected) {
      this.report(this.startOf(callee, base), this.endOf(n, base), `No overload of '${f.name ?? 'this callable'}' matches this call`, 'no-overload');
      return;
    }
    const fromOverload = !!f.overloads;
    f = selected;
    if (!f.params) {
      if (explicit) inf.callMap(f, argTypes, named, explicit, reportArgs);
      return;
    }
    const params = f.params;
    const positional = params.filter((p) => !p.keywordOnly && !p.keywordRest);
    /** @type {Array<{ node: Node, param: import('./index.js').ParamInfo, rest: boolean }>} */
    const bound = [];
    let i = 0;
    let extraPositional = false;
    for (const x of n.args ?? []) {
      if (x.name) {
        const p = namedParameter(params, x.name);
        if (p) bound.push({ node: x.value, param: p, rest: false });
        else if (f.foreign === 'py') this.report(this.startOf(x.value, base), this.endOf(x.value, base), `'${f.name ?? 'This Python function'}' has no keyword parameter '${x.name}'`, 'unknown-arg');
        continue;
      }
      const p = positional[i] ?? positional.find((p) => p.rest);
      if (!p) {
        extraPositional = true;
        if (!f.sym || explicit) this.report(this.startOf(x.value, base), this.endOf(x.value, base), `Expected ${positional.length} positional argument${positional.length === 1 ? '' : 's'}, but got ${argTypes.length}`, 'arg-count');
        break;
      }
      bound.push({ node: x.value, param: p, rest: !!p.rest });
      i++;
    }
    if ((!f.sym || explicit) && !fromOverload && !extraPositional) {
      const given = new Set((n.args ?? []).filter((/** @type {any} */ x) => x.name).map((/** @type {any} */ x) => x.name));
      const filled = new Set(positional.slice(0, i));
      const missing = params.filter((p) => !filled.has(p) && !p.optional && !p.rest && (!given.has(p.name) || p.positionalOnly));
      if (missing.length) this.report(this.startOf(callee, base), this.endOf(n, base), `Expected ${params.filter((p) => !p.optional && !p.rest).length} argument${params.length === 1 ? '' : 's'}, but got ${i + given.size}`, 'arg-count');
    }
    const map = inf.callMap(f, argTypes, named, explicit, reportArgs);
    for (const b of bound) {
      if (!b.param.type) continue;
      let expected = deref(b.param.type);
      if (b.rest && expected.k === 'list') expected = expected.of;
      expected = subst(expected, map);
      if (isLoose(expected)) continue;
      const actual = inf.literalTypeOf(b.node, base, expected);
      const why = relation(actual, expected, inf, { strict: this.strict });
      if (why !== null) {
        this.report(this.startOf(b.node, base), this.endOf(b.node, base), `Argument of type '${show(widenFresh(actual, expected))}' is not assignable to parameter of type '${show(expected)}'${why ? `: ${why}` : ''}`, 'arg-type');
      } else this.excessProperties(b.node, base, expected);
    }
    for (const tp of explicit ? [] : f.tparams ?? []) {
      const got = map.get(tp.id);
      if (!tp.bound || !got || !isCertain(got)) continue;
      const bound = subst(tp.bound, map);
      if (!assignable(got, bound, inf)) {
        this.report(this.startOf(callee, base), this.endOf(callee, base), `Type '${show(got)}' does not satisfy the constraint '${show(bound)}' of type parameter '${tp.name}'`, 'constraint');
      }
    }
  }

  /** `x as T` (the types must overlap) and `x satisfies T`. @param {Node} n @param {number} base */
  assertion(n, base) {
    this.expr(n.expr, base);
    if (n.asConst || !n.typeAnn) return;
    this.checkTypeNode(n.typeAnn, base);
    const target = resolveTypeNode(n.typeAnn, makeEnv(this.inf, base));
    const src = this.inf.literalTypeOf(n.expr, base, target);
    if (!isCertain(src) || !isCertain(target)) return;
    if (n.type === 'Satisfies') {
      const why = relation(src, target, this.inf, { strict: this.strict });
      if (why !== null) this.report(this.startOf(n.expr, base), this.endOf(n, base), `Type '${show(widenFresh(src, target))}' does not satisfy the expected type '${show(target)}'${why ? `: ${why}` : ''}`, 'satisfies');
      else this.excessProperties(n.expr, base, target);
      return;
    }
    const w = widen(src);
    if (!assignable(src, target, this.inf) && !assignable(target, w, this.inf) && !assignable(w, target, this.inf)) {
      this.report(this.startOf(n.expr, base), this.endOf(n, base), `Conversion of type '${show(w)}' to type '${show(target)}' may be a mistake because neither type sufficiently overlaps with the other; convert to 'unknown' first if this was intentional`, 'bad-cast');
    }
  }
}

/** A literal source type for a message: widened, except where the target is about literals. @param {Type} t0 @param {Type} target0 @returns {Type} */
function widenFresh(t0, target0, depth = 0) {
  const t = deref(t0), target = deref(target0);
  if (depth > 6) return widen(t);
  const tparts = parts(target).map(deref);
  if (tparts.some((p) => p.k === 'lit')) return t;
  if (t.k === 'dict' && t.fields) {
    const want = (/** @type {string} */ f) => union(...tparts.map((p) => (p.k === 'dict' ? p.fields?.get(f) ?? p.value : undefined)).filter((x) => !!x).map((x) => /** @type {Type} */ (x)));
    return { ...t, fields: new Map([...t.fields].map(([f, v]) => [f, widenFresh(v, want(f), depth + 1)])) };
  }
  if (t.k === 'list') return { ...t, of: widenFresh(t.of, tparts.find((p) => p.k === 'list')?.of ?? target, depth + 1) };
  if (t.k === 'tuple') { const tup = tparts.find((p) => p.k === 'tuple'); return { ...t, of: t.of.map((x, i) => widenFresh(x, tup?.of[i] ?? target, depth + 1)) }; }
  return widen(t);
}

void resolveType;
