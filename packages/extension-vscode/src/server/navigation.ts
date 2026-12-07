// References, rename, document highlights, call hierarchy and workspace symbols.
//
// Everything goes through `occurrences()`: the declaration of a symbol and every place that
// refers to it, in this file and (for exported declarations) in every workspace file that
// imports it with `use "./file" { name }` or reaches it as `alias.name`. Class members are
// followed through `self.x` and through receivers whose inferred type is an instance of the class.
import {
  type Analysis, type Sym, symbolAt, memberAt, scopeAt, classMembers, enclosingClassAt, resolve, wordAt, inferFor, exportedSymbols,
} from '@krasl/krasl/types';
import { type Workspace, resolveUseFile, pathToUri, samePath } from './workspace';
import { qualifierBefore, resolveTypePath } from './type-features';

export interface Doc { uri: string; file: string | null; a: Analysis }

export interface Occurrence {
  uri: string;
  a: Analysis;
  start: number;
  end: number;
  write: boolean;
  decl: boolean;
}

export type Target =
  | { kind: 'sym'; doc: Doc; sym: Sym }
  | { kind: 'member'; doc: Doc; cls: Sym; member: Sym };

/** Class whose members include `sym`, if `sym` is a class member. */
export function ownerClass(a: Analysis, sym: Sym): Sym | undefined {
  if (sym.scope) return undefined;
  return a.symbols.find((c) => c.kind === 'class' && c.children.includes(sym));
}

function isSubclassOf(a: Analysis, cls: Sym, base: Sym): boolean {
  for (let c: Sym | undefined = cls, k = 0; c && k < 20; k++) {
    if (c === base) return true;
    const sup: Sym | undefined = c.superName ? resolve(a, c.superName, c.start) : undefined;
    c = sup && sup.kind === 'class' ? sup : undefined;
  }
  return false;
}

export class Navigator {
  constructor(
    private ws: Workspace,
    private docFor: (file: string) => Doc | null,
    private docOfAnalysis: (analysis: Analysis) => Doc | null,
  ) {}

  /** Follow a Krasl named import (`use "./x" { name }`) to the exported declaration. */
  followImport(doc: Doc, sym: Sym): { doc: Doc; sym: Sym } | null {
    if (!sym.use || sym.use.lang !== 'krasl' || sym.use.name === null) return null;
    const file = resolveUseFile(doc.file, 'krasl', sym.use.spec);
    const other = file ? this.docFor(file) : null;
    if (!other) return null;
    const target = exportedSymbols(other.a.root).get(sym.use.name);
    return target ? { doc: other, sym: target } : null;
  }

  targetAt(doc: Doc, off: number): Target | null {
    const a = doc.a;
    const m = memberAt(a, off);
    if (m) {
      if (m.type) {
        const target = resolveTypePath(a, [...qualifierBefore(a, m.start), m.name], m.start);
        if (!target || 'entry' in target || !target.sym) return null;
        const destination = target.analysis === a ? doc : this.docOfAnalysis(target.analysis);
        return destination ? { kind: 'sym', doc: destination, sym: target.sym } : null;
      }
      const inf = inferFor(a);
      const recv = inf.receiverType(m.objStart, m.start);
      if (recv.k === 'instance' || recv.k === 'class') {
        const member = classMembers(recv.a, recv.sym).find((s) => s.name === m.name);
        const cls = member ? ownerClass(recv.a, member) : undefined;
        if (member && cls) {
          const d = recv.a === a ? doc : this.docOfAnalysis(recv.a);
          if (d) return { kind: 'member', doc: d, cls, member };
        }
      }
      if (recv.k === 'module' && recv.file) {
        const other = this.docFor(recv.file);
        const sym = other && exportedSymbols(other.a.root).get(m.name);
        if (other && sym) return { kind: 'sym', doc: other, sym };
      }
      if (recv.k === 'namespace') {
        const sym = inf.member(recv, m.name)?.sym;
        const other = recv.a === a ? doc : this.docOfAnalysis(recv.a);
        if (sym && other) return { kind: 'sym', doc: other, sym };
      }
      return null;
    }
    const hit = symbolAt(a, off);
    if (!hit) return null;
    const sym = hit.sym;
    const cls = ownerClass(a, sym);
    if (cls) return { kind: 'member', doc, cls, member: sym };
    if (sym.use && sym.use.lang === 'krasl' && sym.use.name !== null) {
      const onImported = sym.importedName && sym.importedName.start <= off && off <= sym.importedName.end;
      const aliased = sym.name !== sym.use.name;
      if (!aliased || onImported) {
        const f = this.followImport(doc, sym);
        if (f) return { kind: 'sym', doc: f.doc, sym: f.sym };
      }
    }
    return { kind: 'sym', doc, sym };
  }

  occurrences(t: Target, includeDecl = true): Occurrence[] {
    const out: Occurrence[] = [];
    const seen = new Set<string>();
    const add = (doc: Doc, start: number, end: number, write: boolean, decl: boolean) => {
      const key = `${doc.uri}:${start}`;
      if (seen.has(key)) return;
      seen.add(key);
      out.push({ uri: doc.uri, a: doc.a, start, end, write, decl });
    };
    if (t.kind === 'member') {
      const { doc, cls, member } = t;
      const a = doc.a;
      if (includeDecl) add(doc, member.start, member.end, true, true);
      if (member.paramSym) for (const r of a.refsBySym.get(member.paramSym) ?? []) add(doc, r.start, r.end, r.write, false);
      const inf = inferFor(a);
      for (const m of a.members) {
        if (m.name !== member.name) continue;
        const recvText = a.src.slice(m.objStart, m.dot).trim();
        let ok = false;
        if (recvText === 'self') {
          const c = enclosingClassAt(a, m.start);
          ok = !!c && (isSubclassOf(a, c, cls) || isSubclassOf(a, cls, c));
        } else {
          const recv = inf.receiverType(m.objStart, m.start);
          ok = (recv.k === 'instance' || recv.k === 'class') && recv.a === a && isSubclassOf(a, recv.sym, cls);
        }
        if (ok) add(doc, m.start, m.end, m.write, false);
      }
      return out;
    }
    const { doc, sym } = t;
    if (includeDecl) add(doc, sym.start, sym.end, true, true);
    if (includeDecl) for (const overload of sym.overloads ?? []) add(doc, overload.start, overload.end, true, true);
    for (const r of doc.a.refsBySym.get(sym) ?? []) add(doc, r.start, r.end, r.write, false);
    if (sym.kind === 'enumMember' || sym.scope?.owner?.kind === 'namespace') {
      const docs = [doc, ...this.ws.allFiles().map((f) => this.docFor(f)).filter((d): d is Doc => !!d && d.uri !== doc.uri)];
      for (const d of docs) {
        const inf = inferFor(d.a);
        for (const m of d.a.members) {
          if (m.name !== sym.name) continue;
          if (m.type) {
            const target = resolveTypePath(d.a, [...qualifierBefore(d.a, m.start), m.name], m.start);
            if (target && 'sym' in target && target.sym === sym) add(d, m.start, m.end, false, false);
            continue;
          }
          const recv = inf.receiverType(m.objStart, m.start);
          if (recv.k === 'namespace' && inf.member(recv, m.name)?.sym === sym) add(d, m.start, m.end, m.write, false);
        }
      }
    }
    // importers of an exported top-level declaration
    if (doc.file && sym.scope === doc.a.root && sym.exported) {
      for (const f of this.ws.allFiles()) {
        if (samePath(f, doc.file)) continue;
        const other = this.docFor(f);
        if (!other) continue;
        for (const imp of other.a.root.symbols) {
          if (!imp.use || imp.use.lang !== 'krasl') continue;
          const target = resolveUseFile(other.file, 'krasl', imp.use.spec);
          if (!target || !samePath(target, doc.file)) continue;
          if (imp.use.name === sym.name) {
            if (imp.importedName) add(other, imp.importedName.start, imp.importedName.end, false, false);
            if (imp.name === sym.name) for (const r of other.a.refsBySym.get(imp) ?? []) add(other, r.start, r.end, r.write, false);
          } else if (imp.use.name === null) {
            for (const m of other.a.members) {
              if (m.name === sym.name && other.a.src.slice(m.objStart, m.dot).trim() === imp.name) add(other, m.start, m.end, m.write, false);
            }
          }
        }
      }
    }
    return out;
  }

  /** Why a rename at `off` is refused, or null if it is allowed. */
  renameProblem(doc: Doc, off: number, t: Target | null): string | null {
    if (!t) {
      const w = wordAt(doc.a, off);
      return w ? `'${w.word}' is not a symbol declared in your code (built-ins and JavaScript globals cannot be renamed)` : 'nothing to rename here';
    }
    if (t.kind === 'sym') {
      const s = t.sym;
      if (s.use && s.use.name === null && s.start === s.use.specStart) return 'this name comes from the module path; add `as name` to the `use` statement to rename it';
      if (s.use && s.use.lang !== 'krasl' && s.use.name !== null && s.name === s.use.name) return `'${s.name}' is the name exported by the ${s.use.lang} module; import it with \`${s.name} as other\` instead`;
      if (s.use && s.use.lang === 'krasl' && s.use.name !== null && t.doc.a.root.symbols.includes(s)) return `cannot find the module that exports '${s.name}'`;
    }
    if (t.kind === 'member' && t.member.name === 'init') return "'init' is the constructor name";
    return null;
  }

  // ---- call hierarchy
  /** Function or method whose body contains `off` (null = module level). */
  enclosingFunction(a: Analysis, off: number): Sym | null {
    for (let s: ReturnType<typeof scopeAt> | null = scopeAt(a, off); s; s = s.parent) {
      if (s.owner && (s.owner.kind === 'function' || s.owner.kind === 'method')) return s.owner;
    }
    for (const sym of a.symbols) {
      if ((sym.kind === 'function' || sym.kind === 'method') && sym.bodyRange?.kind === 'foreign' && sym.bodyRange.start <= off && off <= sym.bodyRange.end) return sym;
    }
    return null;
  }

  /** Calls made inside a function body, to declarations we can resolve. */
  outgoing(doc: Doc, fn: Sym): Array<{ target: Sym; doc: Doc; ranges: Array<[number, number]> }> {
    const a = doc.a;
    const body = fn.bodyRange;
    if (!body) return [];
    const groups = new Map<Sym, { target: Sym; doc: Doc; ranges: Array<[number, number]> }>();
    const inf = inferFor(a);
    for (const c of a.calls) {
      if (c.open < body.start || c.open > body.end || !c.name) continue;
      if (this.enclosingFunction(a, c.calleeStart) !== fn) continue;
      let target: Sym | undefined;
      let tdoc: Doc = doc;
      if (!c.dotted) {
        target = resolve(a, c.name, c.calleeStart);
        if (target?.use) { const f = this.followImport(doc, target); if (f) { target = f.sym; tdoc = f.doc; } }
      } else {
        const recv = inf.receiverType(c.objStart, c.calleeStart);
        if (recv.k === 'instance' || recv.k === 'class') {
          target = classMembers(recv.a, recv.sym).find((s) => s.name === c.name);
          if (recv.a !== a) { const d = this.docOfAnalysis(recv.a); if (d) tdoc = d; }
        }
      }
      if (!target || !['function', 'method', 'class'].includes(target.kind)) continue;
      let g = groups.get(target);
      if (!g) groups.set(target, (g = { target, doc: tdoc, ranges: [] }));
      g.ranges.push([c.calleeStart, c.calleeEnd]);
    }
    return [...groups.values()];
  }

  /** Call sites of a function, grouped by the function they are in. */
  incoming(t: Target): Array<{ from: Sym | null; doc: Doc; ranges: Array<[number, number]> }> {
    const groups = new Map<string, { from: Sym | null; doc: Doc; ranges: Array<[number, number]> }>();
    for (const o of this.occurrences(t, false)) {
      const isCall = o.a.calls.some((c) => c.calleeStart === o.start);
      if (!isCall) continue;
      const doc = { uri: o.uri, file: null, a: o.a };
      const from = this.enclosingFunction(o.a, o.start);
      const key = `${o.uri}:${from ? from.start : -1}`;
      let g = groups.get(key);
      if (!g) groups.set(key, (g = { from, doc, ranges: [] }));
      g.ranges.push([o.start, o.end]);
    }
    return [...groups.values()];
  }

  // ---- workspace symbols
  workspaceSymbols(query: string, extra: Doc[]): Array<{ doc: Doc; sym: Sym; container?: string }> {
    const q = query.toLowerCase();
    const match = (name: string) => {
      if (!q) return true;
      const n = name.toLowerCase();
      let k = 0;
      for (const c of n) if (c === q[k]) k++;
      return k === q.length;
    };
    const out: Array<{ doc: Doc; sym: Sym; container?: string }> = [];
    const docs = new Map<string, Doc>();
    for (const d of extra) docs.set(d.uri, d);
    for (const f of this.ws.allFiles()) {
      const d = this.docFor(f);
      if (d && !docs.has(d.uri)) docs.set(d.uri, d);
    }
    for (const doc of docs.values()) {
      for (const s of doc.a.root.symbols) {
        if (s.kind === 'parameter') continue;
        if (match(s.name)) out.push({ doc, sym: s });
        if (s.kind === 'class') for (const m of s.children) if (match(m.name)) out.push({ doc, sym: m, container: s.name });
        if (out.length > 500) return out;
      }
    }
    return out;
  }
}

export function fileUri(file: string): string {
  return pathToUri(file);
}
