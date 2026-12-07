// Types for `@krasl/krasl/types` (src/types/index.js): the Krasl type system.

// ------------------------------------------------------------------ analysis

export type SymKind =
  | 'variable' | 'constant' | 'function' | 'class' | 'method' | 'field' | 'property'
  | 'parameter' | 'import' | 'foreign' | 'type' | 'interface' | 'typeParam'
  | 'namespace' | 'enum' | 'enumMember';

export interface Range { start: number; end: number }

/** Where a binding sits in its source value, including defaults on nested patterns. */
export type PathSeg = number | string | { key: number | string; default: Range } | { rest: true; from?: number; omit?: string[] };

export interface BindingInput {
  annotation?: string;
  annotationStart?: number;
  value?: Range;
  immutable?: boolean;
  lambda?: { at: number; index: number };
  iter?: Range & { mode: 'elem' | 'key' | 'value' };
}

export interface BindingKeySlot extends Range {
  key?: Range & { name: string };
  aliased?: boolean;
}

/** Object-pattern keys and their source type, including empty slots in unfinished code. */
export interface ObjectBinding {
  path: PathSeg[];
  slots: BindingKeySlot[];
  input: BindingInput;
}

export interface Param {
  name: string;
  /** source text of the parameter, e.g. `sep = " "` */
  label: string;
  /** type annotation text (`a: number[]`) and where it starts */
  annotation?: string;
  annotationStart?: number;
  /** default value expression */
  default?: Range;
  rest?: boolean;
  pattern?: string;
}

/** An identifier that refers to a declaration (or to nothing we know: sym = null). */
export interface Ref {
  name: string;
  start: number;
  end: number;
  sym: Sym | null;
  /** assignment target (`x = ...`, `x += ...`) */
  write: boolean;
  /** `x = <rhs>`: the assigned expression */
  rhs?: Range;
  /** inside embedded foreign code */
  foreign?: boolean;
  /** a name inside a type annotation */
  type?: boolean;
}

/** `obj.name` */
export interface MemberRef {
  name: string;
  start: number;
  end: number;
  /** offset of the `.` */
  dot: number;
  write: boolean;
  /** start of the receiver chain (`a.b(c)[0]` in `a.b(c)[0].name`) */
  objStart: number;
  /** A component of a qualified name in a type annotation. */
  type?: boolean;
}

export interface CallArg extends Range {
  /** named argument `name=value` */
  name?: string;
  nameStart?: number;
  spread?: boolean;
}

export interface Call {
  /** callee name token (identifier before the paren), if any */
  name: string | null;
  calleeStart: number;
  calleeEnd: number;
  /** callee is `obj.name` */
  dotted: boolean;
  /** start of the receiver chain for dotted callees */
  objStart: number;
  /** `f?.(x)` */
  optional?: boolean;
  /** Bracketed explicit type arguments, when present. */
  typeArgs?: Range;
  open: number;
  close: number;
  args: CallArg[];
}

export interface Sym {
  name: string;
  kind: SymKind;
  /** offsets of the name */
  start: number;
  end: number;
  /** offsets of the whole declaration */
  declStart: number;
  declEnd: number;
  /** one-line signature shown in hovers and completion details */
  detail: string;
  params?: Param[];
  /** class members / nested declarations / interface members, for the outline */
  children: Sym[];
  scope: Scope | null;
  /** functions, classes and types are visible in their whole scope */
  hoisted: boolean;
  exported?: boolean;
  isStatic?: boolean;
  /** body scope of a function or class */
  body?: Scope;
  /** class: name of the superclass (`extends X`), its type arguments and `implements` list */
  superName?: string;
  superArgsRange?: Range;
  implementsRange?: Range;
  /** imports: `use <lang> <spec>` and the imported name (null = whole module) */
  use?: { lang: string; spec: string; name: string | null; specStart: number; specEnd: number; typeOnly?: boolean };
  /** foreign names: the language that defined them */
  lang?: string;
  /** The embedded declaration that supplied a foreign binding. */
  foreignRegion?: Region;
  /** generic declarations: their type parameters and the `[...]` list */
  typeParams?: Sym[];
  typeParamsRange?: Range;
  /** interface members: the interface */
  memberOf?: Sym;

  // ---- inference inputs
  /** type annotation (`let n: int`, `a: number[]`, the return type of a function) and its offset */
  annotation?: string;
  annotationStart?: number;
  /** initializer expression (let/var, class fields, `self.x = ...`) */
  init?: Range;
  /** position of the name inside a destructured value */
  path?: PathSeg[];
  /** The parameter shared by the names in a destructured parameter. */
  param?: Param;
  /** loop variables: the iterable, and which part of each item the name takes */
  iter?: BindingInput['iter'];
  /** match-arm bindings: the subject expression */
  matchSubject?: Range;
  /** function bodies (for return types) */
  bodyRange?: Range & { kind: 'expr' | 'block' | 'foreign' };
  async?: boolean;
  overloadSignature?: boolean;
  overloads?: Sym[];
  /** The value of an enum member. */
  enumValue?: string | number;
  /** lambda parameters: start of the lambda and the parameter's position */
  lambda?: { at: number; index: number };
  /** parameter position in its function (and type parameter position in its list) */
  paramIndex?: number;
  /** rest parameter */
  rest?: boolean;
  /** parameter default value */
  default?: Range;
  /** `catch e` */
  catchVar?: boolean;
  /** fields declared by `init(self.x)`: the parameter */
  paramSym?: Sym;
  /** `use ... { name as alias }`: where `name` is written */
  importedName?: Range;
}

/** The condition guarding a block (`if` / `elif` / `else` / `while`), for narrowing. */
export interface Guard {
  kind: 'if' | 'elif' | 'else' | 'while';
  /** the block's own condition (null for `else`) */
  cond: Range | null;
  /** the conditions of the earlier branches of the chain (false in this block) */
  prev: Range[];
  /** identifies the if / elif / else chain */
  chain: number;
  /** bracket depth of the statement */
  depth: number;
  /** the block always leaves (its last statement returns, throws, breaks or continues) */
  exits: boolean;
}

export interface Scope {
  kind: 'module' | 'block' | 'class' | 'line' | 'match' | 'params';
  start: number;
  end: number;
  parent: Scope | null;
  symbols: Sym[];
  children: Scope[];
  owner?: Sym;
  /** line scopes: bracket depth when opened */
  depth?: number;
  /** match scopes: the subject expression */
  subject?: Range;
  /** the body of a function or lambda: runs later, so outer names declared after it are visible */
  fn?: boolean;
  /** the condition this block runs under */
  guard?: Guard;
  /** a type parameter list's scope */
  typeParams?: boolean;
  /** token index of the block's last statement */
  lastStmt?: number;
  /** Local names exposed by explicit export lists. */
  exportNames?: Map<string, string>;
}

export interface Region {
  /** Canonical foreign language, or the written tag for a plugin embed. */
  lang: string;
  /** tag as written: py, python, jsx, ... */
  tag: string;
  jsx: boolean;
  mode: 'block' | 'line' | 'inline' | 'plugin';
  /** offsets of the foreign code itself (between the braces / backticks, after `>`) */
  start: number;
  end: number;
  /** offsets of the whole construct including the tag */
  tokStart: number;
  tokEnd: number;
  /** function bodies: the Krasl parameters, which are locals in the foreign code */
  fn?: { name: string; params: string[] };
}

export interface Token {
  /** kind: id | kw | op | num | bigint | str | tmpl | foreign | eof */
  t: string;
  v: any;
  /** start / end offsets in the (CRLF-normalised) source */
  s: number;
  e: number;
  line: number;
  col: number;
  nl?: boolean;
}

export interface Analysis {
  languageRegistry?: import('../language.js').LanguageRegistry;
  /** source with CRLF normalised to LF (offsets refer to this; lines/columns match the document) */
  src: string;
  lineStarts: number[];
  tokens: Token[];
  root: Scope;
  /** every symbol, including class members and type parameters */
  symbols: Sym[];
  regions: Region[];
  /** string tokens (start, end) and the interpolations inside them */
  strings: Array<[number, number]>;
  interps: Array<[number, number]>;
  /** identifier references (including names in types), member accesses and calls, in source order */
  refs: Ref[];
  members: MemberRef[];
  calls: Call[];
  /** references grouped by declaration (declarations themselves are not included) */
  refsBySym: Map<Sym, Ref[]>;
  /** comments: [start, end, isBlock] */
  comments: Array<[number, number, boolean]>;
  /** type annotation ranges (types, not code) */
  annotations: Array<[number, number]>;
  /** Includes incomplete annotations and the spaces where a type is expected. */
  typePositions: Array<[number, number]>;
  objectBindings: ObjectBinding[];
  importLists: Array<Range & { module: Sym }>;
}

export interface CallContext {
  callee: string;
  /** object of a method call (`self`, a module alias), if any */
  object?: string;
  activeParameter: number;
  namedArg?: string;
  openOffset: number;
}

/** Analyse a Krasl document: tokens, scopes, declarations, references. Never throws. */
export declare function analyze(text: string, options?: { languageRegistry?: import('../language.js').LanguageRegistry }): Analysis;
export declare function tokenize(src: string, base?: number): Token[];
/** The alias `use` gives a module when no `as` is written. */
export declare function defaultAlias(lang: string, spec: string): string;
export declare function stripFormatSpec(expr: string): string;
export declare function symbolAt(a: Analysis, off: number): { sym: Sym; ref?: Ref } | undefined;
export declare function refAt(a: Analysis, off: number): Ref | undefined;
export declare function memberAt(a: Analysis, off: number): MemberRef | undefined;
export declare function offsetAt(a: Analysis, line: number, character: number): number;
export declare function positionAt(a: Analysis, off: number): { line: number; character: number };
export declare function scopeAt(a: Analysis, off: number): Scope;
/** Symbols visible at `off`, innermost first. */
export declare function visibleSymbols(a: Analysis, off: number): Sym[];
/** The declaration a name used as a value at `off` refers to. */
export declare function resolve(a: Analysis, name: string, off: number): Sym | undefined;
/** The declaration a name used in a type at `off` refers to (types see declarations in any order). */
export declare function resolveType(a: Analysis, name: string, off: number): Sym | undefined;
export declare function exportedSymbols(scope: Scope): Map<string, Sym>;
export declare function regionAt(a: Analysis, off: number): Region | undefined;
export declare function inInterpolation(a: Analysis, off: number): boolean;
export declare function inString(a: Analysis, off: number): boolean;
export declare function tokenIndexBefore(a: Analysis, off: number): number;
export declare function tokenAt(a: Analysis, off: number): Token | undefined;
export declare function inComment(a: Analysis, off: number): boolean;
export declare function wordAt(a: Analysis, off: number): { word: string; start: number; end: number } | undefined;
/** Members of a class, including inherited ones from classes in the same document. */
export declare function classMembers(a: Analysis, cls: Sym, seen?: Set<Sym>): Sym[];
export declare function enclosingClassAt(a: Analysis, off: number): Sym | undefined;
export declare function callContext(a: Analysis, off: number): CallContext | undefined;
export declare function matchOpenBackIn(toks: Token[], k: number): number;
export declare function chainStartIn(toks: Token[], j: number): number;

// ------------------------------------------------------------------ types

export interface ParamInfo {
  name: string;
  label: string;
  pattern?: string;
  optional?: boolean;
  rest?: boolean;
  type?: Type;
  positionalOnly?: boolean;
  keywordOnly?: boolean;
  keywordRest?: boolean;
}

export interface TParam { k: 'tparam'; name: string; id: object; bound?: Type; def?: Type; alias?: TypeAlias }

export interface TypeAlias { name: string; args?: Type[]; declaration?: TypeDeclaration }

export interface FunctionType {
  k: 'fn'; name?: string; params: ParamInfo[] | null; ret: () => Type; tparams?: TParam[];
  sym?: Sym; a?: Analysis; doc?: string; builtin?: string; async?: boolean; overloads?: FunctionType[];
  constructOnly?: boolean;
  /** A callable whose runtime belongs to a foreign language. */
  foreign?: string;
  native?: TypedExport;
}

/** A Krasl type. `alias` names the declared type it came from (shown instead of its expansion). */
export type Type = (
  | { k: 'any'; name?: string }
  | { k: 'unknown' }
  | { k: 'top' }
  | { k: 'never' }
  | { k: 'int' } | { k: 'float' } | { k: 'num' } | { k: 'str' } | { k: 'bool' } | { k: 'nil' } | { k: 'bigint' } | { k: 'range' }
  | { k: 'lit'; base: 'int' | 'float' | 'str' | 'bool'; v: string | number | boolean }
  | { k: 'list'; of: Type; ro?: boolean }
  | { k: 'tuple'; of: Type[]; names?: Array<string | null>; rest?: Type; ro?: boolean }
  | { k: 'set'; of: Type }
  | {
    k: 'dict'; fields: Map<string, Type> | null; value?: Type; key?: Type; open?: boolean;
    /** declared shape (an annotation, interface or alias), not inferred from a literal */
    decl?: boolean; opt?: Set<string>; ro?: Set<string>; methods?: Set<string>;
  }
  | FunctionType
  | { k: 'class'; sym: Sym; a: Analysis; args?: Type[] }
  | { k: 'instance'; sym: Sym; a: Analysis; args?: Type[] }
  | { k: 'namespace'; sym: Sym; a: Analysis }
  | TParam
  | { k: 'js'; name: string; args?: Type[] }
  | { k: 'jsfn'; name: string; sigs: string[]; subst?: Record<string, Type>; doc?: string; ctor?: boolean }
  | { k: 'module'; lang: string; spec: string; file?: string; a?: Analysis; exports?: TypedExport }
  | { k: 'foreign'; lang: string }
  | { k: 'foreignInstance'; lang: string; name: string; declaration: TypedExport; fields: () => Map<string, Type>; bases?: () => Type[]; args?: Type[] }
  | { k: 'union'; of: Type[] }
  | { k: 'inter'; of: Type[] }
  | { k: 'ref'; name: string; get: () => Type; subst?: (map: Map<object, Type>) => Type }
  | { k: 'deferred'; text: string; eval: (map: Map<object, Type>) => Type }
) & { alias?: TypeAlias };

export declare const ANY: Type;
export declare const UNKNOWN: Type;
export declare const TOP: Type;
export declare const NEVER: Type;
export declare const INT: Type;
export declare const FLOAT: Type;
export declare const NUM: Type;
export declare const STR: Type;
export declare const BOOL: Type;
export declare const NIL: Type;
export declare const BIGINT: Type;
export declare const RANGE: Type;
export declare function list(of: Type): Type;
export declare function setOf(of: Type): Type;
export declare function dictOf(value?: Type): Type;
export declare function lit(v: string | number | boolean): Type;
export declare function deref(t: Type): Type;
export declare function isNumeric(t: Type): boolean;
export declare function isLoose(t: Type): boolean;
export declare function isCertain(t: Type): boolean;
export declare function widen(t: Type): Type;
export declare function parts(t: Type): Type[];
export declare function union(...types: Type[]): Type;
export declare function intersect(...types: Type[]): Type;
export declare function nonNil(t: Type): Type;
export declare function hasNil(t: Type): boolean;
export declare function subst(t: Type, map: Map<object, Type>): Type;
/** Display a type in Krasl syntax. */
export declare function show(t: Type, depth?: number): string;
/** Display a type, expanding its top-level alias or all aliases when deep is true. */
export declare function showExpanded(t: Type, deep?: boolean): string;
export declare function assignable(src: Type, dst: Type, eng?: Infer | null, opts?: { strict?: boolean }): boolean;
/** Why `src` is not assignable to `dst` (null when it is; '' when there is nothing more to say). */
export declare function relation(src: Type, dst: Type, eng?: Infer | null, opts?: { strict?: boolean }): string | null;
export declare function narrowTo(t: Type, target: Type, eng: Infer | null): Type;
export declare function narrowExclude(t: Type, target: Type, eng: Infer | null): Type;
export declare function narrowIs(t: Type, name: string, negate: boolean): Type | null;

export interface MemberInfo {
  name: string;
  kind: 'field' | 'method' | 'property';
  detail: string;
  doc?: string;
  type: () => Type;
  sym?: Sym;
  a?: Analysis;
  /** optional property (`x?: T`) */
  optional?: boolean;
  readonly?: boolean;
  /** JS catalog signatures (methods) */
  sigs?: string[];
  subst?: Record<string, Type>;
}

export interface InferHost {
  /** Follow a `use` import to a Krasl source or declaration file (null sym = whole module). */
  followImport(a: Analysis, sym: Sym): { analysis: Analysis; sym: Sym | null; file: string } | null;
  /** Resolve the exported symbols of a TypeScript module without evaluating it. */
  typeScriptModule?(a: Analysis, spec: string): TypedExport | null;
  foreignModule?(a: Analysis, lang: string, spec: string): TypedExport | null;
  foreignDeclarations?(a: Analysis, region: Region): TypedExport | null;
  /** Element type declared by an alternate JSX runtime. Null uses the React shape. */
  jsxRuntimeType?(a: Analysis, source?: string): Type | null;
}

export interface TypedExport {
  name: string;
  language?: string;
  kind?: 'type' | 'interface' | 'class' | 'enum' | 'namespace' | 'value';
  documentation?(): string;
  definition?(): { file: string; start: { line: number; character: number }; end: { line: number; character: number } } | null;
  child(name: string): TypedExport | null;
  names(): string[];
  type(): { type: Type; tparams: TParam[] } | null;
  value(): Type | null;
}

export type TypeDeclaration = { analysis: Analysis; sym: Sym | null } | { entry: TypedExport };

/** AST node of the compiler's parser (positions relative to the parsed text). */
export interface Node { type: string; pos: number; line: number; col: number; [key: string]: any }

export declare class Infer {
  constructor(a: Analysis);
  readonly a: Analysis;
  engineFor(a: Analysis): Infer;
  parseExpr(r: Range): Node | null;
  /** Type of the source text in `r`. */
  typeAt(r: Range): Type;
  typeOf(n: Node, base: number): Type;
  jsxType(n: { jsx?: boolean; code?: string; pos: number }, base: number, form: 'expr' | 'tail' | 'body'): Type | null;
  jsxElementType(): Type;
  typeInRange(range: Range): Type;
  literalTypeOf(n: Node, base: number): Type;
  typeOfSym(sym: Sym): Type;
  /** The declared type of a symbol (its annotation), or null. */
  declaredType(sym: Sym): Type | null;
  bindingType(type: Type, seg: PathSeg): Type;
  bindingInput(input: BindingInput, step?: PathSeg): Type;
  annotationType(text: string, start: number, report?: ((start: number, end: number, message: string, code: string) => void) | null): Type;
  tparamType(sym: Sym): TParam;
  tparamsOf(sym: Sym): TParam[];
  typeDeclaration(sym: Sym, path?: string[]): TypeDeclaration | null;
  typeMembers(target: TypeDeclaration): Map<string, TypeDeclaration>;
  typeOfDeclaration(target: TypeDeclaration): Type | null;
  typeScriptExport(sym: Sym, path?: string[]): TypedExport | null;
  foreignExport(sym: Sym): TypedExport | null;
  namedType(sym: Sym, args: Type[] | null, env: unknown, report?: (message: string, code: string) => void): Type | null;
  declType(sym: Sym, args: Type[] | null, report: (message: string, code: string) => void): Type;
  fnType(sym: Sym, a?: Analysis): FunctionType;
  returnType(sym: Sym): Type;
  declaredReturn(sym: Sym): Type | null;
  identType(name: string, abs: number): Type;
  receiverType(objStart: number, memberStart: number): Type;
  selfType(cls: Sym): Type;
  applyCallable(f: Type, args: Type[], named: Map<string, Type>, node: Node | null, base: number, method?: string, recv?: Type): Type;
  constructorSignature(t: Type): FunctionType | null;
  selectOverload(f: FunctionType, args: Type[], named: Map<string, Type>, explicit: Type[] | null, strict?: boolean): FunctionType | null;
  typeArgsAt(range?: Range): Type[] | null;
  members(t: Type): MemberInfo[];
  member(t: Type, name: string): MemberInfo | undefined;
  instanceMember(t: Type, name: string, any?: boolean): MemberInfo | undefined;
  instanceMemberNames(t: Type): string[];
  isSubclass(s: Type, d: Type): boolean;
  /** `sym`'s type `t` at `abs`, narrowed by the conditions that guard that position. */
  narrowAt(sym: Sym, abs: number, t: Type, path?: string): Type;
  factsFrom(n: Node, base: number, truthy: boolean): Map<string, (t: Type) => Type>;
  withFacts<T>(facts: Map<string, (t: Type) => Type>, fn: () => T): T;
  valueTypeAt(path: string, at: number): Type;
}

/** The inference engine of an analysis (one per analysis; results are memoised). */
export declare function inferFor(a: Analysis): Infer;
export declare function jsxTagAt(code: string, offset: number): { name: string; start: number; end: number; intrinsic: boolean } | null;
export declare function setInferHost(h: InferHost): void;
export declare function getInferHost(): InferHost;
export declare function tsToType(text: string | undefined, sub?: Record<string, Type>): Type;
export declare function builtinParams(sig: string): ParamInfo[];
export declare function elemType(t: Type): Type;
export declare function jsTypeMembers(t: Extract<Type, { k: 'js' }>): MemberInfo[];
export declare function jsMemberInfo(name: string, m: JsMember, sub?: Record<string, Type>): MemberInfo;
export declare function jsGlobalType(name: string): Type | undefined;
export declare function callableParams(t: Type): { label: string; params: ParamInfo[]; doc?: string } | null;

export declare const PRIMITIVE_TYPES: Record<string, Type>;
export declare const GENERIC_TYPES: Record<string, [number, number]>;
/** Every type name Krasl knows without a declaration. */
export declare const BUILTIN_TYPE_NAMES: string[];
/** Parse type annotation text with the compiler's parser (null when it is not a type). */
export declare function parseTypeText(text: string): Node | null;

// ------------------------------------------------------------------ checking

export type CheckMode = 'off' | 'basic' | 'strict';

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

export interface TypeDiagnostic {
  file: string;
  message: string;
  severity: Issue['severity'];
  code: string;
  /** offsets in the (CRLF-normalised) source */
  start: number;
  end: number;
  /** 1-based */
  line: number;
  column: number;
  endLine: number;
  endColumn: number;
}

export interface CheckOptions {
  languageRegistry?: import('../language.js').LanguageRegistry;
  /** file name for the diagnostics. Default: `'<krasl>'`. */
  file?: string;
  /** `basic` (default) reports what is certainly wrong; `strict` also undeclared names, possibly-nil values and more. */
  mode?: CheckMode;
  /** follows `use` imports into other files (see `@krasl/krasl/types/node`) */
  host?: InferHost & { forFile?: (a: Analysis, file: string) => InferHost };
}

/** Type diagnostics for an analysis (offsets). */
export declare function typeIssues(a: Analysis, mode: CheckMode): Issue[];
/** Type-check Krasl source. */
export declare function checkSource(src: string, options?: CheckOptions): TypeDiagnostic[];
export declare function diagnosticsFor(a: Analysis, issues: Issue[], file: string): TypeDiagnostic[];

// ------------------------------------------------------------------ builtins and the JavaScript catalog

export interface BuiltinDoc {
  /** signature, e.g. `print(...args, sep=" ", end="\n")`; no parens for values */
  sig: string;
  doc: string;
  value?: boolean;
}
export declare const BUILTINS: Map<string, BuiltinDoc>;
export declare const KEYWORD_DOCS: Record<string, string>;
/** Contextual words of the type system (`type`, `interface`, `implements`, `satisfies`, `keyof`, ...). */
export declare const TYPE_KEYWORD_DOCS: Record<string, string>;
export declare const LANGUAGE_TAGS: Record<string, string>;
export declare function languageTagDoc(tag: string): string;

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
export interface SigParam { name: string; label: string; optional: boolean; rest: boolean }
export declare function jsGlobal(name: string): JsGlobal | undefined;
export declare function jsGlobalNames(): string[];
export declare function jsTypeNames(): string[];
export declare function jsType(name: string): JsType | undefined;
/** Members of a catalog type, including inherited ones (`extends`). */
export declare function jsMembers(name: string): Map<string, { m: JsMember; owner: string }>;
export declare function splitSig(sig: string): { paramsText: string; params: SigParam[]; ret: string };
export declare function splitTop(s: string, sep: string): string[];
