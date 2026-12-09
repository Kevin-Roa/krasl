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

import type { Token } from '../compiler/ast.js';
export type { Token } from '../compiler/ast.js';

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
  /** Absolute path of the file this analysis belongs to. */
  fileOf?(a: Analysis): string | null;
  /** Read a plugin language file. Null when the file is missing. */
  readFile?(file: string): string | null;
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
export type { Node } from '../compiler/ast.js';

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

// ------------------------------------------------------------------ builtins and the JavaScript catalog

export interface BuiltinDoc {
  /** signature, e.g. `print(...args, sep=" ", end="\n")`; no parens for values */
  sig: string;
  doc: string;
  value?: boolean;
}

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
