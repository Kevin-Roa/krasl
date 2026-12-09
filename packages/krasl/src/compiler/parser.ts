import type { LanguageRegistry } from '../language.js';
import type {
  Argument, BindingPattern, Block, ClassDeclaration, ClassMember, Clause, DictItem, Expression, FnDecl, FunctionBody,
  IfStatement, Interface, ListItem, MatchArm, MatchPattern, Node, Parameter, Program, SourceLocation,
  Statement, Token, TokenKind, TokenOf, TypeAlias, TypeFunctionParam, TypeMember, TypeNode, TypeParameter, UseName,
} from './ast.js';

interface ParserState { tok: Token; lx: LexerState; ps: boolean[]; pe: number }

interface ParserOptions {
  posOffset?: number;
  lineOffset?: number;
  languageRegistry?: LanguageRegistry;
}
// Krasl parser: tokens -> AST.
import type { LexerState } from './lexer.js';
import { Lexer, KraslSyntaxError } from './lexer.js';
import { LANG_ALIASES } from './foreign.js';
import { lexerPlugins } from './plugin-syntax.js';

const ASSIGN_OPS = new Set(['=', '+=', '-=', '*=', '/=', '%=', '**=', '//=', '??=']);
// operators that may begin a continuation line (they can never start a statement)
const CONT_OPS = new Set(['.', '?.', '|>', '&&', '||', '??', '=>']);
const CONT_KW = new Set(['and', 'or']);

const BINARY_PREC: Partial<Record<string, number>> = {
  '??': 3,
  'or': 4, '||': 4,
  'and': 5, '&&': 5,
  // 6: prefix `not`
  '==': 7, '!=': 7, '===': 7, '!==': 7, '<': 7, '>': 7, '<=': 7, '>=': 7, 'is': 7, 'in': 7, 'not in': 7, 'is not': 7,
  'as': 7.5, 'satisfies': 7.5,
  '|': 8, '^': 9, '&': 10,
  '..': 11, '..=': 11,
  '+': 12, '-': 12,
  '*': 13, '/': 13, '//': 13, '%': 13,
  '**': 15,
};

export function parse(src: string, file?: string, opts?: ParserOptions) {
  return new Parser(src, file, opts).parseProgram();
}

export class Parser {
  file: string | undefined;
  lx: Lexer;
  src: string;
  parenStack: boolean[];
  posOffset: number;
  lineOffset: number;
  languageRegistry: LanguageRegistry | undefined;
  prevEnd: number;
  typeMode: 'annotation' | 'expr';
  inExtendsClause: boolean;
  tok: Token;

  constructor(src: string, file?: string, opts: ParserOptions = {}) {
    this.file = file;
    this.lx = new Lexer(src, file, lexerPlugins(opts.languageRegistry));
    this.src = this.lx.src;
    this.parenStack = [false];
    this.posOffset = opts.posOffset || 0;
    this.lineOffset = opts.lineOffset || 0;
    this.languageRegistry = opts.languageRegistry;
    this.prevEnd = 0; // end offset of the last consumed token
    this.typeMode = 'annotation'; // 'expr' after `as` / `satisfies`: a `?` may be a ternary
    this.inExtendsClause = false; // `A extends B ? X : Y`: `?` ends B
    this.tok = this.lx.next();
  }

  // ---------- token helpers ----------
  get inParens() { return this.parenStack[this.parenStack.length - 1]; }
  error(msg: string, tok: SourceLocation = this.tok) {
    return new KraslSyntaxError(msg, this.file, tok.line, tok.col, this.src);
  }
  advance<K extends TokenKind>(kind: K): TokenOf<K>;
  advance(): Token;
  advance(kind?: TokenKind): Token {
    const t = this.tok;
    if (kind !== undefined && t.t !== kind) throw this.error(`expected a ${kind} token`, t);
    this.prevEnd = t.e;
    this.tok = this.lx.next();
    return t;
  }
  is(t: TokenKind, v?: Token['v']) { return this.tok.t === t && (v === undefined || this.tok.v === v); }
  isOp(v: string) { return this.tok.t === 'op' && this.tok.v === v; }
  isKw(v: string) { return this.tok.t === 'kw' && this.tok.v === v; }
  eat<K extends TokenKind>(t: K, v?: Token['v']): TokenOf<K> | null { if (this.is(t, v)) return this.advance(t); return null; }
  eatOp(v: string): TokenOf<'op'> | null { return this.eat('op', v); }
  eatKw(v: string): TokenOf<'kw'> | null { return this.eat('kw', v); }
  expect<K extends TokenKind>(t: K, v?: Token['v'], what?: string): TokenOf<K> {
    if (this.is(t, v)) return this.advance(t);
    const got = this.tok.t === 'eof' ? 'end of file' : `'${this.tok.v}'`;
    throw this.error(`expected ${what || `'${v ?? t}'`} but found ${got}`);
  }
  expectOp(v: string): TokenOf<'op'> { return this.expect('op', v); }
  expectIdent(what = 'identifier') {
    if (this.tok.t === 'id') return this.advance('id').v;
    // allow some keywords as identifiers in safe places
    throw this.error(`expected ${what} but found '${this.tok.v}'`);
  }
  node<K extends Node['type']>(type: K, tok: SourceLocation & { s: number }, props: Omit<Extract<Node, { type: K }>, 'type' | 'line' | 'col' | 'pos'>): Extract<Node, { type: K }> {
    return { type, line: tok.line, col: tok.col, pos: tok.s, ...props } as Extract<Node, { type: K }>;
  }
  save(): ParserState { return { tok: this.tok, lx: this.lx.save(), ps: this.parenStack.slice(), pe: this.prevEnd }; }
  restore(s: ParserState) { this.tok = s.tok; this.lx.restore(s.lx); this.parenStack = s.ps; this.prevEnd = s.pe; }

  withParens<T>(val: boolean, fn: () => T) {
    this.parenStack.push(val);
    try { return fn(); } finally { this.parenStack.pop(); }
  }
  // parse in a context where `ident {` must not be read as a foreign block (if/while/for/match headers)
  condition<T>(fn: () => T) {
    const prev = this.lx.noForeignBlock;
    this.lx.noForeignBlock = true;
    try { return this.withParens(false, fn); } finally { this.lx.noForeignBlock = prev; }
  }
  // advance past the current token, lexing the following token with foreign blocks disabled
  advanceIntoCondition() {
    const prev = this.lx.noForeignBlock;
    this.lx.noForeignBlock = true;
    const t = this.advance();
    this.lx.noForeignBlock = prev;
    return t;
  }

  atStmtEnd() {
    return this.tok.t === 'eof' || this.isOp('}') || this.isOp(';') || this.tok.nl;
  }
  endStmt() {
    if (this.eatOp(';')) return;
    if (this.tok.t === 'eof' || this.isOp('}') || this.tok.nl) return;
    throw this.error(`unexpected '${this.tok.v}' (expected end of statement)`);
  }

  // ---------- program & statements ----------
  parseProgram(): Program {
    const body = [];
    while (this.tok.t !== 'eof') {
      if (this.eatOp(';')) continue;
      body.push(this.parseStatement());
    }
    return { type: 'Program', body: this.groupOverloads(body) };
  }

  parseBlock(): Block {
    const open = this.expectOp('{');
    return this.withParens(false, () => {
      const body = [];
      while (!this.isOp('}')) {
        if (this.tok.t === 'eof') throw this.error("unterminated block (missing '}')", open);
        if (this.eatOp(';')) continue;
        body.push(this.parseStatement());
      }
      this.advance();
      return this.node('Block', open, { body: this.groupOverloads(body) });
    });
  }

  parseStatement(): Statement {
    const t = this.tok;
    if (this.isOp('@')) return this.parseDecorated();
    if (t.t === 'kw') {
      switch (t.v) {
        case 'let': case 'var': { const s = this.parseLet(); this.endStmt(); return s; }
        case 'fn': if (this.peekIsNamedFn()) return this.parseFnDecl(); break;
        case 'async': {
          const s = this.save();
          this.advance();
          if (this.isKw('fn') && this.peekIsNamedFn()) return this.parseFnDecl(true);
          this.restore(s);
          break;
        }
        case 'class': return this.parseClass();
        case 'return': {
          this.advance();
          const value = this.atStmtEnd() ? null : this.parseExpr();
          this.endStmt();
          return this.node('Return', t, { value });
        }
        case 'if': return this.parseIf();
        case 'match': { const m = this.parseMatch(); this.endStmtOpt(); return { ...m, type: 'Match', stmt: true }; }
        case 'for': return this.parseFor();
        case 'while': {
          this.advanceIntoCondition();
          const test = this.condition(() => this.parseExpr());
          const body = this.parseBlock();
          return this.node('While', t, { test, body });
        }
        case 'loop': { this.advance(); const body = this.parseBlock(); return this.node('Loop', t, { body }); }
        case 'break': { this.advance(); this.endStmt(); return this.node('Break', t, {}); }
        case 'continue': { this.advance(); this.endStmt(); return this.node('Continue', t, {}); }
        case 'throw': { this.advance(); const value = this.parseExpr(); this.endStmt(); return this.node('Throw', t, { value }); }
        case 'try': return this.parseTry();
        case 'use': { const u = this.parseUse(); this.endStmt(); return u; }
        case 'export': return this.parseExport();
        case 'defer': {
          this.advance();
          const body = this.isOp('{') ? this.parseBlock() : this.parseExpr();
          this.endStmtOpt();
          return this.node('Defer', t, { body });
        }
      }
    }
    if (t.t === 'id' && (t.v === 'type' || t.v === 'interface') && this.peekTypeDecl()) {
      return t.v === 'type' ? this.parseTypeAlias() : this.parseInterface();
    }
    if (t.t === 'id' && (t.v === 'enum' || t.v === 'namespace') && this.peekNamedBlock()) {
      return t.v === 'enum' ? this.parseEnum() : this.parseNamespace();
    }
    if (t.t === 'foreign' && (t.v.mode === 'block' || t.v.mode === 'line')) {
      // statement-level foreign code, unless it's used as the head of an expression (e.g. `py`x` + 1`)
      if (t.v.mode === 'line' || !this.foreignContinuesAsExpr()) {
        const token = this.advance('foreign');
        this.endStmtOpt();
        if (token.v.plugin) return this.node('ExprStmt', t, { expr: this.pluginEmbed(token) });
        return this.node('ForeignStmt', t, { lang: token.v.lang, jsx: token.v.jsx, mode: token.v.mode, code: token.v.code, line0: token.v.line0 });
      }
    }
    // expression or assignment
    const expr = this.parseExpr();
    if (this.tok.t === 'op' && ASSIGN_OPS.has(this.tok.v)) {
      const op = this.advance(this.tok.t).v;
      this.checkAssignTarget(expr, op);
      const value = this.parseExpr();
      this.endStmt();
      return this.node('Assign', t, { target: expr, op, value });
    }
    this.endStmt();
    return this.node('ExprStmt', t, { expr });
  }

  endStmtOpt() { this.eatOp(';'); }

  foreignContinuesAsExpr() {
    // after a block foreign token, check whether an operator follows on the same line
    const s = this.save();
    this.advance();
    const cont = !this.tok.nl && this.tok.t === 'op' && !['}', ';', ')'].includes(this.tok.v);
    this.restore(s);
    return cont;
  }

  checkAssignTarget(expr: Expression, op: string) {
    const ok = expr.type === 'Ident' || expr.type === 'Member' || expr.type === 'Index' ||
      (op === '=' && (expr.type === 'List' || expr.type === 'Dict'));
    if (!ok) throw this.error('invalid assignment target');
  }

  peekIsNamedFn() {
    // `fn name(` vs `fn(` (anonymous function expression)
    const s = this.save();
    this.advance();
    const named = this.tok.t === 'id';
    this.restore(s);
    return named;
  }

  parseLet(): Extract<Statement, { type: 'Let' }> {
    const kw = this.advance('kw');
    const target = this.parseBindingPattern();
    let typeAnn = null;
    if (this.eatOp(':')) typeAnn = this.parseType();
    let value = null;
    if (this.eatOp('=')) value = this.parseExpr();
    else if (target.type !== 'Ident') throw this.error('destructuring declaration needs a value');
    return this.node('Let', kw, { kind: kw.v, target, value, typeAnn });
  }

  // binding patterns: ident | [a, b, ...rest] | {a, b: c, ...rest} with defaults
  parseBindingPattern(): BindingPattern {
    const t = this.tok;
    if (this.isOp('[')) {
      this.advance();
      return this.withParens(true, () => {
        const elements = [];
        while (!this.isOp(']')) {
          if (this.eatOp('...')) elements.push(this.node('Rest', t, { arg: this.parseBindingPattern() }));
          else if (this.isOp(',')) elements.push(null);
          else elements.push(this.parseBindingElement());
          if (!this.eatOp(',')) break;
        }
        this.expectOp(']');
        return this.node('ListPattern', t, { elements });
      });
    }
    if (this.isOp('{')) {
      this.advance();
      return this.withParens(true, () => {
        const props = [];
        while (!this.isOp('}')) {
          if (this.eatOp('...')) { props.push({ rest: true, value: this.parseBindingPattern() }); }
          else {
            const keyTok = this.tok;
            const key = keyTok.t === 'str' ? this.advance('str').v : this.expectIdentOrKw('property name');
            let value: BindingPattern = this.node('Ident', keyTok, { name: key });
            if (this.eatOp(':')) value = this.parseBindingPattern();
            if (this.eatOp('=')) value = this.node('DefaultPattern', keyTok, { target: value, value: this.parseExpr() });
            props.push({ key, value });
          }
          if (!this.eatOp(',')) break;
        }
        this.expectOp('}');
        return this.node('DictPattern', t, { props });
      });
    }
    const name = this.expectIdent('variable name');
    return this.node('Ident', t, { name });
  }

  parseBindingElement(): BindingPattern {
    const t = this.tok;
    const target = this.parseBindingPattern();
    if (this.eatOp('=')) return this.node('DefaultPattern', t, { target, value: this.parseExpr() });
    return target;
  }

  expectIdentOrKw(what: string) {
    if (this.tok.t === 'id' || this.tok.t === 'kw') return this.advance(this.tok.t).v;
    throw this.error(`expected ${what}`);
  }

  // ---------- types ----------
  // Type annotations parse to a type AST: `T*` nodes with `pos` / `end` offsets. Codegen erases
  // them; the type checker (src/types) reads them. Generic arguments are written in brackets:
  // `list[int]`, `dict[str, int]`, `Box[T]`.
  //
  //   type    := union ('extends' union '?' type ':' type)?          conditional type
  //   union   := '|'? inter ('|' inter)*
  //   inter   := '&'? prefix ('&' prefix)*
  //   prefix  := 'keyof' prefix | 'readonly' prefix | 'infer' NAME | 'typeof' NAME('.' NAME)* | postfix
  //   postfix := primary ('[' ']' | '[' type ']' | '?')*               array, indexed access, optional
  //   primary := NAME('.' NAME)* ('[' type, ... ']')? | literal | '(' type ')' | fn type | tuple | object

  /** Parse a type annotation. The top node also gets `text`, the annotation's source. */
  parseType(mode: 'annotation' | 'expr' = 'annotation'): TypeNode {
    const start = this.tok.s;
    const prevMode = this.typeMode, prevExt = this.inExtendsClause;
    this.typeMode = mode;
    this.inExtendsClause = false;
    try {
      const node = this.parseTypeCond();
      node.text = this.src.slice(start, this.prevEnd);
      return node;
    } finally { this.typeMode = prevMode; this.inExtendsClause = prevExt; }
  }

  /** Inside brackets of a type: newlines are free, `?` is always optional, conditionals restart. */
  typeNested<T>(fn: () => T) {
    const prevMode = this.typeMode, prevExt = this.inExtendsClause;
    this.typeMode = 'annotation';
    this.inExtendsClause = false;
    try { return this.withParens(true, fn); } finally { this.typeMode = prevMode; this.inExtendsClause = prevExt; }
  }

  tend<T extends TypeNode>(n: T) { n.end = this.prevEnd; return n; }
  /** A token-like position for a node that starts where `n` starts. */
  tat(n: { line: number; col: number; pos: number }) { return { line: n.line, col: n.col, s: n.pos }; }

  startsType(tok: Token) {
    if (tok.t === 'id' || tok.t === 'str' || tok.t === 'num') return true;
    if (tok.t === 'kw') return tok.v === 'fn' || tok.v === 'nil' || tok.v === 'true' || tok.v === 'false';
    return tok.t === 'op' && (tok.v === '(' || tok.v === '[' || tok.v === '{' || tok.v === '-');
  }

  peekStartsType() {
    const s = this.save();
    this.advance();
    const yes = !this.tok.nl && this.startsType(this.tok);
    this.restore(s);
    return yes;
  }

  parseTypeCond(): TypeNode {
    const t = this.tok;
    const check = this.parseTypeUnion();
    if (this.isKw('extends') && (!this.tok.nl || this.inParens)) {
      this.advance();
      const prev = this.inExtendsClause;
      this.inExtendsClause = true;
      let ext;
      try { ext = this.parseTypeUnion(); } finally { this.inExtendsClause = prev; }
      this.expectOp('?');
      const yes = this.typeNested(() => this.parseTypeCond());
      this.expectOp(':');
      const no = this.parseTypeCond();
      return this.tend(this.node('TCond', t, { check, ext, yes, no }));
    }
    return check;
  }

  // a line can never start with `|` or `&`, so unions and intersections continue across newlines
  parseTypeUnion(): TypeNode {
    const t = this.tok;
    this.eatOp('|');
    const types = [this.parseTypeInter()];
    while (this.isOp('|')) { this.advance(); types.push(this.parseTypeInter()); }
    return types.length === 1 ? types[0] : this.tend(this.node('TUnion', t, { types }));
  }

  parseTypeInter(): TypeNode {
    const t = this.tok;
    this.eatOp('&');
    const types = [this.parseTypePrefix()];
    while (this.isOp('&')) { this.advance(); types.push(this.parseTypePrefix()); }
    return types.length === 1 ? types[0] : this.tend(this.node('TInter', t, { types }));
  }

  parseTypePrefix(): TypeNode {
    const t = this.tok;
    if (t.t === 'id' && (t.v === 'keyof' || t.v === 'readonly' || t.v === 'infer' || t.v === 'typeof') && this.peekStartsType()) {
      this.advance();
      if (t.v === 'keyof') return this.tend(this.node('TKeyof', t, { arg: this.parseTypePrefix() }));
      if (t.v === 'readonly') return this.tend(this.node('TReadonly', t, { arg: this.parseTypePrefix() }));
      if (t.v === 'infer') return this.tend(this.node('TInfer', t, { name: this.expectIdent('type parameter name') }));
      let name = this.isKw('self') ? (this.advance(), 'self') : this.expectIdent('name');
      while (this.isOp('.') && !this.tok.nl) { this.advance(); name += '.' + this.expectIdentOrKw('name'); }
      return this.parseTypePostfix(this.tend(this.node('TTypeof', t, { name })));
    }
    return this.parseTypePostfix(this.parseTypePrimary());
  }

  parseTypePostfix(node: TypeNode): TypeNode {
    for (;;) {
      if (this.isOp('[') && !this.tok.nl) {
        this.advance();
        if (this.eatOp(']')) { node = this.tend(this.node('TArray', this.tat(node), { elem: node })); continue; }
        const index = this.typeNested(() => this.parseTypeCond());
        this.expectOp(']');
        node = this.tend(this.node('TIndex', this.tat(node), { object: node, index }));
      } else if (this.isOp('?') && !this.tok.nl && this.optionalMark()) {
        this.advance();
        node = this.tend(this.node('TOptional', this.tat(node), { arg: node }));
      } else return node;
    }
  }

  /** Is the `?` after a type the optional mark (`T?`), rather than part of a conditional or ternary? */
  optionalMark() {
    if (this.inExtendsClause) return false;
    if (this.typeMode !== 'expr') return true;
    // `x as T ? a : b`: a type after the `?` means a ternary
    const s = this.save();
    this.advance();
    const ternary = this.startsType(this.tok);
    this.restore(s);
    return !ternary;
  }

  parseTypePrimary(): TypeNode {
    const t = this.tok;
    if (this.isOp('(')) {
      // `(T)` groups; `(A, B) -> R` and `(x: A) -> R` are function types
      const params = this.parseFnTypeParams();
      if (this.eatOp('->')) return this.tend(this.node('TFn', t, { typeParams: null, params, ret: this.parseTypeCond() }));
      if (params.length === 1 && !params[0].name && !params[0].rest) return params[0].type;
      throw this.error("expected '->' after the parameters of a function type", t);
    }
    if (this.isKw('fn')) {
      this.advance();
      const typeParams = this.isOp('[') && !this.tok.nl ? this.parseTypeParams() : null;
      if (!this.isOp('(') || this.tok.nl) return this.tend(this.node('TFn', t, { typeParams, params: null, ret: null })); // any function
      const params = this.parseFnTypeParams();
      const ret = this.eatOp('->') ? this.parseTypeCond() : null;
      return this.tend(this.node('TFn', t, { typeParams, params, ret }));
    }
    if (this.isOp('[')) {
      // `[T]` is a list of T, `[A, B]` a tuple, `[]` the empty tuple
      this.advance();
      const elements = this.typeNested(() => {
        const out = [];
        while (!this.isOp(']')) {
          const et = this.tok;
          const rest = !!this.eatOp('...');
          let name = null;
          if (this.tok.t === 'id' && this.peekIsOp(':')) { name = this.advance(this.tok.t).v; this.advance(); }
          out.push({ name, rest, type: this.parseTypeCond(), pos: et.s });
          if (!this.eatOp(',')) break;
        }
        return out;
      });
      this.expectOp(']');
      if (elements.length === 1 && !elements[0].name && !elements[0].rest) return this.tend(this.node('TArray', t, { elem: elements[0].type }));
      return this.tend(this.node('TTuple', t, { elements }));
    }
    if (this.isOp('{')) return this.parseObjectType();
    if (t.t === 'str') { this.advance(); return this.tend(this.node('TLit', t, { value: t.v })); }
    if (t.t === 'num') { this.advance(); return this.tend(this.node('TLit', t, { value: t.v })); }
    if (this.isOp('-')) {
      this.advance();
      const n = this.expect<'num'>('num', undefined, 'a number');
      return this.tend(this.node('TLit', t, { value: -n.v }));
    }
    if (this.isKw('true') || this.isKw('false')) { this.advance(); return this.tend(this.node('TLit', t, { value: t.v === 'true' })); }
    if (this.isKw('nil')) { this.advance(); return this.tend(this.node('TName', t, { name: 'nil', args: null })); }
    if (t.t === 'id') {
      let name = this.advance('id').v;
      while (this.isOp('.') && !this.tok.nl) { this.advance(); name += '.' + this.expectIdentOrKw('type name'); }
      let args = null;
      if (this.isOp('[') && !this.tok.nl && !this.peekIsOp(']')) args = this.parseTypeArgs();
      return this.tend(this.node('TName', t, { name, args }));
    }
    const got = t.t === 'eof' ? 'end of file' : `'${t.v}'`;
    throw this.error(`expected a type but found ${got}`);
  }

  peekIsOp(v: string) {
    const s = this.save();
    this.advance();
    const yes = this.isOp(v);
    this.restore(s);
    return yes;
  }

  /** `[A, B]`: generic arguments. */
  parseTypeArgs(): TypeNode[] {
    this.expectOp('[');
    const args = this.typeNested(() => {
      const out = [];
      while (!this.isOp(']')) { out.push(this.parseTypeCond()); if (!this.eatOp(',')) break; }
      return out;
    });
    this.expectOp(']');
    return args;
  }

  /** `(int, str)`, `(x: int, y?: str, ...rest: int[])` */
  parseFnTypeParams(): TypeFunctionParam[] {
    this.expectOp('(');
    const params = this.typeNested(() => {
      const out = [];
      while (!this.isOp(')')) {
        const pt = this.tok;
        const rest = !!this.eatOp('...');
        let name = null, optional = false;
        if ((this.tok.t === 'id' || this.isKw('self')) && (this.peekIsOp(':') || this.peekIsOp('?'))) {
          const s = this.save();
          const n = this.expectIdentOrKw('parameter name');
          const opt = !!this.eatOp('?');
          if (this.eatOp(':')) { name = n; optional = opt; } else this.restore(s);
        }
        out.push({ name, optional, rest, type: this.parseTypeCond(), pos: pt.s });
        if (!this.eatOp(',')) break;
      }
      return out;
    });
    this.expectOp(')');
    return params;
  }

  /** `[T, U: Bound, V extends Bound = Default]` */
  parseTypeParams(): TypeParameter[] {
    this.expectOp('[');
    const params = this.withParens(true, () => {
      const out = [];
      while (!this.isOp(']')) {
        const pt = this.tok;
        const name = this.expectIdent('type parameter name');
        let constraint = null, def = null;
        if (this.eatOp(':') || this.eatKw('extends')) constraint = this.parseType();
        if (this.eatOp('=')) def = this.parseType();
        out.push({ name, constraint, default: def, pos: pt.s, end: pt.e, line: pt.line, col: pt.col });
        if (!this.eatOp(',')) break;
      }
      return out;
    });
    this.expectOp(']');
    return params;
  }

  parseObjectType(): TypeNode {
    const t = this.expectOp('{');
    const members = this.typeNested(() => this.parseTypeMembers());
    this.expectOp('}');
    if (members.length === 1 && members[0].kind === 'mapped') {
      const m = members[0];
      return this.tend(this.node('TMapped', t, { param: m.param, constraint: m.constraint, as: m.as, value: m.value, optional: m.optional, readonly: m.readonly }));
    }
    return this.tend(this.node('TObject', t, { members }));
  }

  /** Members of an object type or interface body, up to (not including) the closing `}`. */
  parseTypeMembers(): TypeMember[] {
    const members = [];
    while (!this.isOp('}')) {
      if (this.tok.t === 'eof') throw this.error("expected '}' to close the type");
      if (this.eatOp(',') || this.eatOp(';')) continue;
      members.push(this.parseTypeMember());
      if (!this.isOp('}') && !this.isOp(',') && !this.isOp(';') && !this.tok.nl) {
        throw this.error(`expected ',' or a new line after a member but found '${this.tok.v}'`);
      }
    }
    return members;
  }

  parseTypeMember(): TypeMember {
    const t = this.tok;
    // readonly / -readonly / +readonly
    let readonly: string | null = null;
    if ((this.isOp('-') || this.isOp('+')) && this.peekIs('id', 'readonly')) { readonly = this.advance('op').v; this.advance(); }
    else if (this.tok.t === 'id' && this.tok.v === 'readonly' && !this.peekIsOp(':') && !this.peekIsOp('?') && !this.peekIsOp('(')) { this.advance(); readonly = '+'; }
    if (this.isOp('[')) {
      this.advance();
      const name = this.expectIdentOrKw('key name');
      if (this.eatKw('in')) {
        // mapped type: [K in keyof T]?: T[K]
        const constraint = this.parseTypeCond();
        const as = this.eatKw('as') ? this.parseTypeCond() : null;
        this.expectOp(']');
        let optional: string | null = null;
        if (this.isOp('-') || this.isOp('+')) { optional = this.advance('op').v; this.expectOp('?'); }
        else if (this.eatOp('?')) optional = '+';
        this.expectOp(':');
        return { kind: 'mapped', param: name, constraint, as, value: this.parseTypeCond(), optional, readonly, pos: t.s };
      }
      this.expectOp(':');
      const keyType = this.parseTypeCond();
      this.expectOp(']');
      this.expectOp(':');
      return { kind: 'index', keyName: name, keyType, value: this.parseTypeCond(), readonly: !!readonly, pos: t.s };
    }
    if (this.isKw('fn') && !this.peekIsOp(':') && !this.peekIsOp('?')) this.advance(); // `fn name(...)` method
    const keyTok = this.tok;
    let key;
    if (keyTok.t === 'str') key = this.advance('str').v;
    else if (keyTok.t === 'num') key = String(this.advance(this.tok.t).v);
    else key = this.expectIdentOrKw('member name');
    const optional = !!this.eatOp('?');
    if ((this.isOp('[') || this.isOp('(')) && !this.tok.nl) {
      const typeParams = this.isOp('[') ? this.parseTypeParams() : null;
      const params = this.parseFnTypeParams();
      const ret = this.eatOp('->') || this.eatOp(':') ? this.parseTypeCond() : null;
      return { kind: 'method', key, optional, typeParams, params, ret, readonly: !!readonly, pos: keyTok.s, end: keyTok.e };
    }
    this.expectOp(':');
    return { kind: 'prop', key, optional, readonly: !!readonly, value: this.parseTypeCond(), pos: keyTok.s, end: keyTok.e };
  }

  peekIs(t: TokenKind, v?: Token['v']) {
    const s = this.save();
    this.advance();
    const yes = this.is(t, v);
    this.restore(s);
    return yes;
  }

  // ---------- type declarations ----------
  /** `type Name[...] =` or `interface Name ...` at the start of a statement (both are contextual words). */
  peekTypeDecl() {
    const kind = this.tok.v;
    const s = this.save();
    this.advance();
    let yes = false;
    if (this.tok.t === 'id' && !this.tok.nl) {
      this.advance();
      if (kind === 'type') yes = this.isOp('=') || (this.isOp('[') && !this.tok.nl);
      else yes = this.isOp('{') || this.isKw('extends') || (this.isOp('[') && !this.tok.nl);
    }
    this.restore(s);
    return yes;
  }

  parseTypeAlias(): TypeAlias {
    const kw = this.advance();
    const nameTok = this.tok;
    const name = this.expectIdent('type name');
    const typeParams = this.isOp('[') ? this.parseTypeParams() : null;
    this.expectOp('=');
    const value = this.parseType();
    this.endStmt();
    return this.node('TypeAlias', kw, { name, nameStart: nameTok.s, typeParams, value, end: this.prevEnd });
  }

  parseInterface(): Interface {
    const kw = this.advance();
    const nameTok = this.tok;
    const name = this.expectIdent('interface name');
    const typeParams = this.isOp('[') ? this.parseTypeParams() : null;
    const ext = [];
    if (this.eatKw('extends')) {
      do ext.push(this.parseType()); while (this.eatOp(','));
    }
    this.expectOp('{');
    const members = this.typeNested(() => this.parseTypeMembers());
    this.expectOp('}');
    this.endStmtOpt();
    return this.node('Interface', kw, { name, nameStart: nameTok.s, typeParams, extends: ext, members, end: this.prevEnd });
  }

  parseParams(): Parameter[] {
    this.expectOp('(');
    return this.withParens(true, () => {
      const params: Parameter[] = [];
      while (!this.isOp(')')) {
        const t = this.tok;
        if (this.eatOp('...')) {
          const name = this.expectIdent('rest parameter name');
          const typeAnn = this.eatOp(':') ? this.parseType() : null;
          params.push({ name, rest: true, line: t.line, pos: t.s, typeAnn });
        } else if (this.isKw('self') ) {
          // init(self.x, self.y) shorthand: assigns the argument to the field
          this.advance(); this.expectOp('.');
          const name = this.expectIdentOrKw('field name');
          let def = null;
          const typeAnn = this.eatOp(':') ? this.parseType() : null;
          if (this.eatOp('=')) def = this.parseExpr();
          params.push({ name, selfAssign: true, default: def, line: t.line, pos: t.s, typeAnn });
        } else {
          const pattern = this.parseBindingPattern();
          const typeAnn = this.eatOp(':') ? this.parseType() : null;
          let def = null;
          if (this.eatOp('=')) def = this.parseExpr();
          params.push({ name: pattern.type === 'Ident' ? pattern.name : null, pattern, default: def, line: t.line, pos: t.s, typeAnn });
        }
        if (!this.eatOp(',')) break;
      }
      this.expectOp(')');
      return params;
    });
  }

  pluginEmbed(t: TokenOf<'foreign'>): Extract<Expression, { type: 'LanguageEmbed' }> {
    const plugin = this.languageRegistry?.get(t.v.lang);
    return this.node('LanguageEmbed', t, {
      tag: t.v.lang,
      source: t.v.code,
      sourceLine: (t.v.line0 || t.line) + this.lineOffset,
      ...(t.v.sourceColumn ? { sourceColumn: t.v.sourceColumn } : {}),
      form: t.v.mode === 'inline' ? 'inline' : t.v.mode,
      pluginId: plugin?.id,
      resultType: plugin?.resultType,
    });
  }

  // fn body: `=> expr`, `{ block }` or a foreign block (`py { ... }`, `r { ... }`)
  parseFnBody(): FunctionBody {
    if (this.eatOp('=>')) return { expr: this.parseExpr() };
    if (this.tok.t === 'foreign' && this.tok.v.mode === 'block') {
      const t = this.advance('foreign');
      if (t.v.plugin) return { expr: this.pluginEmbed(t) };
      return { foreign: { lang: t.v.lang, jsx: t.v.jsx, code: t.v.code, pos: t.s, line: t.line, line0: t.v.line0 } };
    }
    if (this.tok.t === 'id' && (LANG_ALIASES[this.tok.v] || this.languageRegistry?.get(this.tok.v))) {
      throw this.error(`expected '{' after language tag '${this.tok.v}'`);
    }
    return { block: this.parseBlock() };
  }

  parseFnDecl(isAsync = false): FnDecl {
    const kw = this.expect<'kw'>('kw', 'fn');
    const namePos = this.tok.s;
    const name = this.expectIdent('function name');
    const typeParams = this.isOp('[') && !this.tok.nl ? this.parseTypeParams() : null;
    const params = this.parseParams();
    let ret = null;
    if (this.eatOp(':') || this.eatOp('->')) ret = this.parseType();
    const body = ret && this.eatOp(';') ? null : this.parseFnBody();
    if (body?.expr) this.endStmtOpt();
    return this.node('FnDecl', kw, { name, namePos, typeParams, params, body, async: isAsync, ret });
  }

  peekNamedBlock() {
    const saved = this.save();
    this.advance();
    const named = this.tok.t === 'id' && !this.tok.nl;
    if (named) this.advanceIntoCondition();
    const result = named && this.isOp('{');
    this.restore(saved);
    return result;
  }

  parseEnum(): Extract<Statement, { type: 'Enum' }> {
    const start = this.advanceIntoCondition();
    const namePos = this.tok.s;
    const name = this.expectIdent('enum name');
    const open = this.expectOp('{');
    const members = [];
    const names = new Set();
    let next = 0;
    while (!this.isOp('}')) {
      if (this.tok.t === 'eof') throw this.error("unterminated enum (missing '}')", open);
      const t = this.tok;
      const member = this.expectIdentOrKw('enum member');
      if (names.has(member)) throw this.error(`duplicate enum member '${member}'`, t);
      names.add(member);
      let value;
      if (this.eatOp('=')) {
        const negative = !!this.eatOp('-');
        if (this.tok.t === 'num') value = (negative ? -1 : 1) * this.advance(this.tok.t).v;
        else if (this.tok.t === 'str' && !negative) value = this.advance(this.tok.t).v;
        else throw this.error('expected an integer or string enum value');
      } else value = next;
      if (typeof value !== 'string' && !Number.isSafeInteger(value)) throw this.error('expected a safe integer enum value', t);
      next = typeof value === 'number' ? value + 1 : NaN;
      members.push({ name: member, pos: t.s, value });
      if (!this.eatOp(',') && !this.eatOp(';') && !this.isOp('}') && !this.tok.nl) throw this.error('expected an enum member separator');
    }
    this.advance();
    return this.node('Enum', start, { name, namePos, members });
  }

  parseNamespace(): Extract<Statement, { type: 'Namespace' }> {
    const start = this.advanceIntoCondition();
    const namePos = this.tok.s;
    const name = this.expectIdent('namespace name');
    const body = this.parseBlock();
    return this.node('Namespace', start, { name, namePos, body });
  }

  parseDecorators(): Expression[] {
    const decorators = [];
    while (this.eatOp('@')) {
      decorators.push(this.parseExpr());
      if (!this.tok.nl) throw this.error('expected a new line after decorator');
    }
    return decorators;
  }

  parseDecorated(): Statement {
    const decorators = this.parseDecorators();
    const decl = this.parseStatement();
    if ((decl.type !== 'FnDecl' && decl.type !== 'Class') || (decl.type === 'FnDecl' && !decl.body)) {
      throw this.error('decorators apply to function and class implementations', this.tat(decl));
    }
    return { ...decl, decorators: [...decorators, ...decl.decorators ?? []] };
  }

  // A signature group belongs to the immediately following implementation in the same scope.
  groupOverloads(decls: Statement[]): Statement[];
  groupOverloads(decls: ClassMember[]): ClassMember[];
  groupOverloads(decls: (Statement | ClassMember)[]): (Statement | ClassMember)[] {
    const out: (Statement | ClassMember)[] = [];
    function callable(decl: Statement | ClassMember | undefined): decl is FnDecl | Extract<ClassMember, { body: unknown }> {
      return !!decl && ('type' in decl ? decl.type === 'FnDecl' : decl.kind === 'init' || decl.kind === 'method');
    }
    for (let i = 0; i < decls.length; i++) {
      const first = decls[i];
      if (!callable(first) || first.body !== null) {
        out.push(first);
        continue;
      }
      const same = (d: Statement | ClassMember | undefined): d is typeof first =>
        callable(d) && d.name === first.name && d.async === first.async &&
        ('type' in first
          ? 'type' in d && !!d.exported === !!first.exported
          : !('type' in d) && d.kind === first.kind && d.static === first.static);
      const signatures = [first];
      let next = decls[i + 1];
      while (same(next) && next.body === null) {
        signatures.push(next);
        next = decls[++i + 1];
      }
      i++;
      if (!same(next) || !next.body) {
        throw this.error(`overloads for '${first.name}' require a following implementation`, { line: first.line, col: first.col });
      }
      if ('type' in next) out.push({ ...next, overloads: signatures.filter((d): d is FnDecl => 'type' in d) });
      else out.push({ ...next, overloads: signatures.filter((d): d is Extract<ClassMember, { body: unknown }> => !('type' in d)) });
    }
    return out;
  }

  parseClass(): ClassDeclaration {
    const kw = this.advance();
    const name = this.expectIdent('class name');
    const typeParams = this.isOp('[') && !this.tok.nl ? this.parseTypeParams() : null;
    let superClass = null, superTypeArgs = null;
    let implementsTypes: TypeNode[] | null = null;
    if (this.eatKw('extends')) {
      superClass = this.condition(() => this.parseHeritage());
      if (this.isOp('[') && !this.tok.nl) superTypeArgs = this.parseTypeArgs();
    }
    if (this.tok.t === 'id' && this.tok.v === 'implements' && !this.tok.nl) {
      this.advance();
      const list = [];
      do list.push(this.parseType()); while (this.eatOp(','));
      implementsTypes = list;
    }
    const open = this.expectOp('{');
    const members: ClassMember[] = [];
    this.withParens(false, () => {
      while (!this.isOp('}')) {
        if (this.tok.t === 'eof') throw this.error('unterminated class body', open);
        if (this.eatOp(';')) continue;
        members.push(this.parseClassMember());
      }
    });
    this.advance();
    return this.node('Class', kw, { name, typeParams, superClass, superTypeArgs, implements: implementsTypes, members: this.groupOverloads(members) });
  }

  /**
   * The superclass after `extends`: a name, member accesses and calls (`Base`, `ns.Base`,
   * `Mixin(Base)`). A trailing `[...]` holds the base class's type arguments (`extends Box[int]`);
   * index a value inside parentheses: `extends (bases[0])`.
   */
  parseHeritage() {
    let expr = this.parsePrimary();
    for (;;) {
      const t = this.tok;
      if (this.isOp('.')) { this.advance(); expr = this.node('Member', t, { object: expr, prop: this.expectIdentOrKw('property name') }); }
      else if (this.isOp('(') && !t.nl) expr = this.node('Call', t, { callee: expr, args: this.parseArgs() });
      else return expr;
    }
  }

  parseClassMember(): ClassMember {
    if (this.isOp('@')) {
      const decorators = this.parseDecorators();
      const member = this.parseClassMember();
      if (member.kind === 'field' || member.kind === 'init' || !member.body) {
        throw this.error('decorators apply to method and accessor implementations', { line: member.line, col: member.col ?? 1 });
      }
      return { ...member, decorators: [...decorators, ...member.decorators ?? []] };
    }
    const t = this.tok;
    let isStatic = false, isAsync = false;
    if (this.isKw('static')) { isStatic = true; this.advance(); }
    if (this.isKw('async')) { isAsync = true; this.advance(); }
    if ((this.tok.t === 'id') && (this.tok.v === 'get' || this.tok.v === 'set')) {
      const s = this.save();
      const kind = this.tok.v;
      this.advance();
      if (this.is('id') || this.is('kw')) {
        const namePos = this.tok.s;
        const name = this.expectIdentOrKw('accessor name');
        let params: Parameter[] = [];
        if (this.isOp('(')) params = this.parseParams();
        const ret = this.eatOp(':') || this.eatOp('->') ? this.parseType() : null;
        const body = this.parseFnBody();
        if (body.expr) this.endStmtOpt();
        return { kind, name, namePos, params, body, static: isStatic, line: t.line, col: t.col, ret };
      }
      this.restore(s);
    }
    if (this.isKw('fn')) this.advance();
    const nameTok = this.tok;
    const name = this.expectIdentOrKw('member name');
    const typeParams = this.isOp('[') && !this.tok.nl ? this.parseTypeParams() : null;
    if (this.isOp('(')) {
      const params = this.parseParams();
      const ret = this.eatOp(':') || this.eatOp('->') ? this.parseType() : null;
      const body = ret && this.eatOp(';') ? null : this.parseFnBody();
      if (body?.expr) this.endStmtOpt();
      const kind = name === 'init' && !isStatic ? 'init' : 'method';
      return { kind, name, namePos: nameTok.s, typeParams, params, body, static: isStatic, async: isAsync, line: nameTok.line, col: nameTok.col, ret };
    }
    if (typeParams) throw this.error("expected '(' after the type parameters of a method");
    // field
    const typeAnn = this.eatOp(':') ? this.parseType() : null;
    let value = null;
    if (this.eatOp('=')) value = this.parseExpr();
    this.endStmt();
    return { kind: 'field', name, value, static: isStatic, line: nameTok.line, typeAnn };
  }

  parseIf(): IfStatement {
    const kw = this.tok;
    this.advanceIntoCondition();
    const test = this.condition(() => this.parseExpr());
    const cons = this.parseBlock();
    let alt = null;
    if (this.isKw('elif')) alt = this.parseIf();
    else if (this.isKw('else')) {
      this.advance();
      alt = this.isKw('if') ? this.parseIf() : this.parseBlock();
    }
    return this.node('If', kw, { test, cons, alt });
  }

  parseMatch(): Extract<Expression, { type: 'MatchExpr' }> {
    const kw = this.tok;
    this.advanceIntoCondition();
    const subject = this.condition(() => this.parseExpr());
    const open = this.expectOp('{');
    const arms: MatchArm[] = [];
    this.withParens(false, () => {
      while (!this.isOp('}')) {
        if (this.tok.t === 'eof') throw this.error('unterminated match', open);
        if (this.eatOp(',') || this.eatOp(';')) continue;
        const at = this.tok;
        const pattern = this.withParens(true, () => this.parseMatchPattern());
        let guard = null;
        if (this.isKw('if')) { this.advance(); guard = this.withParens(true, () => this.parseExpr()); }
        this.expectOp('=>');
        let body;
        if (this.isOp('{') ) body = this.parseBlockOrDictExpr();
        else body = this.parseExpr();
        arms.push({ pattern, guard, body, line: at.line });
      }
    });
    this.advance();
    return this.node('MatchExpr', kw, { subject, arms });
  }

  // in a match arm `=> { ... }` is a block unless it clearly looks like a dict literal
  parseBlockOrDictExpr(): Expression {
    const s = this.save();
    this.advance();
    let isDict = false;
    if (this.isOp('}')) isDict = false;
    else if ((this.tok.t === 'id' || this.tok.t === 'str') ) {
      this.advance();
      isDict = this.isOp(':') || this.isOp(',') ;
      if (this.isOp('}')) isDict = false;
    } else if (this.isOp('...')) isDict = true;
    this.restore(s);
    if (isDict) return this.parseExpr();
    const b = this.parseBlock();
    return this.node('DoExpr', this.tat(b), { body: b });
  }

  parseMatchPattern(): MatchPattern {
    const t = this.tok;
    const first = this.parseMatchPatternPrimary();
    if (this.isOp('|')) {
      const alts = [first];
      while (this.eatOp('|')) alts.push(this.parseMatchPatternPrimary());
      return this.node('OrPattern', t, { alts });
    }
    return first;
  }

  parseMatchPatternPrimary(): MatchPattern {
    const t = this.tok;
    const literal = () => {
      if (this.isOp('-') ) { this.advance(); const n = this.expect<'num'>('num'); return this.node('Num', n, { value: -n.v }); }
      if (this.tok.t === 'num') return this.node('Num', t, { value: this.advance(this.tok.t).v });
      if (this.tok.t === 'bigint') return this.node('BigInt', t, { value: this.advance(this.tok.t).v });
      if (this.tok.t === 'str') return this.node('Str', t, { value: this.advance(this.tok.t).v });
      if (this.isKw('true') || this.isKw('false')) return this.node('Bool', t, { value: this.advance(this.tok.t).v === 'true' });
      if (this.isKw('nil')) { this.advance(); return this.node('Nil', t, {}); }
      return null;
    };
    const lit = literal();
    if (lit) {
      if (this.isOp('..') || this.isOp('..=')) {
        const inclusive = this.advance(this.tok.t).v === '..=';
        const hi = literal();
        if (!hi) throw this.error('expected literal range end in pattern');
        return this.node('RangePattern', t, { lo: lit, hi, inclusive });
      }
      return this.node('LitPattern', t, { value: lit });
    }
    if (this.isOp('[')) {
      this.advance();
      const elements = []; let rest = null; let restIndex = -1;
      while (!this.isOp(']')) {
        if (this.eatOp('...')) {
          restIndex = elements.length;
          rest = this.tok.t === 'id' ? this.advance(this.tok.t).v : '_';
        } else elements.push(this.parseMatchPattern());
        if (!this.eatOp(',')) break;
      }
      this.expectOp(']');
      return this.node('ListMatch', t, { elements, rest, restIndex });
    }
    if (this.isOp('{')) return this.parseDictMatch(null);
    if (this.tok.t === 'id') {
      const name = this.advance(this.tok.t).v;
      if (this.isOp('{')) return this.parseDictMatch(name);
      if (this.isOp('.')) {
        // qualified constant pattern: Color.Red
        let expr: Expression = this.node('Ident', t, { name });
        while (this.eatOp('.')) expr = this.node('Member', t, { object: expr, prop: this.expectIdentOrKw('name') });
        return this.node('ValuePattern', t, { value: expr });
      }
      if (this.isOp(':')) {
        this.advance();
        const typeTok = this.tok;
        const typeName = this.expectIdentOrKw('type name');
        return this.node('TypePattern', t, { name, typeExpr: this.node('Ident', typeTok, { name: typeName }) });
      }
      if (name === '_') return this.node('Wildcard', t, {});
      if (/^[A-Z]/.test(name) && !this.isOp('=>') && !this.isKw('if') && !this.isOp('|')) { /* fallthrough */ }
      return this.node('BindPattern', t, { name });
    }
    if (this.isOp('(')) { this.advance(); const p = this.parseMatchPattern(); this.expectOp(')'); return p; }
    throw this.error(`invalid pattern '${this.tok.v}'`);
  }

  parseDictMatch(className: string | null): MatchPattern {
    const t = this.expectOp('{');
    const props = [];
    while (!this.isOp('}')) {
      const keyTok = this.tok;
      const key = keyTok.t === 'str' ? this.advance('str').v : this.expectIdentOrKw('key');
      let value: MatchPattern = this.node('BindPattern', keyTok, { name: key });
      if (this.eatOp(':')) value = this.parseMatchPattern();
      props.push({ key, value });
      if (!this.eatOp(',')) break;
    }
    this.expectOp('}');
    return this.node('DictMatch', t, { props, className });
  }

  parseFor(): Extract<Statement, { type: 'For' }> {
    const kw = this.advance();
    // for x in xs / for i, x in xs / for [a, b] in xs / for k, v in dict
    const first = this.parseBindingPattern();
    let second = null;
    if (this.eatOp(',')) second = this.parseBindingPattern();
    if (!this.isKw('in')) throw this.error("expected 'in' in for loop");
    this.advanceIntoCondition();
    const iter = this.condition(() => this.parseExpr());
    const body = this.parseBlock();
    return this.node('For', kw, { first, second, iter, body });
  }

  parseTry(): Extract<Statement, { type: 'Try' }> {
    const kw = this.advance();
    const block = this.parseBlock();
    let param = null, handler = null, finalizer = null;
    if (this.isKw('catch')) {
      this.advance();
      if (this.tok.t === 'id') param = this.advance(this.tok.t).v;
      else if (this.isOp('(')) { this.advance(); param = this.expectIdent(); this.expectOp(')'); }
      handler = this.parseBlock();
    }
    if (this.eatKw('finally')) finalizer = this.parseBlock();
    if (!handler && !finalizer) throw this.error("try needs 'catch' or 'finally'", kw);
    return this.node('Try', kw, { block, param, handler, finalizer });
  }

  parseUse(): Extract<Statement, { type: 'Use' }> {
    const kw = this.advance();
    let lang = 'krasl';
    if (this.tok.t === 'id' && (LANG_ALIASES[this.tok.v] || this.languageRegistry?.get(this.tok.v))) {
      // `use py numpy` — but `use r` alone could be a krasl module name; require something after it
      const s = this.save();
      const written = this.advance('id').v;
      const alias = LANG_ALIASES[written] || (this.languageRegistry?.get(written) ? written : undefined);
      if (alias && (this.is('str') || this.is('id') || this.is('kw'))) lang = alias;
      else this.restore(s);
    }
    let spec, specTok = this.tok;
    if (this.tok.t === 'str') spec = this.advance(this.tok.t).v;
    else {
      spec = this.expectIdentOrKw('module name');
      while (this.isOp('.') || this.isOp('/') || this.isOp('-') || this.isOp(':') || this.isOp('@')) {
        // allow dotted python modules and bare npm-style names like lodash/fp, node:fs
        const sep = this.advance('op').v;
        spec += sep + this.expectIdentOrKw('module name');
      }
    }
    let alias = null;
    let names: UseName[] | null = null;
    if (this.eatKw('as')) alias = this.expectIdent('alias');
    if (this.isOp('{') && !this.tok.nl) {
      this.advance();
      const imports: UseName[] = [];
      names = imports;
      this.withParens(true, () => {
        while (!this.isOp('}')) {
          // `{ type Point }`: a type-only import, erased from the output
          const typeOnly = this.tok.t === 'id' && this.tok.v === 'type' && (this.peekIs('id') || this.peekIs('str'));
          if (typeOnly) this.advance();
          const name = this.tok.t === 'str' ? this.advance(this.tok.t).v : this.expectIdentOrKw('imported name');
          let as = name;
          if (this.eatKw('as')) as = this.expectIdent('alias');
          imports.push(typeOnly ? { name, as, typeOnly } : { name, as });
          if (!this.eatOp(',')) break;
        }
        this.expectOp('}');
      });
    }
    void specTok;
    return this.node('Use', kw, { lang, spec, alias, names });
  }

  parseExport(): Statement {
    const kw = this.advance();
    let decl;
    if (this.tok.t === 'id' && (this.tok.v === 'type' || this.tok.v === 'interface') && this.peekTypeDecl()) {
      decl = this.tok.v === 'type' ? this.parseTypeAlias() : this.parseInterface();
    }
    else if (this.isKw('let') || this.isKw('var')) { decl = this.parseLet(); this.endStmt(); }
    else if (this.isKw('fn')) decl = this.parseFnDecl();
    else if (this.isKw('async')) { this.advance(); decl = this.parseFnDecl(true); }
    else if (this.isKw('class')) decl = this.parseClass();
    else if (this.is('id', 'enum') && this.peekNamedBlock()) decl = this.parseEnum();
    else if (this.is('id', 'namespace') && this.peekNamedBlock()) decl = this.parseNamespace();
    else if (this.isOp('{')) {
      this.advance();
      const names = [];
      while (!this.isOp('}')) {
        const name = this.expectIdent();
        let as = name;
        if (this.eatKw('as')) as = this.expectIdentOrKw('export name');
        names.push({ name, as });
        if (!this.eatOp(',')) break;
      }
      this.expectOp('}');
      this.endStmt();
      return this.node('ExportNames', kw, { names });
    } else throw this.error('expected declaration after export');
    decl.exported = true;
    return decl;
  }

  // ---------- expressions ----------
  parseExpr(): Expression { return this.parsePipe(); }

  parsePipe(): Expression {
    let left = this.parseTernary();
    while (this.isOp('|>') && (!this.tok.nl || true)) {
      const t = this.advance();
      let right;
      if (this.isOp('.')) {
        // method pipe: xs |> .map(f)
        this.advance();
        const name = this.expectIdentOrKw('method name');
        right = this.node('Member', t, { object: this.node('PipeHole', t, {}), prop: name });
        right = this.parsePostfix(right);
      } else right = this.parseTernary();
      left = this.node('Pipe', t, { left, right });
    }
    return left;
  }

  parseTernary(): Expression {
    const test = this.parseBinary(0);
    if (this.isOp('?') && (!this.tok.nl || this.inParens)) {
      const t = this.advance();
      const cons = this.withParens(true, () => this.parseTernary());
      this.expectOp(':');
      const alt = this.parseTernary();
      return this.node('Cond', t, { test, cons, alt });
    }
    return test;
  }

  binaryOp() {
    const t = this.tok;
    if (t.nl && !this.inParens) {
      const cont = (t.t === 'op' && CONT_OPS.has(t.v)) || (t.t === 'kw' && CONT_KW.has(t.v));
      if (!cont) return null;
    }
    if (t.t === 'op' && BINARY_PREC[t.v] !== undefined) return t.v;
    if (t.t === 'id' && t.v === 'satisfies' && !t.nl) return 'satisfies';
    if (t.t === 'kw') {
      if (t.v === 'as' && !t.nl) return 'as';
      if (t.v === 'and' || t.v === 'or' || t.v === 'in') return t.v;
      if (t.v === 'is') return 'is';
      if (t.v === 'not') {
        // `not in`
        const s = this.save();
        this.advance();
        const isNotIn = this.isKw('in');
        this.restore(s);
        if (isNotIn) return 'not in';
      }
    }
    return null;
  }

  parseBinary(minPrec: number): Expression {
    let left = this.parseUnary();
    while (true) {
      let op = this.binaryOp();
      if (!op) break;
      const prec = BINARY_PREC[op];
      if (prec === undefined || prec < minPrec) break;
      const t = this.advance();
      if (op === 'as' || op === 'satisfies') {
        // `x as T`, `x as const`, `x satisfies T` (erased at runtime)
        if (op === 'as' && this.tok.t === 'id' && this.tok.v === 'const') {
          const c = this.advance();
          left = this.node('As', this.tat(left), { expr: left, typeAnn: null, asConst: true, end: c.e });
        } else {
          const typeAnn = this.parseType('expr');
          left = this.node(op === 'as' ? 'As' : 'Satisfies', this.tat(left), { expr: left, typeAnn, end: this.prevEnd });
        }
        continue;
      }
      if (op === 'not in') this.advance();
      if (op === 'is' && this.isKw('not')) { this.advance(); op = 'is not'; }
      const rightAssoc = op === '**';
      if (op === '..' || op === '..=') {
        // open-ended range `a..` is allowed inside slices/patterns only via parseSlice
        const right = this.parseBinary(prec + 1);
        left = this.node('Range', t, { start: left, end: right, inclusive: op === '..=' });
        continue;
      }
      const right = this.parseBinary(rightAssoc ? prec : prec + 1);
      left = this.node('Binary', t, { op, left, right });
    }
    return left;
  }

  parseUnary(): Expression {
    const t = this.tok;
    if (this.isKw('not')) { this.advance(); return this.node('Unary', t, { op: '!', arg: this.parseBinary(6) }); }
    if (this.isOp('!') || this.isOp('-') || this.isOp('+') || this.isOp('~')) {
      this.advance();
      return this.node('Unary', t, { op: typeof t.v === 'string' ? t.v : '', arg: this.parseUnary() });
    }
    if (this.isKw('await')) { this.advance(); return this.node('Await', t, { arg: this.parseUnary() }); }
    if (this.isKw('yield')) {
      this.advance();
      let delegate = false;
      if (this.isOp('*')) { this.advance(); delegate = true; }
      const arg = this.atStmtEnd() || this.isOp(')') || this.isOp(']') ? null : this.parseExpr();
      return this.node('Yield', t, { arg, delegate });
    }
    const expr = this.parsePostfix(this.parsePrimary());
    if (this.isOp('**')) {
      const op = this.advance();
      return this.node('Binary', op, { op: '**', left: expr, right: this.parseUnary() });
    }
    return expr;
  }

  parsePostfix(expr: Expression): Expression {
    while (true) {
      const t = this.tok;
      if (this.isOp('.') ) {
        this.advance();
        if (this.tok.t === 'num') { // tuple-ish numeric member a.0 -> a[0]
          const n = this.advance('num');
          expr = this.node('Index', t, { object: expr, index: this.node('Num', n, { value: n.v }) });
          continue;
        }
        const name = this.expectIdentOrKw('property name');
        expr = this.node('Member', t, { object: expr, prop: name });
      } else if (this.isOp('::') && (!t.nl || this.inParens) && this.explicitCallAhead()) {
        this.advance();
        const typeArgs = this.parseTypeArgs();
        const typeArgRange = { start: t.s, end: this.prevEnd };
        const optional = !!this.eatOp('?.');
        expr = this.node('Call', t, { callee: expr, args: this.parseArgs(), typeArgs, typeArgRange, optional });
      } else if (this.isOp('?.')) {
        this.advance();
        if (this.isOp('(')) { const args = this.parseArgs(); expr = this.node('Call', t, { callee: expr, args, optional: true }); }
        else if (this.isOp('[')) { this.advance(); const index = this.withParens(true, () => this.parseExpr()); this.expectOp(']'); expr = this.node('Index', t, { object: expr, index, optional: true }); }
        else expr = this.node('Member', t, { object: expr, prop: this.expectIdentOrKw('property name'), optional: true });
      } else if (this.isOp('(') && (!t.nl || this.inParens)) {
        const args = this.parseArgs();
        expr = this.node('Call', t, { callee: expr, args });
      } else if (this.isOp('[') && (!t.nl || this.inParens)) {
        this.advance();
        expr = this.withParens(true, () => this.parseIndexOrSlice(expr, t));
      } else if (this.isOp('!') && !t.nl) {
        // `x!`: non-nil assertion (erased at runtime)
        this.advance();
        expr = this.node('NonNull', this.tat(expr), { expr, end: this.prevEnd });
      } else break;
    }
    return expr;
  }

  // A bracketed slice step such as a[lo::[1][0]] still starts with a slice separator.
  explicitCallAhead() {
    const saved = this.save();
    try {
      this.advance();
      if (!this.eatOp('[')) return false;
      let depth = 1;
      while (depth && this.tok.t !== 'eof') {
        if (this.isOp('[')) depth++;
        else if (this.isOp(']')) depth--;
        this.advance();
      }
      this.eatOp('?.');
      return depth === 0 && this.isOp('(');
    } finally { this.restore(saved); }
  }

  parseIndexOrSlice(object: Expression, t: Token): Expression {
    let start = null, end = null, step = null, isSlice = false;
    if (!this.isOp(':') && !this.isOp('::')) start = this.parseExpr();
    if (this.eatOp('::')) {
      // a[::step] / a[s::step]
      if (!this.isOp(']')) step = this.parseExpr();
      this.expectOp(']');
      return this.node('Slice', t, { object, start, end: null, step });
    }
    if (this.eatOp(':')) {
      isSlice = true;
      if (!this.isOp(']') && !this.isOp(':')) end = this.parseExpr();
      if (this.eatOp(':')) { if (!this.isOp(']')) step = this.parseExpr(); }
    }
    this.expectOp(']');
    if (isSlice) return this.node('Slice', t, { object, start, end, step });
    if (!start) throw this.error('expected an index', t);
    return this.node('Index', t, { object, index: start });
  }

  parseArgs(): Argument[] {
    this.expectOp('(');
    return this.withParens(true, () => {
      const args: Argument[] = [];
      while (!this.isOp(')')) {
        const t = this.tok;
        if (this.eatOp('...')) args.push({ spread: true, value: this.parseExpr() });
        else if (this.isOp('**')) { this.advance(); args.push({ kwspread: true, value: this.parseExpr() }); }
        else if ((t.t === 'id' || t.t === 'kw') && this.peekNamedArg()) {
          const name = this.advance(t.t).v; this.advance();
          args.push({ name, value: this.parseExpr() });
        } else args.push({ value: this.parseExpr() });
        if (!this.eatOp(',')) break;
      }
      this.expectOp(')');
      return args;
    });
  }

  peekNamedArg() {
    const s = this.save();
    this.advance();
    const yes = this.isOp('=');
    this.restore(s);
    return yes;
  }

  parsePrimary(): Expression {
    const t = this.tok;
    switch (t.t) {
      case 'num': this.advance(); return this.node('Num', t, { value: t.v, raw: t.raw });
      case 'bigint': this.advance(); return this.node('BigInt', t, { value: t.v });
      case 'str': this.advance(); return this.node('Str', t, { value: t.v, ...(t.lang ? { lang: t.lang } : {}) });
      case 'tmpl': this.advance(); return this.parseTemplate(t);
      case 'languageEmbed': {
        this.advance();
        const plugin = this.languageRegistry?.get(t.v.tag);
        return this.node('LanguageEmbed', t, { ...t.v, form: 'embed', pluginId: plugin?.id, resultType: plugin?.resultType, sourceLine: t.v.sourceLine + this.lineOffset });
      }
      case 'foreign': {
        const token = this.advance('foreign');
        if (token.v.plugin) return this.pluginEmbed(token);
        return this.node('ForeignExpr', t, { lang: token.v.lang, jsx: token.v.jsx, mode: token.v.mode, code: token.v.code, line0: token.v.line0 });
      }
      case 'id': {
        // arrow lambda: x => ...
        const s = this.save();
        this.advance();
        if (this.isOp('=>') && !this.tok.nl) {
          this.advance();
          const body = this.parseLambdaBody();
          return this.node('Lambda', t, { params: [{ name: t.v, pattern: this.node('Ident', t, { name: t.v }) }], body });
        }
        this.restore(s);
        this.advance();
        return this.node('Ident', t, { name: t.v });
      }
      case 'kw':
        switch (t.v) {
          case 'true': case 'false': this.advance(); return this.node('Bool', t, { value: t.v === 'true' });
          case 'nil': this.advance(); return this.node('Nil', t, {});
          case 'self': this.advance(); return this.node('Self', t, {});
          case 'super': this.advance(); return this.node('Super', t, {});
          case 'if': return this.parseIfExpr();
          case 'match': return this.parseMatch();
          case 'do': { this.advance(); const body = this.parseBlock(); return this.node('DoExpr', t, { body }); }
          case 'fn': return this.parseFnExpr(false);
          case 'async': {
            this.advance();
            if (this.isKw('fn')) return this.parseFnExpr(true);
            const lam = this.parsePrimary();
            if (lam.type !== 'Lambda') throw this.error("expected function after 'async'", t);
            lam.async = true;
            return lam;
          }
          case 'new': {
            this.advance();
            let callee = this.parsePrimary();
            while (this.isOp('.')) { this.advance(); callee = this.node('Member', t, { object: callee, prop: this.expectIdentOrKw('name') }); }
            const marker = this.isOp('::') && this.peekIsOp('[') ? this.advance() : null;
            const typeArgs = marker ? this.parseTypeArgs() : null;
            const typeArgRange = marker ? { start: marker.s, end: this.prevEnd } : null;
            const args = marker || this.isOp('(') ? this.parseArgs() : [];
            return this.node('New', t, { callee, args, typeArgs, typeArgRange });
          }
        }
        break;
      case 'op':
        if (t.v === '(') return this.parseParenOrLambda();
        if (t.v === '[') return this.parseList();
        if (t.v === '{') return this.parseDict();
        break;
    }
    if (t.t === 'eof') throw this.error('unexpected end of file');
    throw this.error(`unexpected '${t.v}'`);
  }

  parseTemplate(t: TokenOf<'tmpl'>): Extract<Expression, { type: 'Template' }> {
    const parts = t.v.map((p) => {
      if (typeof p === 'string') return p;
      let src = p.expr;
      let fmt = null;
      // format spec: "{value:.2f}" / "{n:>8}"
      // Python format-spec mini-language: [[fill]align][sign][#][0][width][,|_][.precision][type]
      const SPEC = /^(?:.?[<>=^])?[+\- ]?#?0?\d*[,_]?(?:\.\d+)?[bcdeEfFgGnosxX%]?$/;
      const ci = src.trim().lastIndexOf(':');
      if (ci > 0) {
        const head = src.trim().slice(0, ci), spec = src.trim().slice(ci + 1);
        if (spec !== '' && SPEC.test(spec) && !/[:=!<>]$/.test(head) && !/[?]/.test(head) && !/^\s/.test(spec)) { src = head; fmt = spec; }
      }
      let expr;
      try {
        const { line } = this.lx.loc(p.pos ?? t.s);
        const sub = new Parser(src, this.file, { languageRegistry: this.languageRegistry, lineOffset: this.lineOffset + line - 1 });
        sub.parenStack = [true];
        expr = sub.parseExpr();
        if (sub.tok.t !== 'eof') throw new Error('trailing tokens');
      } catch (e) {
        const hint = src.trim() === '' ? " (use \\{ for a literal brace, or a single-quoted string)" : '';
        throw this.error(`invalid interpolation '{${p.expr}}' in string${hint}`, t);
      }
      // `pos`: offset of the expression text in the source (its nodes' positions are relative to it)
      const pos = typeof p.pos === 'number' ? p.pos + (src === p.expr ? 0 : Math.max(0, p.expr.indexOf(src))) : undefined;
      return { expr, fmt, pos };
    });
    return this.node('Template', t, { parts, ...(t.lang ? { lang: t.lang } : {}) });
  }

  parseIfExpr(): Expression {
    const n = this.parseIf();
    return { ...n, type: 'IfExpr' };
  }

  parseFnExpr(isAsync: boolean): Expression {
    const t = this.advance(); // fn
    const typeParams = this.isOp('[') && !this.tok.nl ? this.parseTypeParams() : null;
    const params = this.parseParams();
    const ret = this.eatOp(':') || this.eatOp('->') ? this.parseType() : null;
    const body = this.parseFnBody();
    return this.node('Lambda', t, { typeParams, params, body: body.expr ? { expr: body.expr } : body, async: isAsync, named: false, ret });
  }

  parseLambdaBody(): FunctionBody {
    if (this.isOp('{')) {
      // `x => { ... }` is a block body unless it parses as a dict literal followed by nothing
      const s = this.save();
      try {
        const b = this.parseBlock();
        return { block: b };
      } catch (e) {
        this.restore(s);
        return { expr: this.parseExpr() };
      }
    }
    return { expr: this.parseExpr() };
  }

  parseParenOrLambda(): Expression {
    const t = this.tok;
    // try lambda params
    const s = this.save();
    try {
      const prevNF = this.lx.noForeignBlock;
      this.lx.noForeignBlock = false;
      let params;
      try { params = this.parseParams(); } finally { this.lx.noForeignBlock = prevNF; }
      // `(x: int) -> int => x + 1`
      const ret = this.isOp('->') && !this.tok.nl ? (this.advance(), this.parseType()) : null;
      if (this.isOp('=>') && !this.tok.nl) {
        this.advance();
        const body = this.parseLambdaBody();
        return this.node('Lambda', t, { params, body, ret });
      }
    } catch (e) {
      if (!(e instanceof KraslSyntaxError)) throw e;
    }
    this.restore(s);
    const prevNF = this.lx.noForeignBlock;
    this.lx.noForeignBlock = false;
    this.advance();
    const expr = this.withParens(true, () => this.parseExpr());
    this.lx.noForeignBlock = prevNF;
    this.expectOp(')');
    return this.node('Paren', t, { expr });
  }

  parseList(): Expression {
    const t = this.advance();
    return this.withParens(true, () => {
      const elements: ListItem[] = [];
      if (this.eatOp(']')) return this.node('List', t, { elements });
      const first = this.isOp('...') ? (this.advance(), { spread: true, value: this.parseExpr() }) : { value: this.parseExpr() };
      if (this.isKw('for') && !first.spread) {
        const comp = this.parseComprehensionTail();
        this.expectOp(']');
        return this.node('ListComp', t, { expr: first.value, ...comp });
      }
      elements.push(first);
      while (this.eatOp(',')) {
        if (this.isOp(']')) break;
        if (this.eatOp('...')) elements.push({ spread: true, value: this.parseExpr() });
        else elements.push({ value: this.parseExpr() });
      }
      this.expectOp(']');
      return this.node('List', t, { elements });
    });
  }

  parseComprehensionTail(): { clauses: Clause[] } {
    const clauses: Clause[] = [];
    while (this.isKw('for') || this.isKw('if')) {
      if (this.eatKw('for')) {
        const first = this.parseBindingPattern();
        let second = null;
        if (this.eatOp(',')) second = this.parseBindingPattern();
        this.expect<'kw'>('kw', 'in');
        const iter = this.parseBinary(0);
        clauses.push({ kind: 'for', first, second, iter });
      } else {
        this.advance();
        clauses.push({ kind: 'if', test: this.parseBinary(0) });
      }
    }
    return { clauses };
  }

  parseDict(): Expression {
    const t = this.advance();
    return this.withParens(true, () => {
      const props: DictItem[] = [];
      while (!this.isOp('}')) {
        const kt = this.tok;
        if (this.eatOp('...')) { props.push({ spread: true, value: this.parseExpr() }); }
        else {
          let key: string | undefined, computed = false, keyExpr: Expression | null = null;
          if (this.isOp('[')) { this.advance(); keyExpr = this.parseExpr(); this.expectOp(']'); computed = true; }
          else if (kt.t === 'str') { key = this.advance('str').v; }
          else if (kt.t === 'num') { key = String(this.advance(this.tok.t).v); }
          else if (kt.t === 'tmpl') { keyExpr = this.parseTemplate(this.advance('tmpl')); computed = true; }
          else key = this.expectIdentOrKw('key');
          if (this.isKw('for') && props.length === 0 && false) { /* unreachable */ }
          if (this.eatOp(':')) {
            const value = this.parseExpr();
            if (this.isKw('for') && props.length === 0) {
              const comp = this.parseComprehensionTail();
              this.expectOp('}');
              const k = keyExpr ?? (kt.t === 'id' ? this.node('Ident', kt, { name: key ?? kt.v }) : this.node('Str', kt, { value: key ?? '' }));
              return this.node('DictComp', t, { key: k, value, ...comp });
            }
            props.push({ key, computed, keyExpr, value });
          } else if (this.isOp('(')) {
            // method shorthand: { greet(x) { ... } }
            const params = this.parseParams();
            const body = this.parseFnBody();
            props.push({ key, value: this.node('Lambda', kt, { params, body, method: true }) });
          } else {
            if (kt.t !== 'id') throw this.error("expected ':' after key", kt);
            props.push({ key, value: this.node('Ident', kt, { name: kt.v }), shorthand: true });
          }
        }
        if (!this.eatOp(',')) break;
      }
      this.expectOp('}');
      return this.node('Dict', t, { props });
    });
  }
}
