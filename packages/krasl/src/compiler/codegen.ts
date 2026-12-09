// Krasl code generator: AST -> JavaScript (ES module).
import jsxLanguage from '@krasl/lang-jsx';
import tsxLanguage from '@krasl/lang-tsx';
import { KraslSyntaxError } from './lexer.js';
import { freeIdentifiers, definedNames, isSingleJsExpression, returnLastJsExpression, LANG_ALIASES } from './foreign.js';
import { BUILTIN_NAMES } from './builtins-list.js';
import { transformLanguageEmbed } from './language-embed.js';
import type { CompiledEmbed } from './language-embed.js';
import { pluginHoles, pluginSyntax, resolvePluginPath } from './plugin-syntax.js';

import type {
  Argument, BindingPattern, Block, Expression, FunctionBody, IfStatement, LanguageEmbed, MatchPattern, Node,
  Parameter, Program, SourceLocation, Statement,
} from './ast.js';
import type { LanguagePlugin } from '../language.js';
import type { CompileOptions } from './options.js';
import type { TsTransform } from '../config-types.js';

type NodeOf<K extends Node['type']> = Extract<Node, { type: K }>;
type ScopeKind = 'module' | 'fn' | 'block' | 'class';
export interface Binding { kind: string; mutable?: boolean; jsLet?: boolean; redeclarable?: boolean; lang?: string; foreignTop?: boolean }
interface Context { topLevel?: boolean; implicitReturn?: boolean }
interface FunctionOptions { isAsync?: boolean | 0; line?: number; name?: string; isGen?: boolean; noImplicit?: boolean; superCall?: string | null }
interface FunctionFrame extends FunctionOptions { defers?: boolean; isComp?: boolean; iife?: boolean }
interface ForeignBlock { lang: string; code: string; mode: 'mod' | 'fn' | 'eval'; ins: string[]; outs: string[]; line: number; expr?: boolean; params?: boolean; top?: boolean }
interface BlockData { l: string; c: string; m: string; i: string[]; o: string[]; ln: number; e?: 1; p?: boolean }
type Sink = ((value: string) => string) | null;
type BlockExpression = NodeOf<'IfExpr' | 'MatchExpr' | 'DoExpr'>;
type ChainLink = NodeOf<'Member' | 'Index' | 'Call'>;
type MatchBinding = { name: string; access: string };
export interface CodeGenOptions extends CompileOptions {
  src?: string;
  tsTransform?: TsTransform | null;
  repl?: boolean;
  blockBase?: number;
  replScope?: ReadonlyMap<string, Binding>;
}

const JS_RESERVED = new Set(('break case catch class const continue debugger default delete do else enum export extends false finally for function if import in instanceof new null return super switch this throw true try typeof var void while with yield let static implements interface package private protected public await arguments eval undefined NaN Infinity').split(' '));

const REMOTE_LANGS = new Set(['py', 'r', 'lua']);

export function mangle(name: string) {
  return JS_RESERVED.has(name) ? `$${name}` : name;
}

class Scope {
  parent: Scope | null;
  kind: ScopeKind;
  vars: Map<string, Binding>;

  constructor(parent: Scope | null, kind: ScopeKind) {
    this.parent = parent;
    this.kind = kind; // 'module' | 'fn' | 'block' | 'class'
    this.vars = new Map();
  }
  lookup(name: string) {
    let s: Scope | null = this;
    while (s) {
      const v = s.vars.get(name);
      if (v) return { info: v, scope: s };
      s = s.parent;
    }
    return null;
  }
  get fnScope() { let s: Scope | null = this; while (s && s.kind !== 'fn' && s.kind !== 'module') s = s.parent; return s; }
}

export class CodeGen {
  opts: CodeGenOptions;
  file: string;
  src: string;
  lines: { text: string; line: number }[];
  ind: number;
  tmp: number;
  chainTemps: string[];
  blocks: (ForeignBlock | null)[];
  imports: string[];
  dependencies: Set<string> | null;
  pluginImports: Map<string, string> | null;
  pluginOutput: WeakMap<LanguageEmbed, string> | null;
  pluginCompiled: WeakMap<LanguageEmbed, CompiledEmbed> | null;
  usedBuiltins: Set<string>;
  scope: Scope;
  fnDepth: number;
  curLine: number;
  fnStack: FunctionFrame[];
  tsTransform: TsTransform | null;
  asyncLangs: Set<string>;
  usedLangs: Set<string>;
  useSpecs: [string, string][];
  embedded: Map<string, string>;
  blockBase: number;
  rootScope: Scope;
  repl: boolean;
  typeNames: Set<string>;
  rootLets = new Set<string>();
  kraslIds = new Set<string>();
  moduleBindings = new Set<string>();
  /** Names whose initializer is being compiled, so an embed cannot read the binding it defines. */
  initializing = new Set<string>();
  assignedIds = new Set<string>();
  foreignIds: Record<string, Set<string>> = {};
  implicitAsync = new Set<string>();
  usesJsx: boolean | undefined;

  constructor(opts: CodeGenOptions = {}) {
    this.opts = opts;
    this.file = opts.file || '<krasl>';
    this.src = opts.src || '';
    this.lines = [];
    this.ind = 0;
    this.tmp = 0;
    this.chainTemps = []; // temporaries of optional chains, declared once at the top of the output
    this.blocks = [];
    this.imports = [];
    this.dependencies = null;
    this.pluginImports = null;
    this.pluginOutput = null;
    this.pluginCompiled = null;
    this.usedBuiltins = new Set();
    this.scope = new Scope(null, 'module');
    this.fnDepth = 0;
    this.curLine = 1;
    this.fnStack = []; // info about the function being generated
    this.tsTransform = opts.tsTransform || null;
    this.asyncLangs = new Set(opts.asyncLangs || []);
    this.usedLangs = new Set();
    this.useSpecs = [];
    this.embedded = new Map();
    this.blockBase = opts.blockBase || 0;
    this.blocks = new Array(this.blockBase).fill(null);
    this.rootScope = this.scope;
    this.repl = !!opts.repl;
    /** names that only exist as types (erased) */
    this.typeNames = new Set();
    if (opts.replScope) for (const [k, v] of opts.replScope) this.scope.vars.set(k, { ...v, redeclarable: true });
  }

  // JS expression referring to binding `name` (REPL root bindings live on the persistent scope object)
  ref(name: string) {
    if (this.repl) {
      const found = this.scope.lookup(name);
      if (found && found.scope === this.rootScope) return `__s.${name}`;
    }
    return mangle(name);
  }
  isReplRoot() { return this.repl && this.scope === this.rootScope; }

  error(msg: string, node?: Partial<SourceLocation>) {
    return new KraslSyntaxError(msg, this.file, node?.line || 0, node?.col || 0, this.src);
  }

  // ---------- emission ----------
  emit(text: string, line?: number) {
    const pad = '  '.repeat(this.ind);
    const ln = line ?? this.curLine;
    for (const l of String(text).split('\n')) {
      this.lines.push({ text: pad + (MARK_RE.test(l) ? l : l + MARK + ln + MARK), line: ln });
    }
  }
  capture(fn: () => void) {
    const saved = this.lines, savedInd = this.ind;
    this.lines = []; this.ind = 0;
    try { fn(); return this.lines.map((l) => l.text).join('\n'); } finally { this.lines = saved; this.ind = savedInd; }
  }
  temp(prefix = 't') { return `__${prefix}${++this.tmp}`; }

  pushScope(kind: ScopeKind) { this.scope = new Scope(this.scope, kind); return this.scope; }
  popScope() { if (this.scope.parent) this.scope = this.scope.parent; }
  declare(name: string, info: Binding, node?: Partial<SourceLocation>) {
    const existing = this.scope.vars.get(name);
    if (existing && !existing.redeclarable && !info.redeclarable && !(this.repl && this.scope === this.rootScope)) {
      throw this.error(`'${name}' is already declared in this scope`, node);
    }
    this.scope.vars.set(name, info);
  }

  // ---------- pre-pass: identifier usage across the module ----------
  analyze(ast: Program) {
    // module-level let/var names: a builtin with the same name used before the binding (e.g.
    // `let values = values(d)`) is then read from __k.builtins instead of being destructured
    this.rootLets = new Set();
    this.moduleBindings = new Set();
    for (const st of ast.body) {
      if (st.type === 'Let' && st.target) for (const n of patternNames(st.target)) { this.rootLets.add(n); this.moduleBindings.add(n); }
      if (st.type === 'FnDecl' || st.type === 'Class' || st.type === 'Enum' || st.type === 'Namespace' || st.type === 'TypeAlias' || st.type === 'Interface') this.moduleBindings.add(st.name);
      if (st.type === 'Use') for (const name of this.useBindingNames(st)) this.moduleBindings.add(name);
    }
    const kraslIds = new Set<string>();
    const assigned = new Set<string>();
    // names that only exist as types (type aliases, interfaces, `use ... { type X }`): erased
    for (const st of ast.body) {
      const d = st.type === 'ExportNames' ? null : st;
      if (d && (d.type === 'TypeAlias' || d.type === 'Interface')) this.typeNames.add(d.name);
      if (d && d.type === 'Use' && d.names) for (const n of d.names) if (n.typeOnly) this.typeNames.add(n.as);
    }
    const foreignIds: Record<string, Set<string>> = {}; // lang -> Set
    const visit = (value: unknown) => {
      if (!value || typeof value !== 'object') return;
      if (Array.isArray(value)) { value.forEach(visit); return; }
      const n = value as Node;
      switch (n.type) {
        case 'Ident': kraslIds.add(n.name); break;
        case 'Assign': if (n.target.type === 'Ident') assigned.add(n.target.name); break;
        // type assertions are erased: `x as T`, `x satisfies T` and `x!` evaluate to `x`
        case 'As': case 'Satisfies': case 'NonNull': visit(n.expr); return;
        case 'TypeAlias': case 'Interface': return;
        case 'ForeignStmt': case 'ForeignExpr': {
          const ids = freeIdentifiers(n.lang, n.code);
          (foreignIds[n.lang] ||= new Set());
          ids.forEach((i) => foreignIds[n.lang].add(i));
          break;
        }
        case 'FnDecl': case 'Lambda':
          if (n.body?.foreign) {
            const { lang, code } = n.body.foreign;
            const names = foreignIds[lang] ??= new Set();
            for (const id of freeIdentifiers(lang, code)) names.add(id);
          }
          break;
      }
      for (const child of Object.values(n)) visit(child);
    };
    visit(ast);
    this.kraslIds = kraslIds;
    this.assignedIds = assigned;
    this.foreignIds = foreignIds;
  }

  isNeededOutput(lang: string, name: string) {
    if (this.repl) return true; // later REPL inputs may use anything
    if (this.kraslIds.has(name)) return true;
    for (const l in this.foreignIds) if (l !== lang && this.foreignIds[l].has(name)) return true;
    // JS/TS blocks are inlined: anything they reference must exist as a JS binding
    return false;
  }

  // ---------- program ----------
  generate(ast: Program) {
    this.analyze(ast);
    this.findImplicitAsync(ast);
    const stmts = ast.body;
    const last = stmts.at(-1);
    if (this.repl && last?.type === 'ExprStmt') {
      this.genStatements(stmts.slice(0, -1), { topLevel: true });
      this.curLine = last.line;
      if (this.isBlockExpr(last.expr)) { this.fnStack.push({}); this.genInto(last.expr, (v) => `return ${v};`); this.fnStack.pop(); }
      else this.emit(`return ${this.expr(last.expr)};`, last.line);
    } else this.genStatements(stmts, { topLevel: true });
    const body = this.lines.map((l) => l.text).join('\n');
    const header = [];
    const blockData = this.blocks.slice(this.blockBase).filter((b) => b !== null).map((b) => {
      const o: BlockData = { l: b.lang, c: b.code, m: b.mode, i: b.ins, o: b.outs, ln: b.line };
      if (b.expr) o.e = 1;
      if (b.params) o.p = b.params;
      return o;
    });
    const langs = new Set([...this.blocks.slice(this.blockBase).filter((b) => b !== null).map((b) => b.lang), ...this.usedLangs]);
    const builtins = [...this.usedBuiltins].sort();
    let builtinDecl = builtins.length ? `const { ${builtins.map((b) => (mangle(b) === b ? b : `${b}: ${mangle(b)}`)).join(', ')} } = __k.builtins;` : null;
    if (this.chainTemps.length) builtinDecl = (builtinDecl ? builtinDecl + ' ' : '') + `let ${this.chainTemps.join(', ')};`;
    if (this.opts.repl) {
      // REPL chunks run inside an async function with __k, __m and __s (persistent scope) in scope
      if (blockData.length) header.push(`__m.blocks.push(...${JSON.stringify(blockData)});`);
      if (this.useSpecs.length) header.push(`__m.uses.push(...${JSON.stringify(this.useSpecs)});`);
      if (langs.size) header.push(`await __k.ready(${JSON.stringify([...langs])}, __m);`);
      if (builtinDecl) header.push(builtinDecl);
      for (const [specifier, name] of this.pluginImports || []) header.unshift(`const ${name} = await __k.replImport(${JSON.stringify(specifier)});`);
      if (this.usesJsx) header.unshift(`const __jsx = await __k.replImport(${JSON.stringify(this.opts.jsxImportSource || 'react')});`);
      return { header, body, blocks: blockData };
    }
    if (this.opts.runtimeGlobal) header.push(`const __k = globalThis.${this.opts.runtimeGlobal === true ? '__krasl_runtime' : this.opts.runtimeGlobal};`);
    else header.push(`import * as __k from ${JSON.stringify(this.opts.runtimeUrl || '@krasl/krasl/runtime')};`);
    for (const imp of this.imports) header.push(imp);
    for (const [specifier, name] of this.pluginImports || []) {
      const resolve = this.opts.resolvePluginImport ?? this.opts.resolveImport;
      const resolved = resolve ? resolve(specifier, 'js') : specifier;
      header.push(`import * as ${name} from ${JSON.stringify(resolved)};`);
    }
    if (this.usesJsx) {
      const src = this.opts.jsxImportSource || 'react';
      header.push(`import * as __jsx from ${JSON.stringify(this.opts.resolveImport ? this.opts.resolveImport(src, 'js') : src)};`);
    }
    const modUrl = this.opts.moduleUrl ? JSON.stringify(this.opts.moduleUrl) : 'import.meta.url';
    const files = this.embedded.size ? `{ ${[...this.embedded].map(([f, v]) => `${JSON.stringify(f)}: ${v}`).join(', ')} }` : null;
    const modArgs = [modUrl, JSON.stringify(blockData)];
    if (this.useSpecs.length || files) modArgs.push(JSON.stringify(this.useSpecs));
    if (files) modArgs.push(files);
    header.push(`const __m = __k.module(${modArgs.join(', ')});`);
    if (langs.size) header.push(`await __k.ready(${JSON.stringify([...langs])}, __m);`);
    if (builtinDecl) header.push(builtinDecl);
    return { header, body };
  }

  // ---------- statements ----------
  genStatements(stmts: Statement[], ctx: Context = {}): void {
    // hoist named functions in this scope so they can be called before their definition
    for (const s of stmts) {
      const d = s.type === 'FnDecl' ? s : null;
      if (d) this.declare(d.name, { kind: 'fn', mutable: false }, d);
    }
    for (let i = 0; i < stmts.length; i++) {
      const last = i === stmts.length - 1;
      this.genStatement(stmts[i], { ...ctx, implicitReturn: ctx.implicitReturn && last });
    }
  }

  genStatement(s: Statement, ctx: Context = {}): void {
    this.curLine = s.line || this.curLine;
    const line = s.line;
    switch (s.type) {
      case 'Let': return this.genLet(s);
      case 'FnDecl': return this.genFnDecl(s);
      case 'Class': return this.genClass(s);
      case 'Enum': return this.genEnum(s);
      case 'Namespace': return this.genNamespace(s);
      case 'Return': {
        if (!this.fnStack.length) throw this.error("'return' outside of a function", s);
        if (s.value && this.isBlockExpr(s.value)) return this.genInto(s.value, (v) => `return ${v};`);
        return this.emit(s.value ? `return ${this.expr(s.value)};` : 'return;', line);
      }
      case 'If': return this.genIf(s, ctx);
      case 'Match': return this.genMatchStmt(s, ctx);
      case 'For': return this.genFor(s);
      case 'While': {
        this.emit(`while (${this.cond(s.test)}) {`, line);
        this.genBlock(s.body);
        return this.emit('}');
      }
      case 'Loop': {
        this.emit('while (true) {', line);
        this.genBlock(s.body);
        return this.emit('}');
      }
      case 'Break': return this.emit('break;', line);
      case 'Continue': return this.emit('continue;', line);
      case 'Throw': return this.emit(`throw __k.toError(${this.expr(s.value)});`, line);
      case 'Try': return this.genTry(s, ctx);
      case 'Use': return this.genUse(s);
      case 'TypeAlias': case 'Interface': return; // types only
      case 'ExportNames': {
        if (!ctx.topLevel) throw this.error("'export' must be in a module or namespace", s);
        const names = s.names.filter((n) => !this.typeNames?.has(n.name));
        if (!names.length) return;
        const parts = names.map((n) => (n.name === n.as ? mangle(n.name) : `${mangle(n.name)} as ${n.as}`));
        return this.emit(`export { ${parts.join(', ')} };`, line);
      }
      case 'Defer': {
        const fn = this.fnStack[this.fnStack.length - 1];
        const block = s.body;
        const body = block.type === 'Block'
          ? this.capture(() => this.genBlockBody(block.body))
          : `${this.expr(block)};`;
        if (!fn) { this.emit(`__k.atExit(() => {\n${indentStr(body)}\n});`, line); return; }
        fn.defers = true;
        return this.emit(`__defers.push(() => {\n${indentStr(body)}\n});`, line);
      }
      case 'ForeignStmt': {
        // a trailing single-expression js/ts/jsx block is the function's implicit return value
        if ((s.lang === 'js' || s.lang === 'ts') && ctx.implicitReturn && this.fnStack.length &&
            !this.fnStack[this.fnStack.length - 1].noImplicit && isSingleJsExpression(s.code, s.jsx)) {
          return this.emit(`return ${this.genForeignExpr({ ...s, mode: 'inline' })};`, line);
        }
        return this.genForeignStmt(s);
      }
      case 'Assign': return this.genAssign(s);
      case 'ExprStmt': {
        if (ctx.implicitReturn && this.fnStack.length) {
          const fn = this.fnStack[this.fnStack.length - 1];
          if (!fn.noImplicit) {
            if (this.isBlockExpr(s.expr)) return this.genInto(s.expr, (v) => `return ${v};`, true);
            return this.emit(`return ${this.expr(s.expr)};`, line);
          }
        }
        if (this.isBlockExpr(s.expr)) return this.genInto(s.expr, null, true);
        return this.emit(`${this.exprStmt(s.expr)};`, line);
      }
      default:
        throw this.error('cannot compile statement', s);
    }
  }

  exprStmt(e: Expression) {
    const code = this.expr(e);
    // avoid statements starting with '{' or 'function'/'class' being parsed as declarations
    if (/^(\{|function\b|class\b|let\b)/.test(code)) return `(${code})`;
    return code;
  }

  genBlock(block: Block, kind: ScopeKind = 'block', ctx: Context = {}): void {
    this.ind++;
    this.pushScope(kind);
    this.genStatements(block.body, ctx);
    this.popScope();
    this.ind--;
  }
  genBlockBody(stmts: Statement[], ctx: Context = {}): void {
    this.pushScope('block');
    this.genStatements(stmts, ctx);
    this.popScope();
  }

  isBlockExpr(e: Expression | null | undefined): e is BlockExpression {
    return !!e && (e.type === 'IfExpr' || e.type === 'MatchExpr' || e.type === 'DoExpr') && !this.simpleBlockExpr(e);
  }
  simpleBlockExpr(e: Expression): boolean {
    if (e.type === 'IfExpr') {
      const single = (b: Block) => b && b.type === 'Block' && b.body.length === 1 && b.body[0].type === 'ExprStmt' && !this.isBlockExpr(b.body[0].expr);
      if (!single(e.cons)) return false;
      if (!e.alt) return true;
      if (e.alt.type === 'If') return this.simpleBlockExpr({ ...e.alt, type: 'IfExpr' });
      return single(e.alt);
    }
    if (e.type === 'DoExpr') return false;
    return false;
  }

  // generate a block-expression (if/match/do) as statements, delivering its value via `sink(valueCode)`
  genInto(e: BlockExpression, sink: Sink, isStmt = false): void {
    if (e.type === 'IfExpr') {
      const genBranch = (b: Block) => {
        this.ind++;
        this.pushScope('block');
        this.genValueBlock(b.body, sink);
        this.popScope();
        this.ind--;
      };
      let cur: NodeOf<'IfExpr'> | IfStatement = e;
      this.emit(`if (${this.cond(cur.test)}) {`, cur.line);
      genBranch(cur.cons);
      while (cur.alt && cur.alt.type === 'If') {
        cur = cur.alt;
        this.emit(`} else if (${this.cond(cur.test)}) {`, cur.line);
        genBranch(cur.cons);
      }
      if (cur.alt) { this.emit('} else {'); genBranch(cur.alt); this.emit('}'); }
      else if (sink && !isStmt) { this.emit('} else {'); this.ind++; this.emit(sink('null')); this.ind--; this.emit('}'); }
      else if (sink && sink('X').startsWith('return')) { this.emit('}'); }
      else this.emit('}');
      return;
    }
    if (e.type === 'DoExpr') {
      this.emit('{', e.line);
      this.ind++;
      this.pushScope('block');
      this.genValueBlock(e.body.body, sink);
      this.popScope();
      this.ind--;
      this.emit('}');
      return;
    }
    if (e.type === 'MatchExpr') {
      return this.genMatch(e, sink);
    }
    throw this.error('internal: genInto', e);
  }

  // statements whose last expression value goes to sink
  genValueBlock(stmts: Statement[], sink: Sink): void {
    for (const s of stmts) if (s.type === 'FnDecl') this.declare(s.name, { kind: 'fn' }, s);
    stmts.forEach((s, i) => {
      const last = i === stmts.length - 1;
      if (last && sink) {
        if (s.type === 'ExprStmt') {
          this.curLine = s.line;
          if (this.isBlockExpr(s.expr)) return this.genInto(s.expr, sink);
          return this.emit(sink(this.expr(s.expr)), s.line);
        }
        if (s.type === 'If') return this.genInto({ ...s, type: 'IfExpr' }, sink);
        if (s.type === 'Match') return this.genMatch({ ...s, type: 'MatchExpr' }, sink);
        if (s.type === 'ForeignStmt' && s.lang !== 'js' && s.lang !== 'ts') {
          return this.genForeignStmt(s, sink);
        }
        if (s.type === 'ForeignStmt' && isSingleJsExpression(s.code, s.jsx)) {
          this.curLine = s.line;
          return this.emit(sink(this.genForeignExpr({ ...s, mode: 'inline' })), s.line);
        }
        this.genStatement(s, {});
        if (!['Return', 'Throw', 'Break', 'Continue'].includes(s.type) && !sink('X').startsWith('return')) this.emit(sink('null'));
        return;
      }
      this.genStatement(s, {});
    });
    if (!stmts.length && sink) this.emit(sink('null'));
  }

  // ---------- declarations ----------
  genLet(s: NodeOf<'Let'>) {
    const mutable = s.kind === 'var';
    const exp = s.exported ? 'export ' : '';
    const kw = mutable ? 'let' : 'const';
    const names = patternNames(s.target);
    for (const name of names) this.initializing.add(name);
    try { this.genLetBody(s, mutable, exp, kw, names); }
    finally { for (const name of names) this.initializing.delete(name); }
  }

  genLetBody(s: NodeOf<'Let'>, mutable: boolean, exp: string, kw: string, names: string[]) {
    if (this.isReplRoot()) {
      if (s.target.type === 'Ident') {
        this.declare(s.target.name, { kind: s.kind, mutable, jsLet: true }, s);
        const ref = `__s.${s.target.name}`;
        if (s.value && this.isBlockExpr(s.value)) return this.genInto(s.value, (v) => `${ref} = ${v};`);
        return this.emit(`${ref} = ${s.value ? this.expr(s.value) : 'null'};`, s.line);
      }
      const value = this.expr(s.value);
      const target = this.pattern(s.target);
      for (const n of names) this.declare(n, { kind: s.kind, mutable, jsLet: true }, s);
      return this.emit(`{ const ${target} = ${value}; ${names.map((n) => `__s.${n} = ${mangle(n)};`).join(' ')} }`, s.line);
    }
    if (s.target.type === 'Ident' && s.value && this.isBlockExpr(s.value)) {
      const name = mangle(s.target.name);
      this.declare(s.target.name, { kind: s.kind, mutable, jsLet: true }, s);
      this.emit(`${exp}let ${name};`, s.line);
      this.genInto(s.value, (v) => `${name} = ${v};`);
      return;
    }
    const value = s.value ? this.expr(s.value) : (mutable ? null : 'null');
    for (const n of names) this.declare(n, { kind: s.kind, mutable, jsLet: mutable }, s);
    const target = this.pattern(s.target);
    this.emit(`${exp}${kw} ${target}${value !== null ? ` = ${value}` : ''};`, s.line);
  }

  fnUsesSelf(body: FunctionBody) {
    let uses = false;
    const visit = (value: unknown) => {
      if (!value || typeof value !== 'object' || uses) return;
      if (Array.isArray(value)) { value.forEach(visit); return; }
      const n = value as Node;
      if (n.type === 'Self' || n.type === 'Super') { uses = true; return; }
      if (n.type === 'Class') return;
      for (const child of Object.values(n)) visit(child);
    };
    visit(body);
    return uses;
  }

  containsYield(body: unknown) {
    let found = false;
    const visit = (value: unknown) => {
      if (!value || typeof value !== 'object' || found) return;
      if (Array.isArray(value)) { value.forEach(visit); return; }
      const n = value as Node;
      if (n.type === 'Yield') { found = true; return; }
      if (n.type === 'FnDecl' || n.type === 'Lambda' || n.type === 'Class') return;
      for (const child of Object.values(n)) visit(child);
    };
    visit(body);
    return found;
  }

  // Functions that only become async because they run asynchronous foreign code (R in browsers).
  // Calls to them are awaited automatically, which in turn makes their callers async.
  findImplicitAsync(ast: Program) {
    this.implicitAsync = new Set();
    if (!this.asyncLangs.size) return;
    const fns: NodeOf<'FnDecl'>[] = [];
    const collect = (value: unknown) => {
      if (!value || typeof value !== 'object') return;
      if (Array.isArray(value)) { value.forEach(collect); return; }
      const n = value as Node;
      if (n.type === 'FnDecl' && !n.async && n.name) fns.push(n);
      for (const child of Object.values(n)) collect(child);
    };
    collect(ast.body);
    let changed = true;
    while (changed) {
      changed = false;
      for (const f of fns) {
        if (this.implicitAsync.has(f.name) || !f.body) continue;
        const isGen = f.body.block ? this.containsYield(f.body.block) : false;
        if (isGen) continue;
        const a = f.body.foreign ? this.asyncLangs.has(f.body.foreign.lang) : this.containsAwait(f.body.block || f.body.expr);
        if (a) { this.implicitAsync.add(f.name); changed = true; }
      }
    }
  }

  isImplicitAsyncCall(n: Node) {
    return n && n.type === 'Call' && this.implicitAsync && this.implicitAsync.size > 0 &&
      n.callee && n.callee.type === 'Ident' && this.implicitAsync.has(n.callee.name);
  }

  containsAwait(body: unknown) {
    let found = false;
    const visit = (value: unknown) => {
      if (!value || typeof value !== 'object' || found) return;
      if (Array.isArray(value)) { value.forEach(visit); return; }
      const n = value as Node;
      if (n.type === 'Await' || this.isImplicitAsyncCall(n)) { found = true; return; }
      if ((n.type === 'ForeignStmt' || n.type === 'ForeignExpr') && this.asyncLangs.has(n.lang)) { found = true; return; }
      if (n.type === 'FnDecl' || n.type === 'Lambda' || n.type === 'Class') return;
      for (const child of Object.values(n)) visit(child);
    };
    visit(body);
    return found;
  }

  genFnDecl(s: NodeOf<'FnDecl'>) {
    if (!s.body) throw this.error('missing function implementation', s);
    if (!this.scope.vars.has(s.name)) this.declare(s.name, { kind: 'fn', mutable: false }, s);
    const name = mangle(s.name);
    const exp = s.exported ? 'export ' : '';
    const isGen = s.body.block ? this.containsYield(s.body.block) : false;
    const isAsync = s.async || (this.asyncLangs.size && (s.body.foreign ? this.asyncLangs.has(s.body.foreign.lang) : this.containsAwait(s.body.block || s.body.expr)));
    const nested = this.fnDepth > 0;
    const arrow = nested && this.fnUsesSelf(s.body) && !isGen;
    const replRoot = this.isReplRoot();
    const decorators = this.genDecorators(s.decorators, s.line);
    const { params, body } = this.genFunction(s.params, s.body, { name: s.name, isGen, isAsync, line: s.line });
    if (decorators.length) {
      const fn = arrow ? `${isAsync ? 'async ' : ''}(${params}) => {\n${body}\n}`
        : `${isAsync ? 'async ' : ''}function${isGen ? '*' : ''} ${name}(${params}) {\n${body}\n}`;
      const value = this.applyDecorators(`(${fn})`, decorators);
      this.emit(replRoot ? `__s.${s.name} = ${value};` : `${exp}const ${name} = ${value};`, s.line);
    } else if (replRoot) {
      this.emit(`__s.${s.name} = ${isAsync ? 'async ' : ''}function${isGen ? '*' : ''} ${name}(${params}) {\n${body}\n};`, s.line);
    } else if (arrow) {
      this.emit(`${exp}const ${name} = ${isAsync ? 'async ' : ''}(${params}) => {\n${body}\n};`, s.line);
    } else {
      this.emit(`${exp}${isAsync ? 'async ' : ''}function${isGen ? '*' : ''} ${name}(${params}) {\n${body}\n}`, s.line);
    }
  }

  // returns {params: 'a, b = 1', body: '...indented statements...'}
  genFunction(params: Parameter[], body: FunctionBody, opts: FunctionOptions = {}): { params: string; body: string } {
    this.pushScope('fn');
    this.fnDepth++;
    const fnInfo = { defers: false, noImplicit: !!opts.noImplicit, isGen: opts.isGen, name: opts.name };
    this.fnStack.push(fnInfo);
    const pre: string[] = [];
    const ps = params.map((p) => {
      if (p.rest && p.name !== null) { this.declare(p.name, { kind: 'param', mutable: true, jsLet: true }); return `...${mangle(p.name)}`; }
      if (p.selfAssign && p.name !== null) {
        this.declare(p.name, { kind: 'param', mutable: true, jsLet: true, redeclarable: true });
        pre.push(`this.${p.name} = ${mangle(p.name)};`);
        return mangle(p.name) + (p.default ? ` = ${this.expr(p.default)}` : '');
      }
      for (const n of patternNames(p.pattern)) this.declare(n, { kind: 'param', mutable: true, jsLet: true });
      const target = this.pattern(p.pattern);
      return target + (p.default ? ` = ${this.expr(p.default)}` : '');
    });
    let code;
    const foreign = body.foreign;
    if (foreign) {
      code = this.capture(() => {
        this.ind = 1;
        if (foreign.lang === 'js' || foreign.lang === 'ts') {
          this.emit(this.jsCode(foreign.lang, foreign.code, foreign.jsx), foreign.line);
        } else {
          const names = params.flatMap((p) => p.pattern ? patternNames(p.pattern) : p.name === null ? [] : [p.name]);
          const blk = this.addBlock({
            lang: foreign.lang, code: foreign.code, mode: 'fn', expr: true,
            ins: names, outs: [], line: foreign.line0 || foreign.line, params: true,
          });
          const call = `__m.x(${blk}, [${names.map(mangle).join(', ')}])`;
          this.emit(this.asyncLangs.has(foreign.lang) ? `return (await ${call}).r;` : `return ${call}.r;`, foreign.line);
        }
      });
    } else {
      code = this.capture(() => {
        this.ind = 1;
        for (const l of pre) this.emit(l);
        if (opts.superCall) this.emit(opts.superCall);
        if (body.expr) {
          if (this.isBlockExpr(body.expr)) this.genInto(body.expr, (v) => `return ${v};`);
          else if (opts.noImplicit) this.emit(`${this.exprStmt(body.expr)};`);
          else this.emit(`return ${this.expr(body.expr)};`, body.expr.line);
        } else {
          const stmts = body.block?.body ?? [];
          this.genStatements(stmts, { implicitReturn: !opts.noImplicit && !opts.isGen });
        }
      });
      if (fnInfo.defers) {
        code = `  const __defers = [];\n  try {\n${indentStr(code)}\n  } finally {\n    for (let __i = __defers.length - 1; __i >= 0; __i--) __defers[__i]();\n  }`;
      }
    }
    this.fnStack.pop();
    this.fnDepth--;
    this.popScope();
    return { params: ps.join(', '), body: code };
  }

  genClass(s: NodeOf<'Class'>): void {
    this.declare(s.name, { kind: 'class', mutable: false }, s);
    const name = mangle(s.name);
    const decorators = this.genDecorators(s.decorators, s.line);
    const ext = s.superClass ? ` extends ${this.expr(s.superClass)}` : '';
    const members = [];
    const decoratedMembers = s.members.filter((m) => m.decorators?.length)
      .map((m) => ({ member: m, decorators: this.genDecorators(m.decorators, m.line) }));
    this.pushScope('class');
    let hasInit = false;
    for (const m of s.members) {
      const st = m.static ? 'static ' : '';
      if (m.kind === 'field') {
        members.push(`${st}${propName(m.name)} = ${m.value ? this.expr(m.value) : 'null'};`);
      } else if (!m.body) {
        throw this.error('missing method implementation', m);
      } else if (m.kind === 'init') {
        hasInit = true;
        let superCall: string | null = null;
        const block = m.body.block;
        const first = block?.body[0];
        const explicitSuper = first && first.type === 'ExprStmt' && first.expr.type === 'Call' && first.expr.callee.type === 'Super';
        if (s.superClass && !explicitSuper) superCall = 'super();';
        let bodyNode = m.body;
        let pre: Statement | null = null;
        if (block && explicitSuper && m.params.some((p) => p.selfAssign)) {
          // run super(...) before the self.x = x assignments
          pre = first;
          bodyNode = { block: { ...block, body: block.body.slice(1) } };
        }
        const fnCode = this.genFunction(m.params, bodyNode, { noImplicit: true, superCall: pre ? `${this.expr(pre.expr)};` : superCall, line: m.line });
        let body = fnCode.body;
        if (pre) {
          // move super() to the top
          const lines = body.split('\n');
          const idx = lines.findIndex((l) => l.trim().startsWith('super('));
          if (idx > 0) { const [sl] = lines.splice(idx, 1); lines.unshift(sl); }
          body = lines.join('\n');
        }
        members.push(`constructor(${fnCode.params}) {\n${body}\n}`);
      } else {
        const isGen = m.body.block ? this.containsYield(m.body.block) : false;
        const isAsync = m.async || (this.asyncLangs.size && m.body.block && this.containsAwait(m.body.block));
        const noImplicit = m.kind === 'set';
        const fnCode = this.genFunction(m.params, m.body, { noImplicit, isGen, name: m.name, line: m.line });
        const prefix = m.kind === 'get' ? 'get ' : m.kind === 'set' ? 'set ' : '';
        members.push(`${st}${isAsync ? 'async ' : ''}${isGen ? '*' : ''}${prefix}${propName(m.name)}(${fnCode.params}) {\n${fnCode.body}\n}`);
      }
    }
    void hasInit;
    this.popScope();
    const exp = s.exported ? 'export ' : '';
    const body = members.map((m) => indentStr(m)).join('\n');
    let value = `class${ext} {\n${body}\n}`;
    if (decoratedMembers.length) {
      const klass = this.temp('class');
      this.emit(`const ${klass} = ${value};`, s.line);
      for (const { member, decorators } of decoratedMembers) {
        const object = member.static ? klass : `${klass}.prototype`;
        const key = JSON.stringify(member.name);
        const slot = member.kind === 'method' ? 'value' : member.kind;
        const descriptor = this.temp('descriptor');
        this.emit(`const ${descriptor} = globalThis.Object.getOwnPropertyDescriptor(${object}, ${key});`, member.line);
        this.emit(`${descriptor}.${slot} = ${this.applyDecorators(`${descriptor}.${slot}`, decorators)};`, member.line);
        this.emit(`globalThis.Object.defineProperty(${object}, ${key}, ${descriptor});`, member.line);
      }
      value = klass;
    }
    value = `__k.klass(${this.applyDecorators(value, decorators)}, ${JSON.stringify(s.name)})`;
    this.emit(this.isReplRoot() ? `__s.${s.name} = ${value};` : `${exp}const ${name} = ${value};`, s.line);
  }

  genDecorators(decorators: Expression[] = [], line?: number) {
    return decorators.map((decorator) => {
      const name = this.temp('decorator');
      this.emit(`const ${name} = ${this.expr(decorator)};`, decorator.line ?? line);
      return name;
    });
  }

  applyDecorators(value: string, decorators: string[]) {
    return decorators.reduceRight((inner, decorator) => `${decorator}(${inner})`, value);
  }

  genEnum(s: NodeOf<'Enum'>) {
    this.declare(s.name, { kind: 'enum', mutable: false }, s);
    const fields = s.members.map((m) => `[${JSON.stringify(m.name)}]: ${JSON.stringify(m.value)}`);
    const binding = this.isReplRoot() ? `__s.${s.name}` : `${s.exported ? 'export ' : ''}const ${mangle(s.name)}`;
    this.emit(`${binding} = globalThis.Object.freeze({ __proto__: null, ${fields.join(', ')} });`, s.line);
  }

  genNamespace(s: NodeOf<'Namespace'>) {
    this.declare(s.name, { kind: 'namespace', mutable: false }, s);
    const name = this.ref(s.name);
    const binding = this.isReplRoot() ? name : `${s.exported ? 'export ' : ''}const ${name}`;
    const object = this.temp('namespace');
    this.emit(`const ${object} = globalThis.Object.create(null);`, s.line);
    this.emit(`${binding} = ${object};`, s.line);
    this.emit('{', s.line);
    this.ind++;
    this.pushScope('block');
    const exported = new Map();
    const typeOnly = new Set();
    const statements = [];
    for (const decl of s.body.body) {
      if (decl.type === 'TypeAlias' || decl.type === 'Interface') typeOnly.add(decl.name);
      if (decl.type === 'Use') for (const n of decl.names ?? []) if (n.typeOnly) typeOnly.add(n.as);
      if (decl.type === 'ExportNames') {
        for (const { name, as } of decl.names) exported.set(as, name);
        continue;
      }
      if (decl.exported && decl.type !== 'TypeAlias' && decl.type !== 'Interface') {
        const names = decl.type === 'Let' ? patternNames(decl.target) : 'name' in decl ? [decl.name] : [];
        for (const name of names) exported.set(name, name);
      }
      statements.push(decl.exported ? { ...decl, exported: false } : decl);
    }
    this.genStatements(statements);
    for (const [key, local] of exported) {
      if (typeOnly.has(local)) continue;
      if (!this.scope.vars.has(local)) throw this.error(`namespace has no declaration '${local}' to export`, s);
      this.emit(`globalThis.Object.defineProperty(${object}, ${JSON.stringify(key)}, { enumerable: true, get: () => ${this.ref(local)} });`);
    }
    this.emit(`globalThis.Object.freeze(${object});`);
    this.popScope();
    this.ind--;
    this.emit('}');
  }

  // ---------- control flow ----------
  cond(e: Expression): string { return this.expr(e); }

  genIf(s: IfStatement, ctx: Context): void {
    this.emit(`if (${this.cond(s.test)}) {`, s.line);
    this.genBlock(s.cons, 'block', { implicitReturn: ctx.implicitReturn });
    let alt = s.alt;
    while (alt && alt.type === 'If') {
      this.emit(`} else if (${this.cond(alt.test)}) {`, alt.line);
      this.genBlock(alt.cons, 'block', { implicitReturn: ctx.implicitReturn });
      alt = alt.alt;
    }
    if (alt) { this.emit('} else {'); this.genBlock(alt, 'block', { implicitReturn: ctx.implicitReturn }); }
    this.emit('}');
  }

  genFor(s: NodeOf<'For'>) {
    const line = s.line;
    const iter = s.iter;
    this.pushScope('block');
    // fast numeric loop for literal ranges: for i in 0..n
    if (iter.type === 'Range' && !s.second && s.first.type === 'Ident') {
      const v = mangle(s.first.name);
      this.declare(s.first.name, { kind: 'let', mutable: false });
      const start = this.expr(iter.start);
      let end = this.expr(iter.end);
      if (!/^-?[\w.]+$/.test(end)) { const t = this.temp('e'); this.emit(`const ${t} = ${end};`, line); end = t; }
      this.emit(`for (let ${v} = ${start}; ${v} ${iter.inclusive ? '<=' : '<'} ${end}; ${v}++) {`, line);
    } else if (s.second) {
      const a = this.pattern(s.first), b = this.pattern(s.second);
      for (const n of [...patternNames(s.first), ...patternNames(s.second)]) this.declare(n, { kind: 'let', mutable: false });
      this.emit(`for (const [${a}, ${b}] of __k.pairs(${this.expr(iter)})) {`, line);
    } else {
      for (const n of patternNames(s.first)) this.declare(n, { kind: 'let', mutable: false });
      this.emit(`for (const ${this.pattern(s.first)} of __k.iter(${this.expr(iter)})) {`, line);
    }
    this.genBlock(s.body);
    this.emit('}');
    this.popScope();
  }

  genTry(s: NodeOf<'Try'>, ctx: Context) {
    this.emit('try {', s.line);
    this.genBlock(s.block, 'block', { implicitReturn: ctx.implicitReturn });
    if (s.handler) {
      const p = s.param ? mangle(s.param) : '__e';
      this.emit(`} catch (${p}) {`);
      this.ind++;
      this.pushScope('block');
      if (s.param) this.declare(s.param, { kind: 'let', mutable: true });
      this.genStatements(s.handler.body, { implicitReturn: ctx.implicitReturn });
      this.popScope();
      this.ind--;
    }
    if (s.finalizer) { this.emit('} finally {'); this.genBlock(s.finalizer); }
    this.emit('}');
  }

  // ---------- match ----------
  genMatchStmt(s: NodeOf<'Match'>, ctx: Context) {
    const sink: Sink = ctx.implicitReturn && this.fnStack.length && !this.fnStack[this.fnStack.length - 1].noImplicit
      ? (v) => `return ${v};` : null;
    this.genMatch({ ...s, type: 'MatchExpr' }, sink, true);
  }

  genMatch(e: NodeOf<'MatchExpr'>, sink: Sink, isStmt = false): void {
    const subj = this.temp('m');
    this.emit(`const ${subj} = ${this.expr(e.subject)};`, e.line);
    let first = true;
    let hasCatchAll = false;
    for (const arm of e.arms) {
      this.pushScope('block');
      const binds: MatchBinding[] = [];
      const test = this.patternTest(arm.pattern, subj, binds);
      const bindDecl = binds.map((b) => { this.declare(b.name, { kind: 'let', mutable: false }); return `const ${mangle(b.name)} = ${b.access};`; });
      let guard = null;
      if (arm.guard) {
        guard = this.expr(arm.guard);
      }
      const unconditional = test === 'true' && !guard;
      const kw = first ? 'if' : '} else if';
      if (guard && binds.length) {
        // bindings must be visible in the guard: use an IIFE in the condition
        const g = `((${binds.map((b) => mangle(b.name)).join(', ')}) => ${guard})(${binds.map((b) => b.access).join(', ')})`;
        this.emit(`${kw} (${test === 'true' ? '' : test + ' && '}${g}) {`, arm.line);
      } else if (unconditional) {
        this.emit(first ? '{' : '} else {', arm.line);
        hasCatchAll = true;
      } else {
        this.emit(`${kw} (${test}${guard ? ` && ${guard}` : ''}) {`, arm.line);
      }
      this.ind++;
      for (const d of bindDecl) this.emit(d);
      if (arm.body.type === 'DoExpr') this.genValueBlock(arm.body.body.body, sink);
      else if (sink) {
        if (this.isBlockExpr(arm.body)) this.genInto(arm.body, sink);
        else this.emit(sink(this.expr(arm.body)), arm.line);
      } else this.emit(`${this.exprStmt(arm.body)};`, arm.line);
      this.ind--;
      this.popScope();
      first = false;
      if (unconditional) break;
    }
    if (!hasCatchAll) {
      this.emit(first ? '{' : '} else {');
      this.ind++;
      if (sink && !isStmt) this.emit(`throw __k.matchError(${subj});`);
      else if (sink && sink('X').startsWith('return')) this.emit(`return null;`);
      this.ind--;
    }
    this.emit('}');
  }

  // returns JS test expression; pushes {name, access} bindings
  patternTest(p: MatchPattern, acc: string, binds: MatchBinding[]): string {
    switch (p.type) {
      case 'Wildcard': return 'true';
      case 'BindPattern': binds.push({ name: p.name, access: acc }); return 'true';
      case 'LitPattern': {
        const v = p.value;
        if (v.type === 'Nil') return `${acc} == null`;
        return `${acc} === ${this.expr(v)}`;
      }
      case 'RangePattern': return `(typeof ${acc} === typeof ${this.expr(p.lo)} && ${acc} >= ${this.expr(p.lo)} && ${acc} ${p.inclusive ? '<=' : '<'} ${this.expr(p.hi)})`;
      case 'ValuePattern': return `__k.eq(${acc}, ${this.expr(p.value)})`;
      case 'TypePattern': {
        binds.push({ name: p.name, access: acc });
        this.markIdent(p.typeExpr.name);
        return `__k.is(${acc}, ${this.expr(p.typeExpr)})`;
      }
      case 'OrPattern': {
        const tests = p.alts.map((a) => { const b: MatchBinding[] = []; const t = this.patternTest(a, acc, b); if (b.length) throw this.error('bindings are not allowed in | patterns', a); return t; });
        return `(${tests.join(' || ')})`;
      }
      case 'ListMatch': {
        const tests = [`Array.isArray(${acc})`];
        const n = p.elements.length;
        tests.push(p.rest ? `${acc}.length >= ${n}` : `${acc}.length === ${n}`);
        p.elements.forEach((el, i) => {
          const idx = p.rest && i >= p.restIndex ? `${acc}[${acc}.length - ${n - i}]` : `${acc}[${i}]`;
          const t = this.patternTest(el, idx, binds);
          if (t !== 'true') tests.push(t);
        });
        if (p.rest && p.rest !== '_') binds.push({ name: p.rest, access: `${acc}.slice(${p.restIndex}, ${acc}.length - ${n - p.restIndex})` });
        return `(${tests.join(' && ')})`;
      }
      case 'DictMatch': {
        const tests = [`${acc} != null && typeof ${acc} === 'object'`];
        if (p.className) { this.markIdent(p.className); tests.push(`${acc} instanceof ${this.expr({ ...p, type: 'Ident', name: p.className })}`); }
        for (const pr of p.props) {
          const a = `${acc}[${JSON.stringify(pr.key)}]`;
          tests.push(`${JSON.stringify(pr.key)} in ${acc}`);
          const t = this.patternTest(pr.value, a, binds);
          if (t !== 'true') tests.push(t);
        }
        return `(${tests.join(' && ')})`;
      }
    }
    throw this.error('unsupported match pattern', p);
  }

  markIdent(name: string) {
    if (!this.scope.lookup(name) && BUILTIN_NAMES.has(name) && !(this.rootLets && this.rootLets.has(name))) this.usedBuiltins.add(name);
  }

  // ---------- assignment ----------
  genAssign(s: NodeOf<'Assign'>) {
    const { target, op, value } = s;
    if (target.type === 'Ident') {
      const found = this.scope.lookup(target.name);
      if (!found) throw this.error(`cannot assign to undeclared variable '${target.name}' (declare it with 'var ${target.name} = ...')`, s);
      if (!found.info.mutable) throw this.error(`cannot reassign '${target.name}': it was declared with '${found.info.kind}' (use 'var' for mutable bindings)`, s);
      const name = this.ref(target.name);
      if (op === '=' && this.isBlockExpr(value)) return this.genInto(value, (v) => `${name} = ${v};`);
      return this.emit(`${name} ${this.assignOp(op, name, value)};`, s.line);
    }
    if (target.type === 'Member') {
      const obj = this.expr(target.object);
      const lhs = `${obj}.${target.prop}`;
      return this.emit(`${lhs} ${this.assignOp(op, lhs, value)};`, s.line);
    }
    if (target.type === 'Index') {
      let obj = this.expr(target.object), idx = this.expr(target.index);
      if (op === '=') return this.emit(`__k.setidx(${obj}, ${idx}, ${this.expr(value)});`, s.line);
      if (!/^[\w.$]+$/.test(obj)) { const t = this.temp(); this.emit(`const ${t} = ${obj};`); obj = t; }
      if (!/^[\w.$"']+$/.test(idx)) { const t = this.temp(); this.emit(`const ${t} = ${idx};`); idx = t; }
      const cur = `__k.idx(${obj}, ${idx})`;
      return this.emit(`__k.setidx(${obj}, ${idx}, ${this.compound(op, cur, value)});`, s.line);
    }
    if (target.type === 'List' || target.type === 'Dict') {
      const pat = this.exprAsPattern(target);
      return this.emit(`(${pat} = ${this.expr(value)});`, s.line);
    }
    throw this.error('invalid assignment target', s);
  }

  exprAsPattern(e: Expression): string {
    if (e.type === 'Ident') {
      const found = this.scope.lookup(e.name);
      if (!found) throw this.error(`cannot assign to undeclared variable '${e.name}'`, e);
      if (!found.info.mutable) throw this.error(`cannot reassign '${e.name}' (declared with let)`, e);
      return this.ref(e.name);
    }
    if (e.type === 'List') return `[${e.elements.map((el) => (el.spread ? `...${this.exprAsPattern(el.value)}` : this.exprAsPattern(el.value))).join(', ')}]`;
    if (e.type === 'Dict') return `{ ${e.props.map((p) => (p.shorthand ? this.exprAsPattern(p.value) : `${propKey(p.key)}: ${this.exprAsPattern(p.value)}`)).join(', ')} }`;
    if (e.type === 'Member') return `${this.expr(e.object)}.${e.prop}`;
    throw this.error('invalid destructuring target', e);
  }

  assignOp(op: string, lhs: string, value: Expression) {
    if (op === '=') return `= ${this.expr(value)}`;
    if (op === '??=') return `??= ${this.expr(value)}`;
    return `= ${this.compound(op, lhs, value)}`;
  }

  compound(op: string, cur: string, value: Expression) {
    const bin = op.slice(0, -1);
    return this.binary(bin, cur, this.expr(value), null, value);
  }

  // ---------- patterns (binding) ----------
  pattern(p: BindingPattern | undefined): string {
    if (!p) throw this.error('missing binding pattern');
    switch (p.type) {
      case 'Ident': return mangle(p.name);
      case 'ListPattern': return `[${p.elements.map((e) => (e === null ? '' : e.type === 'Rest' ? `...${this.pattern(e.arg)}` : this.pattern(e))).join(', ')}]`;
      case 'DictPattern': return `{ ${p.props.map((pr) => {
        if (pr.rest) return `...${this.pattern(pr.value)}`;
        const v = pr.value;
        if (v.type === 'Ident' && v.name === pr.key) return mangle(v.name) === v.name ? v.name : `${propKey(pr.key)}: ${mangle(v.name)}`;
        if (v.type === 'DefaultPattern' && v.target.type === 'Ident' && v.target.name === pr.key && mangle(pr.key) === pr.key) return `${pr.key} = ${this.expr(v.value)}`;
        return `${propKey(pr.key)}: ${this.pattern(v)}`;
      }).join(', ')} }`;
      case 'DefaultPattern': return `${this.pattern(p.target)} = ${this.expr(p.value)}`;
    }
    throw this.error('invalid binding pattern', p);
  }

  // ---------- use / imports ----------
  defaultAlias(lang: string, spec: string) {
    let base = spec;
    if (lang === 'py' && !/[/\\]|\.py$/.test(spec)) return spec.split('.')[0];
    base = base.replace(/^node:/, '').replace(/^@[^/]+\//, '');
    base = base.split(/[/\\]/).pop() ?? base;
    base = base.replace(/\.(krasl|kr|js|mjs|cjs|ts|mts|jsx|tsx|py|pyi|R|r|lua|json|ya?ml|toml|s?css|html|svg|mdx?|markdown)$/i, '');
    base = base.replace(/[-.](\w)/g, (_, c) => c.toUpperCase()).replace(/[^\w$]/g, '_');
    if (/^\d/.test(base)) base = '_' + base;
    return base;
  }

  useBindingNames(s: NodeOf<'Use'>) {
    const names = s.names?.filter((name) => !name.typeOnly).map((name) => name.as) ?? [];
    if (s.alias) names.push(s.alias);
    // A type-only import is erased, so its filename must not become a runtime binding.
    else if (!s.names) names.push(this.defaultAlias(s.lang, s.spec));
    return names;
  }

  genUse(s: NodeOf<'Use'>) {
    if (s.names && s.names.some((n) => n.typeOnly)) {
      // type-only names are erased; a `use` of nothing but types disappears entirely
      const names = s.names.filter((n) => !n.typeOnly);
      if (!names.length && !s.alias) return;
      s = { ...s, names };
    }
    const plugin = s.lang !== 'krasl' && !LANG_ALIASES[s.lang] ? this.opts.languageRegistry?.get(s.lang) : undefined;
    if (plugin) return this.genPluginUse(s, plugin);
    const top = this.fnDepth === 0 && this.scope.kind === 'module';
    const lang = s.lang;
    if (lang !== 'krasl' && lang !== 'js' && lang !== 'ts') {
      this.usedLangs.add(lang); this.useSpecs.push([lang, s.spec]);
      // bundlers: embed relative foreign source files so they travel with the bundle
      if (this.opts.embedFiles && /^\.{1,2}\//.test(s.spec) && !this.embedded.has(/\.\w+$/.test(s.spec) ? s.spec : s.spec + { py: ".py", lua: ".lua", r: ".R" }[lang])) {
        const ext = { py: '.py', lua: '.lua', r: '.R' }[lang];
        const file = /\.\w+$/.test(s.spec) ? s.spec : s.spec + ext;
        const v = `__src${this.embedded.size}`;
        this.embedded.set(file, v);
        this.imports.push(`import ${v} from ${JSON.stringify(this.opts.embedFiles(file, lang))};`);
      }
    }
    if (this.isReplRoot() && (lang === 'krasl' || lang === 'js' || lang === 'ts')) {
      let spec = s.spec;
      if (lang === 'krasl' && !/\.[a-z]+$/i.test(spec)) spec += '.krasl';
      const imp = `(await __k.replImport(${JSON.stringify(spec)}))`;
      const t = this.temp('ns');
      this.emit(`const ${t} = ${imp};`, s.line);
      if (s.names) for (const n of s.names) { this.declare(n.as, { kind: 'import', mutable: false, jsLet: true }, s); this.emit(`__s.${n.as} = ${t}[${JSON.stringify(n.name)}];`); }
      if (s.alias || !s.names) {
        const alias = s.alias || this.defaultAlias(lang, s.spec);
        this.declare(alias, { kind: 'import', mutable: false, jsLet: true }, s);
        this.emit(`__s.${alias} = ${lang === 'krasl' ? t : `__k.interop(${t})`};`);
      }
      return;
    }
    if (lang === 'krasl' || lang === 'js' || lang === 'ts') {
      if (!top) throw this.error(`'use ${lang === 'krasl' ? '' : lang + ' '}...' must be at the top level of a module`, s);
      let spec = s.spec;
      if (lang === 'krasl' && !/\.[a-z]+$/i.test(spec)) spec += '.krasl';
      if (lang === 'krasl' && !/^(\.|\/|[a-z]+:)/i.test(spec)) spec = './' + spec;
      const specStr = JSON.stringify(this.opts.resolveImport ? this.opts.resolveImport(spec, lang) : spec);
      if (s.names) {
        const parts = s.names.map((n) => { this.declare(n.as, { kind: 'import', mutable: false }, s); return n.name === n.as && mangle(n.as) === n.as ? n.name : `${JSON.stringify(n.name).replace(/^"|"$/g, '')} as ${mangle(n.as)}`; });
        this.imports.push(`import { ${parts.join(', ')} } from ${specStr};`);
      }
      if (s.alias || !s.names) {
        const alias = s.alias || this.defaultAlias(lang, s.spec);
        this.declare(alias, { kind: 'import', mutable: false }, s);
        if (lang === 'krasl') this.imports.push(`import * as ${mangle(alias)} from ${specStr};`);
        else {
          const ns = this.temp('ns');
          this.imports.push(`import * as ${ns} from ${specStr};`);
          this.imports.push(`const ${mangle(alias)} = __k.interop(${ns});`);
        }
      }
      return;
    }
    // python / r / lua: runtime import
    const call = `${this.maybeAwait(lang)}__m.use(${JSON.stringify(lang)}, ${JSON.stringify(s.spec)}, ${s.alias ? JSON.stringify(s.alias) : 'null'}, ${s.names ? JSON.stringify(s.names.map((n) => [n.name, n.as])) : 'null'})`;
    const replRoot = this.isReplRoot();
    if (s.names) {
      const all = s.names.map((n) => n.as);
      if (s.alias) all.push(s.alias);
      for (const n of all) this.declare(n, { kind: 'import', lang, mutable: false, jsLet: true, foreignTop: top }, s);
      if (replRoot) {
        const t = this.temp('u');
        this.emit(`const ${t} = ${call};`, s.line);
        for (const n of all) this.emit(`__s.${n} = ${t}[${JSON.stringify(n)}];`);
        return;
      }
      this.emit(`let { ${all.map((n) => `${propKey(n)}: ${mangle(n)}`).join(', ')} } = ${call};`, s.line);
      return;
    }
    const alias = s.alias || this.defaultAlias(lang, s.spec);
    this.declare(alias, { kind: 'import', lang, mutable: false, jsLet: true, foreignTop: top }, s);
    this.emit(replRoot ? `__s.${alias} = ${call};` : `let ${mangle(alias)} = ${call};`, s.line);
  }

  maybeAwait(lang: string) { return this.asyncLangs.has(lang) ? 'await ' : ''; }

  scopeExpr(name: string) {
    if (this.initializing.has(name)) return undefined;
    if (this.scope.lookup(name)) return this.ref(name);
    if (this.moduleBindings.has(name)) return this.repl ? `__s.${name}` : mangle(name);
    if (BUILTIN_NAMES.has(name) && !this.rootLets.has(name)) {
      this.usedBuiltins.add(name);
      return mangle(name);
    }
    return undefined;
  }

  genPluginUse(s: NodeOf<'Use'>, plugin: Readonly<LanguagePlugin>) {
    const syntax = pluginSyntax(plugin);
    const extensions = syntax.extensions ?? [`.${plugin.id}`];
    let spec: string;
    try { spec = resolvePluginPath(this.file, s.spec, s.lang, extensions); }
    catch (error) { throw this.error(error instanceof Error ? error.message : String(error), s); }
    let source: string;
    try {
      if (!this.opts.readFile) throw new Error('plugin file imports need a compiler that can read files');
      source = this.opts.readFile(spec).replace(/\r\n/g, '\n');
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw this.error(message.includes('plugin file imports') ? message : `cannot read ${s.spec}: ${message}`, s);
    }
    (this.dependencies ??= new Set()).add(spec);
    const embed: LanguageEmbed = {
      type: 'LanguageEmbed', tag: s.lang, source, sourceLine: s.line, line: s.line, col: s.col, pos: s.pos, form: 'file',
      pluginId: plugin.id, resultType: plugin.resultType,
    };
    const compiled = this.compileEmbed(embed);
    const names = s.names?.filter((name) => !name.typeOnly) ?? [];
    if (names.length) {
      const value = compiled.value;
      if (compiled.kind !== 'value' || !value || typeof value !== 'object' || Array.isArray(value)) {
        throw this.error(`${s.lang} file ${JSON.stringify(s.spec)} does not define named values; import it with 'as'`, s);
      }
      for (const name of names) if (!Object.hasOwn(value, name.name)) throw this.error(`'${name.name}' is not defined in ${s.spec}`, s);
    }
    const value = this.finishEmbed(embed, compiled);
    const repl = this.isReplRoot();
    const bind = (name: string, expr: string) => {
      this.declare(name, { kind: 'import', mutable: false }, s);
      this.emit(repl ? `__s.${name} = ${expr};` : `const ${mangle(name)} = ${expr};`, s.line);
    };
    if (names.length) {
      const temp = this.temp('plugin');
      this.emit(`const ${temp} = ${value};`, s.line);
      for (const name of names) bind(name.as, `${temp}[${JSON.stringify(name.name)}]`);
      if (s.alias) bind(s.alias, temp);
      return;
    }
    bind(s.alias || this.defaultAlias(s.lang, spec), value);
  }

  // ---------- foreign code ----------
  addBlock(b: ForeignBlock) {
    this.blocks.push(b);
    return this.blocks.length - 1;
  }

  jsCode(lang: string, code: string, jsx = false) {
    if (lang === 'ts' || jsx) {
      if (!this.tsTransform) throw this.error('TypeScript/JSX support is not available (sucrase missing)');
      if (jsx) {
        this.usesJsx = true;
        const plugin = lang === 'ts' ? tsxLanguage : jsxLanguage;
        return plugin.transform(code, this.tsTransform).replace(/\n+$/, '');
      }
      return this.tsTransform(code, { ts: true, jsx: false }).replace(/\n+$/, '');
    }
    return code;
  }

  // inputs: free identifiers of foreign code that are visible Krasl bindings
  foreignInputs(lang: string, code: string) {
    const ids = freeIdentifiers(lang, code);
    const ins = [];
    for (const id of ids) {
      const found = this.scope.lookup(id);
      if (!found) continue;
      const info = found.info;
      // values that already live in this language's module namespace need not be passed again
      if (info.lang === lang && info.foreignTop && !this.assignedIds.has(id) && found.scope.kind === 'module') continue;
      ins.push(id);
    }
    return ins;
  }

  genForeignStmt(s: NodeOf<'ForeignStmt'>, sink: Sink = null) {
    const lang = s.lang;
    if (lang === 'js' || lang === 'ts') {
      const code = this.jsCode(lang, s.code, s.jsx);
      for (const n of definedNames(lang, s.code)) {
        if (!this.scope.vars.has(n)) this.scope.vars.set(n, { kind: 'js', mutable: true, redeclarable: true });
      }
      const base = (s.line0 || s.line);
      code.split('\n').forEach((l, i) => this.emit(l, base + i));
      return;
    }
    const top = this.fnDepth === 0;
    const mode = top ? 'mod' : 'fn';
    const ins = this.foreignInputs(lang, s.code);
    const defined = definedNames(lang, s.code);
    const outs = defined.filter((n) => this.isNeededOutput(lang, kname(n)));
    const blk = this.addBlock({ lang, code: s.code, mode, expr: !!sink, ins, outs, line: s.line0 || s.line });
    const call = `${this.maybeAwait(lang)}__m.x(${blk}, [${ins.map((n) => this.ref(n)).join(', ')}])`;
    if (!outs.length) {
      if (sink) this.emit(sink(`(${call}).r`), s.line);
      else this.emit(`${call};`, s.line);
      return;
    }
    const t = this.temp('o');
    this.emit(`const ${t} = ${call};`, s.line);
    for (const n of outs) {
      const kn = kname(n);
      const found = this.scope.lookup(kn);
      if (found) {
        if (!found.info.jsLet && found.info.kind !== 'js') {
          throw this.error(`${lang} block assigns '${n}', but '${kn}' is an immutable Krasl binding (declare it with 'var')`, s);
        }
        this.emit(`${this.ref(kn)} = ${t}.o[${JSON.stringify(n)}];`);
        continue;
      }
      this.scope.vars.set(kn, { kind: 'foreign', lang, mutable: true, jsLet: true, foreignTop: top });
      this.emit(this.isReplRoot() ? `__s.${kn} = ${t}.o[${JSON.stringify(n)}];` : `let ${mangle(kn)} = ${t}.o[${JSON.stringify(n)}];`);
    }
    if (sink) this.emit(sink(`${t}.r`));
  }

  genForeignExpr(e: Pick<NodeOf<'ForeignExpr'>, 'lang' | 'code' | 'jsx' | 'mode' | 'line0' | 'line'>) {
    const lang = e.lang;
    if (lang === 'js' || lang === 'ts') {
      let code = this.jsCode(lang, e.code, e.jsx).replace(/;\s*$/, '');
      if (e.mode !== 'block' || isSingleJsExpression(e.code, e.jsx)) return `(${code.trim()})`;
      code = returnLastJsExpression(code);
      const isAsync = /\bawait\b/.test(code);
      return isAsync ? `(await (async () => {\n${indentStr(code)}\n})())` : `(() => {\n${indentStr(code)}\n})()`;
    }
    const top = this.fnDepth === 0;
    const ins = this.foreignInputs(lang, e.code);
    const mode = e.mode === 'block' ? (top ? 'mod' : 'fn') : 'eval';
    const blk = this.addBlock({ lang, code: e.code, mode, expr: true, ins, outs: [], line: e.line0 || e.line, top });
    const call = `__m.x(${blk}, [${ins.map((n) => this.ref(n)).join(', ')}]).r`;
    return this.asyncLangs.has(lang) ? `(await ${call.slice(0, -2)}).r` : call;
  }

  // ---------- expressions ----------
  embedBindings(node: LanguageEmbed) {
    if (node.form === 'file') return [];
    const scan = pluginSyntax(this.opts.languageRegistry?.get(node.tag)).scan;
    const bindings = [];
    for (const name of new Set(pluginHoles(scan, node.source).map((hole) => hole.name))) {
      const expr = this.scopeExpr(name);
      if (expr) bindings.push({ name, expr });
    }
    return bindings;
  }

  compileEmbed(node: LanguageEmbed) {
    this.pluginCompiled ??= new WeakMap();
    const cached = this.pluginCompiled.get(node);
    if (cached) return cached;
    const result = transformLanguageEmbed(node, this.opts.languageRegistry, { ...this.opts, file: this.file, src: this.src }, this.embedBindings(node));
    for (const dependency of result.dependencies || []) (this.dependencies ??= new Set()).add(dependency);
    this.pluginCompiled.set(node, result);
    return result;
  }

  finishEmbed(node: LanguageEmbed, result: CompiledEmbed) {
    if (result.kind === 'value') return result.code;
    const parameters = [], args = [];
    for (const scope of result.scopeParams || []) { parameters.push(scope.parameter); args.push(scope.expr); }
    for (const { specifier, parameter } of result.imports || []) {
      this.pluginImports ??= new Map();
      let name = this.pluginImports.get(specifier);
      if (!name) {
        do { name = this.temp('krasl_import'); } while (this.kraslIds?.has(name) || this.rootLets?.has(name));
        this.pluginImports.set(specifier, name);
      }
      parameters.push(parameter);
      args.push(name);
    }
    const body = (result.body ?? '').split('\n').map((line, i) => {
      const origin = result.sourceLines?.[i];
      return origin ? `${line}${MARK}${node.sourceLine + origin - 1}${MARK}` : line;
    }).join('\n');
    return `((${parameters.join(',')}) => {\n${body}\n})(${args.join(',')})`;
  }

  genLanguageEmbed(node: LanguageEmbed) {
    this.pluginOutput ??= new WeakMap();
    const cached = this.pluginOutput.get(node);
    if (cached !== undefined) return cached;
    const code = this.finishEmbed(node, this.compileEmbed(node));
    this.pluginOutput.set(node, code);
    return code;
  }

  expr(e: Expression | null | undefined): string {
    if (!e) return 'null';
    switch (e.type) {
      case 'Num': return e.raw && /^0[xob]/i.test(e.raw) ? e.raw : (Object.is(e.value, -0) ? '-0' : String(e.value));
      case 'BigInt': return `${e.value}n`;
      case 'Str': return JSON.stringify(e.value);
      case 'LanguageEmbed': return this.genLanguageEmbed(e);
      case 'Bool': return e.value ? 'true' : 'false';
      case 'Nil': return 'null';
      case 'Self': return 'this';
      case 'Super': return 'super';
      case 'Ident': return this.ident(e);
      case 'As': case 'Satisfies': case 'NonNull':
      case 'Paren': return `(${this.expr(e.expr)})`;
      case 'Template': return this.template(e);
      case 'List': return `[${e.elements.map((el) => (el.spread ? `...__k.iter(${this.expr(el.value)})` : this.expr(el.value))).join(', ')}]`;
      case 'Dict': return this.dict(e);
      case 'ListComp': return this.comprehension(e);
      case 'DictComp': return this.comprehension(e);
      case 'Range': return `__k.range(${this.expr(e.start)}, ${this.expr(e.end)}, ${e.inclusive})`;
      case 'Unary': {
        const a = this.expr(e.arg);
        if (e.op === '-') return e.arg.type === 'Num' ? `-${a}` : `__k.neg(${a})`;
        if (e.op === '+') return `(+${a})`;
        return `${e.op}${wrapUnary(a)}`;
      }
      case 'Binary': return this.binary(e.op, this.expr(e.left), this.expr(e.right), e.left, e.right);
      case 'Cond': return `(${this.expr(e.test)} ? ${this.expr(e.cons)} : ${this.expr(e.alt)})`;
      case 'Pipe': return this.expr(this.desugarPipe(e));
      case 'Call': { const L = this.innerOptional(e); return L ? this.optChain(e, L) : this.call(e); }
      case 'Raw': return e.code;
      case 'NativeLiteral': case 'NativeUnknown': throw this.error('cannot compile an inference-only expression', e);
      case 'New': {
        const callee = this.expr(e.callee);
        const { positional, kw } = this.args(e.args);
        return kw ? `__k.construct(${callee}, [${positional}], ${kw})` : `new ${wrapCallee(callee)}(${positional})`;
      }
      case 'Member': {
        const L = this.innerOptional(e);
        if (L) return this.optChain(e, L);
        const obj = this.expr(e.object);
        return `${wrapCallee(obj)}${e.optional ? '?.' : '.'}${e.prop}`;
      }
      case 'Index': {
        const L = this.innerOptional(e);
        if (L) return this.optChain(e, L);
        const obj = this.expr(e.object);
        return e.optional ? `__k.idxo(${obj}, ${this.expr(e.index)})` : `__k.idx(${obj}, ${this.expr(e.index)})`;
      }
      case 'Slice': return `__k.slice(${this.expr(e.object)}, ${e.start ? this.expr(e.start) : 'null'}, ${e.end ? this.expr(e.end) : 'null'}, ${e.step ? this.expr(e.step) : 'null'})`;
      case 'Lambda': return this.lambda(e);
      case 'IfExpr':
      case 'MatchExpr':
      case 'DoExpr': return this.blockExprIIFE(e);
      case 'Await': return `(await ${this.expr(e.arg)})`;
      case 'Yield': return `(yield${e.delegate ? '*' : ''}${e.arg ? ' ' + this.expr(e.arg) : ''})`;
      case 'ForeignExpr': return this.genForeignExpr(e);
      case 'PipeHole': return '__pipe';
    }
    throw this.error('cannot compile expression', e);
  }

  ident(e: NodeOf<'Ident'>) {
    const name = e.name;
    const found = this.scope.lookup(name);
    if (!found) {
      if (BUILTIN_NAMES.has(name)) {
        if (this.rootLets && this.rootLets.has(name)) return `__k.builtins.${name}`;
        this.usedBuiltins.add(name);
      }
    }
    return found ? this.ref(name) : mangle(name);
  }

  template(e: NodeOf<'Template'>): string {
    let out = '`';
    for (const p of e.parts) {
      if (typeof p === 'string') out += p.replace(/\\/g, '\\\\').replace(/`/g, '\\`').replace(/\$\{/g, '\\${').replace(/\n/g, '\\n').replace(/\r/g, '\\r');
      else {
        const v = this.expr(p.expr);
        out += p.fmt ? `\${__k.fmtSpec(${v}, ${JSON.stringify(p.fmt)})}` : (p.expr.type === 'Str' || p.expr.type === 'Template' ? `\${${v}}` : `\${__k.fmt(${v})}`);
      }
    }
    return out + '`';
  }

  dict(e: NodeOf<'Dict'>): string {
    if (!e.props.length) return '{}';
    const parts = e.props.map((p) => {
      if (p.spread) return `...${this.expr(p.value)}`;
      if (p.computed) return `[${this.expr(p.keyExpr)}]: ${this.expr(p.value)}`;
      if (p.shorthand) { const v = this.expr(p.value); return v === p.key ? v : `${propKey(p.key)}: ${v}`; }
      if (p.value.type === 'Lambda' && p.value.method) {
        const fn = this.genFunction(p.value.params, p.value.body, {});
        return `${propKey(p.key)}(${fn.params}) {\n${fn.body}\n}`;
      }
      return `${propKey(p.key)}: ${this.expr(p.value)}`;
    });
    const oneLine = `{ ${parts.join(', ')} }`;
    return oneLine.includes('\n') ? `{\n${parts.map((p) => indentStr(p)).join(',\n')}\n}` : oneLine;
  }

  comprehension(e: NodeOf<'ListComp' | 'DictComp'>): string {
    const isDict = e.type === 'DictComp';
    // compiled to an IIFE with plain loops (fast, no intermediate arrays)
    const res = this.temp('r');
    const code = this.capture(() => {
      this.pushScope('fn');
      this.fnStack.push({ noImplicit: true, isComp: true });
      this.ind = 1;
      this.emit(`const ${res} = ${isDict ? '{}' : '[]'};`);
      let depth = 0;
      for (const c of e.clauses) {
        if (c.kind === 'for') {
          const names = [...patternNames(c.first), ...(c.second ? patternNames(c.second) : [])];
          if (c.iter.type === 'Range' && !c.second && c.first.type === 'Ident') {
            const v = mangle(c.first.name);
            const end = this.temp('e');
            this.emit(`for (let ${v} = ${this.expr(c.iter.start)}, ${end} = ${this.expr(c.iter.end)}; ${v} ${c.iter.inclusive ? '<=' : '<'} ${end}; ${v}++) {`);
          } else if (c.second) {
            this.emit(`for (const [${this.pattern(c.first)}, ${this.pattern(c.second)}] of __k.pairs(${this.expr(c.iter)})) {`);
          } else this.emit(`for (const ${this.pattern(c.first)} of __k.iter(${this.expr(c.iter)})) {`);
          names.forEach((n) => this.scope.vars.set(n, { kind: 'let', mutable: false, redeclarable: true }));
        } else this.emit(`if (${this.expr(c.test)}) {`);
        this.ind++; depth++;
      }
      if (isDict) this.emit(`${res}[${this.expr(e.key)}] = ${this.expr(e.value)};`);
      else this.emit(`${res}.push(${this.expr(e.expr)});`);
      while (depth--) { this.ind--; this.emit('}'); }
      this.emit(`return ${res};`);
      this.fnStack.pop();
      this.popScope();
    });
    const isAsync = this.containsAwait(e);
    return isAsync ? `(await (async () => {\n${code}\n})())` : `(() => {\n${code}\n})()`;
  }

  binary(op: string, l: string, r: string, ln: Expression | null, rn: Expression | null) {
    const isLit = (n: Expression | null) => n && (n.type === 'Num' || n.type === 'Str' || n.type === 'Bool' || n.type === 'Template' || n.type === 'BigInt');
    const isNil = (n: Expression | null) => n && n.type === 'Nil';
    const numeric = (n: Expression | null) => n && (n.type === 'Num' || (n.type === 'Unary' && n.arg.type === 'Num') || n.type === 'Call' && n.callee.type === 'Ident' && ['len', 'int', 'num', 'float'].includes(n.callee.name));
    switch (op) {
      case '==': if (isNil(ln) || isNil(rn)) return `(${l} == ${r})`; return isLit(ln) || isLit(rn) ? `(${l} === ${r})` : `__k.eq(${l}, ${r})`;
      case '!=': if (isNil(ln) || isNil(rn)) return `(${l} != ${r})`; return isLit(ln) || isLit(rn) ? `(${l} !== ${r})` : `!__k.eq(${l}, ${r})`;
      case '===': return `(${l} === ${r})`;
      case '!==': return `(${l} !== ${r})`;
      case 'and': case '&&': return `(${l} && ${r})`;
      case 'or': case '||': return `(${l} || ${r})`;
      case '??': return `(${l} ?? ${r})`;
      case 'in': return `__k.has(${r}, ${l})`;
      case 'not in': return `!__k.has(${r}, ${l})`;
      case 'is': return `__k.is(${l}, ${r})`;
      case 'is not': return `!__k.is(${l}, ${r})`;
      case '<': case '>': case '<=': case '>=':
        return `(${l} ${op} ${r})`;
      case '|': case '&': case '^': return `(${l} ${op} ${r})`;
      case '//': return (numeric(ln) && numeric(rn)) ? `Math.floor(${l} / ${r})` : `__k.fdiv(${l}, ${r})`;
      case '+':
        if ((ln && (ln.type === 'Str' || ln.type === 'Template')) || (rn && (rn.type === 'Str' || rn.type === 'Template'))) return `(${l} + ${r})`;
        if (numeric(ln) || numeric(rn)) return `(${l} + ${r})`;
        return `__k.add(${l}, ${r})`;
      case '-': return numeric(ln) || numeric(rn) ? `(${l} - ${r})` : `__k.sub(${l}, ${r})`;
      case '*': return numeric(ln) && numeric(rn) ? `(${l} * ${r})` : `__k.mul(${l}, ${r})`;
      case '/': return numeric(ln) && numeric(rn) ? `(${l} / ${r})` : `__k.div(${l}, ${r})`;
      case '%': return numeric(ln) && numeric(rn) ? `(${l} % ${r})` : `__k.mod(${l}, ${r})`;
      case '**': return numeric(ln) && numeric(rn) ? `(${l} ** ${r})` : `__k.pow(${l}, ${r})`;
    }
    throw new Error('unknown operator ' + op);
  }

  desugarPipe(e: NodeOf<'Pipe'>): Expression {
    const { left, right } = e;
    // count placeholders `_` among call args
    const holeArgs = (call: NodeOf<'Call'>) => call.args.filter((a) => a.value.type === 'Ident' && a.value.name === '_' && !this.scope.lookup('_')).length;
    if (right.type === 'Call') {
      const holes = holeArgs(right);
      if (holes === 1) {
        return { ...right, args: right.args.map((a) => (a.value.type === 'Ident' && a.value.name === '_' ? { ...a, value: left } : a)) };
      }
      if (holes > 1) {
        // evaluate left once
        return { type: 'Call', line: e.line, col: e.col, pos: e.pos, callee: { type: 'Lambda', line: e.line, col: e.col, pos: e.pos, params: [{ name: '__pv', pattern: { type: 'Ident', name: '__pv', line: e.line, col: e.col, pos: e.pos } }], body: { expr: { ...right, args: right.args.map((a) => (a.value.type === 'Ident' && a.value.name === '_' ? { ...a, value: { type: 'Ident', name: '__pv', line: e.line, col: e.col, pos: e.pos } } : a)) } } }, args: [{ value: left }] };
      }
      if (containsHole(right)) return replaceHole(right, left);
      return { ...right, args: [{ value: left }, ...right.args] };
    }
    if (containsHole(right)) return replaceHole(right, left);
    return { type: 'Call', line: e.line, col: e.col, pos: e.pos, callee: right, args: [{ value: left }] };
  }

  args(args: Argument[]) {
    const positional = [];
    const named = [];
    let kwspread = null;
    for (const a of args) {
      if (a.spread) positional.push(`...__k.iter(${this.expr(a.value)})`);
      else if (a.kwspread) kwspread = this.expr(a.value);
      else if (a.name) named.push(`${propKey(a.name)}: ${this.expr(a.value)}`);
      else positional.push(this.expr(a.value));
    }
    let kw: string | null = null;
    if (named.length || kwspread) kw = `{ ${kwspread ? `...${kwspread}${named.length ? ', ' : ''}` : ''}${named.join(', ')} }`;
    return { positional: positional.join(', '), kw };
  }

  call(e: NodeOf<'Call'>): string {
    const { positional, kw } = this.args(e.args);
    const c = e.callee;
    if (c.type === 'Super') return `super(${positional})`;
    if (kw) {
      if (e.optional) return this.optChain(e, e); // f?.(k=1): __k.call would not short-circuit
      if (c.type === 'Member' && !c.optional) return `__k.callm(${this.expr(c.object)}, ${JSON.stringify(c.prop)}, [${positional}], ${kw})`;
      return `__k.call(${this.expr(c)}, [${positional}], ${kw})`;
    }
    const callee = this.expr(c);
    const code = `${wrapCallee(callee)}${e.optional ? '?.' : ''}(${positional})`;
    return this.isImplicitAsyncCall(e) ? `(await ${code})` : code;
  }

  // ---- optional chains: `a?.b.c()`, `a?.[0]()`, `o.m?.(1).x` short-circuit the whole chain like JS
  chainChild(n: ChainLink) { return n.type === 'Call' ? n.callee : n.object; }
  isChainLink(n: Expression): n is ChainLink { return !!n && (n.type === 'Member' || n.type === 'Index' || (n.type === 'Call' && n.callee.type !== 'Super')); }
  /** The optional link closest to the base of `n`'s chain (excluding `n` itself), or null. */
  innerOptional(n: ChainLink) {
    let found = null;
    for (let cur = this.chainChild(n); this.isChainLink(cur); cur = this.chainChild(cur)) if (cur.optional) found = cur;
    return found;
  }
  optChain(n: ChainLink, L: ChainLink): string {
    const plainCall = (c: Expression) => c.type === 'Call' && !c.args.some((a) => a.name || a.kwspread) && !this.isImplicitAsyncCall(c);
    // links from n down to L that JS chains natively (members and positional calls): emit one JS chain
    let native = true;
    for (let cur: Expression = n; this.isChainLink(cur); cur = this.chainChild(cur)) {
      if (!(cur.type === 'Member' || plainCall(cur))) { native = false; break; }
      if (cur === L) break;
    }
    if (native && n !== L) {
      const gen = (c: Expression): string => {
        if (this.isChainLink(c) && (c === L || this.innerOptional(c) !== null || c.optional)) {
          const inner = gen(this.chainChild(c));
          if (c.type === 'Member') return `${inner}${c.optional ? '?.' : '.'}${c.prop}`;
          if (c.type === 'Call') return `${inner}${c.optional ? '?.' : ''}(${this.args(c.args).positional})`;
        }
        return wrapCallee(this.expr(c));
      };
      return gen(n);
    }
    // otherwise: (base == null ? undefined : <chain from the base, with L as a plain link>)
    const member = L.type === 'Call' && L.callee.type === 'Member' && !L.callee.optional ? L.callee : null;
    const baseNode = member ? member.object : this.chainChild(L);
    let baseCode = this.expr(baseNode);
    let ref;
    if (/^[A-Za-z_$][\w$]*$/.test(baseCode)) ref = baseCode;
    else { ref = this.temp('oc'); this.chainTemps.push(ref); baseCode = `(${ref} = ${baseCode})`; }
    const raw: Expression = { type: 'Raw', code: ref, line: L.line, col: L.col, pos: L.pos };
    let test, plainL;
    if (member && L.type === 'Call') {
      test = `${wrapCallee(baseCode)}.${member.prop}`;
      plainL = { ...L, optional: false, callee: { ...member, object: raw } };
    } else {
      test = baseCode;
      plainL = L.type === 'Call' ? { ...L, optional: false, callee: raw } : { ...L, optional: false, object: raw };
    }
    const rebuild = (c: Expression): Expression => c === L ? plainL : c.type === 'Call' ? { ...c, callee: rebuild(c.callee) } :
      c.type === 'Member' || c.type === 'Index' ? { ...c, object: rebuild(c.object) } : c;
    return `(${test} == null ? undefined : ${this.expr(rebuild(n))})`;
  }

  lambda(e: NodeOf<'Lambda'>): string {
    const isAsync = e.async || (this.asyncLangs.size && this.containsAwait(e.body.block || e.body.expr));
    const body = e.body;
    if (body.expr && !this.isBlockExpr(body.expr) && !body.foreign) {
      // simple expression lambda: (a, b) => expr
      this.pushScope('fn');
      this.fnDepth++;
      this.fnStack.push({ noImplicit: false });
      const ps = e.params.map((p) => {
        if (p.rest && p.name !== null) { this.declare(p.name, { kind: 'param', mutable: true, jsLet: true }); return `...${mangle(p.name)}`; }
        for (const n of patternNames(p.pattern)) this.declare(n, { kind: 'param', mutable: true, jsLet: true });
        return this.pattern(p.pattern) + (p.default ? ` = ${this.expr(p.default)}` : '');
      });
      let b = this.expr(body.expr);
      this.fnStack.pop();
      this.fnDepth--;
      this.popScope();
      if (b.startsWith('{')) b = `(${b})`;
      return `${isAsync ? 'async ' : ''}(${ps.join(', ')}) => ${b}`;
    }
    const fn = this.genFunction(e.params, body, {});
    return `${isAsync ? 'async ' : ''}(${fn.params}) => {\n${fn.body}\n}`;
  }

  blockExprIIFE(e: BlockExpression): string {
    if (e.type === 'IfExpr' && this.simpleBlockExpr(e)) {
      const one = (b: Block) => { const stmt = b.body[0]; return stmt?.type === 'ExprStmt' ? this.expr(stmt.expr) : 'null'; };
      const chain = (n: NodeOf<'IfExpr'> | IfStatement): string => {
        const cons = this.withBlockScope(() => one(n.cons));
        let alt = 'null';
        const other = n.alt;
        if (other) alt = other.type === 'If' ? chain(other) : this.withBlockScope(() => one(other));
        return `(${this.cond(n.test)} ? ${cons} : ${alt})`;
      };
      return chain(e);
    }
    const isAsync = this.containsAwait(e);
    const code = this.capture(() => {
      this.ind = 1;
      this.fnStack.push({ noImplicit: false, iife: true });
      this.genInto(e, (v) => `return ${v};`);
      this.fnStack.pop();
    });
    return isAsync ? `(await (async () => {\n${code}\n})())` : `(() => {\n${code}\n})()`;
  }

  withBlockScope<T>(fn: () => T) { this.pushScope('block'); try { return fn(); } finally { this.popScope(); } }
}

// ---------- helpers ----------
export const MARK = '\u0001';
const MARK_RE = /\u0001\d+\u0001$/;
function kname(n: string) { return n.replace(/\./g, '_'); }
function indentStr(s: string, n = 1) { const pad = '  '.repeat(n); return s.split('\n').map((l) => (l ? pad + l : l)).join('\n'); }
function propKey(k = '') { return /^[A-Za-z_$][\w$]*$/.test(k) ? k : JSON.stringify(k); }
function propName(k: string) { return propKey(k); }
function wrapCallee(c: string) { return /^[\w$.]+$/.test(c) || /^__k\.\w+\(/.test(c) && balanced(c) || /\)$/.test(c) && /^[\w$.]+\(/.test(c) ? c : (/^\(.*\)$/s.test(c) && balanced(c.slice(1, -1)) ? c : `(${c})`); }
function wrapUnary(a: string) { return /^[\w$.]+$/.test(a) || /^\(.*\)$/s.test(a) ? a : `(${a})`; }
function balanced(s: string) { let d = 0; for (const ch of s) { if (ch === '(') d++; else if (ch === ')') { d--; if (d < 0) return false; } } return d === 0; }
export function patternNames(p: BindingPattern | undefined | null, out: string[] = []): string[] {
  if (!p) return out;
  switch (p.type) {
    case 'Ident': out.push(p.name); break;
    case 'ListPattern': p.elements.forEach((e) => e && patternNames(e.type === 'Rest' ? e.arg : e, out)); break;
    case 'DictPattern': p.props.forEach((pr) => patternNames(pr.value, out)); break;
    case 'DefaultPattern': patternNames(p.target, out); break;
  }
  return out;
}
function containsHole(n: unknown): boolean {
  if (!n || typeof n !== 'object') return false;
  if ('type' in n && n.type === 'PipeHole') return true;
  if ('type' in n && n.type === 'Lambda') return false;
  return Object.values(n).some(containsHole);
}
function replaceHole(n: Expression, val: Expression): Expression {
  return replace(n) as Expression;
  function replace(n: unknown): unknown {
  if (!n || typeof n !== 'object') return n;
      if (Array.isArray(n)) return n.map(replace);
    if ('type' in n && n.type === 'PipeHole') return val;
    return Object.fromEntries(Object.entries(n).map(([key, value]) => [key, replace(value)]));
  }
}
export { LANG_ALIASES, REMOTE_LANGS };
