export interface SourceLocation { line: number; col: number }
interface Located extends SourceLocation { pos: number; end?: number | Expression | null }
type LocatedNode<K extends string, P = object> = K extends string ? Located & { type: K } & P : never;

export interface ForeignBody {
  lang: string;
  jsx: boolean;
  code: string;
  line0?: number;
}

interface ForeignBlock extends ForeignBody { mode: 'block' | 'line' | 'inline'; plugin?: boolean; sourceColumn?: number }
export interface EmbeddedSource { tag: string; source: string; sourceLine: number; form?: 'embed' | 'block' | 'line' | 'inline' | 'file'; sourceColumn?: number }
export interface Interpolation { expr: string; pos: number }
interface TokenBase extends SourceLocation { s: number; e: number; nl?: boolean }
export interface TokenValues {
  id: string;
  kw: string;
  op: string;
  str: string;
  num: number;
  bigint: string;
  tmpl: (string | Interpolation)[];
  foreign: ForeignBlock;
  languageEmbed: EmbeddedSource;
  eof: null;
}
export type TokenKind = keyof TokenValues;
export type TokenOf<K extends TokenKind> = {
  [T in K]: TokenBase & { t: T; v: TokenValues[T]; raw?: string; lang?: string }
}[K];
export type Token = TokenOf<TokenKind>;

export interface Program { type: 'Program'; body: Statement[] }
export type Block = LocatedNode<'Block', { body: Statement[] }>;
export type FunctionBody = { expr?: Expression; block?: Block; foreign?: ForeignBody & { pos: number; line: number } };
export interface Parameter {
  name: string | null;
  pattern?: BindingPattern;
  rest?: boolean;
  selfAssign?: boolean;
  default?: Expression | null;
  typeAnn?: TypeNode | null;
  line?: number;
  pos?: number;
}
interface Callable {
  typeParams?: TypeParameter[] | null;
  params: Parameter[];
  body: FunctionBody | null;
  async?: boolean;
  ret?: TypeNode | null;
  decorators?: Expression[];
}
type Exportable = { exported?: boolean };
export type FnDecl = LocatedNode<'FnDecl', Callable & Exportable & { name: string; namePos: number; overloads?: FnDecl[] }>;
export type ClassMember = Method
  | { kind: 'field'; decorators?: undefined; name: string; value: Expression | null; static: boolean; line: number; typeAnn: TypeNode | null; col?: undefined };
export type Method = (Callable & { kind: 'init' | 'method' | 'get' | 'set'; name: string; namePos: number; static: boolean; line: number; col: number; overloads?: Method[] });
export type UseName = { name: string; as: string; typeOnly?: boolean };
export type IfParts = { test: Expression; cons: Block; alt: Block | IfStatement | null };
export type IfStatement = LocatedNode<'If', IfParts>;
export type MatchArm = { pattern: MatchPattern; guard: Expression | null; body: Expression; line: number };
interface MatchParts { subject: Expression; arms: MatchArm[] }
export type ClassDeclaration = LocatedNode<'Class', Exportable & {
  name: string; typeParams: TypeParameter[] | null; superClass: Expression | null; superTypeArgs: TypeNode[] | null;
  implements: TypeNode[] | null; members: ClassMember[]; decorators?: Expression[];
}>;
export type TypeAlias = LocatedNode<'TypeAlias', Exportable & { name: string; nameStart: number; typeParams: TypeParameter[] | null; value: TypeNode; end: number }>;
export type Interface = LocatedNode<'Interface', Exportable & { name: string; nameStart: number; typeParams: TypeParameter[] | null; extends: TypeNode[]; members: TypeMember[]; end: number }>;
export type Statement = (
  | LocatedNode<'Return', { value: Expression | null }>
  | LocatedNode<'While', { test: Expression; body: Block }>
  | LocatedNode<'Loop', { body: Block }>
  | LocatedNode<'Break' | 'Continue'>
  | LocatedNode<'Throw', { value: Expression }>
  | LocatedNode<'Defer', { body: Block | Expression }>
  | LocatedNode<'ForeignStmt', ForeignBlock>
  | LocatedNode<'Assign', { target: Expression; op: string; value: Expression }>
  | LocatedNode<'ExprStmt', { expr: Expression }>
  | LocatedNode<'Let', Exportable & { kind: string; target: BindingPattern; typeAnn: TypeNode | null; value: Expression | null }>
  | LocatedNode<'Enum', Exportable & { name: string; namePos: number; members: { name: string; pos: number; value: string | number }[] }>
  | LocatedNode<'Namespace', Exportable & { name: string; namePos: number; body: Block }>
  | LocatedNode<'Match', MatchParts & { stmt: true }>
  | LocatedNode<'For', { first: BindingPattern; second: BindingPattern | null; iter: Expression; body: Block }>
  | LocatedNode<'Try', { block: Block; param: string | null; handler: Block | null; finalizer: Block | null }>
  | LocatedNode<'Use', { lang: string; spec: string; alias: string | null; names: UseName[] | null }>
  | LocatedNode<'ExportNames', { names: UseName[] }>
  | FnDecl | ClassDeclaration | TypeAlias | Interface | IfStatement
) & Exportable;

export type Argument = { value: Expression; name?: string; spread?: boolean; kwspread?: boolean };
export type ListItem = { value: Expression; spread?: boolean };
export type DictItem = { value: Expression; key?: string; keyExpr?: Expression | null; computed?: boolean; spread?: boolean; shorthand?: boolean };
export type Clause = { kind: 'for'; first: BindingPattern; second: BindingPattern | null; iter: Expression } | { kind: 'if'; test: Expression };
type WithTypeArgs = { typeArgs?: TypeNode[] | null; typeArgRange?: { start: number; end: number } | null };
export type Identifier = LocatedNode<'Ident', { name: string }>;
export type Literal =
  | LocatedNode<'Num', { value: number; raw?: string }>
  | LocatedNode<'Str', { value: string; lang?: string }>
  | LocatedNode<'BigInt', { value: string }>
  | LocatedNode<'Bool', { value: boolean }>
  | LocatedNode<'Nil'>;
export type LanguageEmbed = LocatedNode<'LanguageEmbed', EmbeddedSource & { pluginId?: string; resultType?: 'string' }>;
export type TemplatePart = string | { expr: Expression; fmt: string | null; pos?: number };
export type Expression =
  | Identifier | Literal | LanguageEmbed
  | LocatedNode<'Raw', { code: string }>
  | LocatedNode<'NativeLiteral', { value: import('../types/contracts.js').Type }>
  | LocatedNode<'NativeUnknown'>
  | LocatedNode<'Self' | 'Super' | 'PipeHole'>
  | LocatedNode<'Pipe', { left: Expression; right: Expression }>
  | LocatedNode<'Cond', { test: Expression; cons: Expression; alt: Expression }>
  | LocatedNode<'As' | 'Satisfies', { expr: Expression; typeAnn: TypeNode | null; asConst?: boolean; end: number }>
  | LocatedNode<'NonNull', { expr: Expression; end: number }>
  | LocatedNode<'Range', { start: Expression; end: Expression; inclusive: boolean }>
  | LocatedNode<'Binary', { op: string; left: Expression; right: Expression }>
  | LocatedNode<'Unary', { op: string; arg: Expression }>
  | LocatedNode<'Await', { arg: Expression }>
  | LocatedNode<'Yield', { arg: Expression | null; delegate: boolean }>
  | LocatedNode<'Member', { object: Expression; prop: string; optional?: boolean }>
  | LocatedNode<'Index', { object: Expression; index: Expression; optional?: boolean }>
  | LocatedNode<'Call' | 'New', WithTypeArgs & { callee: Expression; args: Argument[]; optional?: boolean }>
  | LocatedNode<'Slice', { object: Expression; start: Expression | null; end: Expression | null; step: Expression | null }>
  | LocatedNode<'ForeignExpr', ForeignBlock>
  | LocatedNode<'Lambda', Callable & { body: FunctionBody; named?: boolean; method?: boolean }>
  | LocatedNode<'DoExpr', { body: Block }>
  | LocatedNode<'Template', { parts: TemplatePart[]; lang?: string }>
  | LocatedNode<'Paren', { expr: Expression }>
  | LocatedNode<'List', { elements: ListItem[] }>
  | LocatedNode<'Dict', { props: DictItem[] }>
  | LocatedNode<'ListComp', { expr: Expression; clauses: Clause[] }>
  | LocatedNode<'DictComp', { key: Expression; value: Expression; clauses: Clause[] }>
  | LocatedNode<'IfExpr', IfParts>
  | LocatedNode<'MatchExpr', MatchParts>;

export type Rest = LocatedNode<'Rest', { arg: BindingPattern }>;
export type BindingPattern = Identifier
  | LocatedNode<'ListPattern', { elements: (BindingPattern | Rest | null)[] }>
  | LocatedNode<'DictPattern', { props: { key?: string; rest?: boolean; value: BindingPattern }[] }>
  | LocatedNode<'DefaultPattern', { target: BindingPattern; value: Expression }>;
export type MatchPattern =
  | LocatedNode<'OrPattern', { alts: MatchPattern[] }>
  | LocatedNode<'RangePattern', { lo: Literal; hi: Literal; inclusive: boolean }>
  | LocatedNode<'LitPattern', { value: Literal }>
  | LocatedNode<'ListMatch', { elements: MatchPattern[]; rest: string | null; restIndex: number }>
  | LocatedNode<'ValuePattern', { value: Expression }>
  | LocatedNode<'TypePattern', { name: string; typeExpr: Identifier }>
  | LocatedNode<'Wildcard'>
  | LocatedNode<'BindPattern', { name: string }>
  | LocatedNode<'DictMatch', { props: { key: string; value: MatchPattern; optional?: boolean }[]; className: string | null }>;

export interface TypeParameter extends Located { name: string; constraint: TypeNode | null; default: TypeNode | null; end: number }
interface TupleElement { name: string | null; rest: boolean; type: TypeNode; pos: number }
export interface TypeFunctionParam extends TupleElement { optional: boolean }
interface MappedType { param: string; constraint: TypeNode; as: TypeNode | null; value: TypeNode; optional: string | null; readonly: string | null }
export type TypeMember =
  | ({ kind: 'mapped'; pos: number } & MappedType)
  | { kind: 'index'; keyName: string; keyType: TypeNode; value: TypeNode; readonly: boolean; pos: number }
  | { kind: 'method'; key: string; optional: boolean; typeParams: TypeParameter[] | null; params: TypeFunctionParam[]; ret: TypeNode | null; readonly: boolean; pos: number; end: number }
  | { kind: 'prop'; key: string; optional: boolean; value: TypeNode; readonly: boolean; pos: number; end: number };
export type TypeNode = (
  | LocatedNode<'TCond', { check: TypeNode; ext: TypeNode; yes: TypeNode; no: TypeNode }>
  | LocatedNode<'TUnion' | 'TInter', { types: TypeNode[] }>
  | LocatedNode<'TKeyof' | 'TReadonly' | 'TOptional', { arg: TypeNode }>
  | LocatedNode<'TInfer' | 'TTypeof', { name: string }>
  | LocatedNode<'TArray', { elem: TypeNode }>
  | LocatedNode<'TIndex', { object: TypeNode; index: TypeNode }>
  | LocatedNode<'TFn', { typeParams: TypeParameter[] | null; params: TypeFunctionParam[] | null; ret: TypeNode | null }>
  | LocatedNode<'TTuple', { elements: TupleElement[] }>
  | LocatedNode<'TLit', { value: string | number | boolean }>
  | LocatedNode<'TName', { name: string; args: TypeNode[] | null }>
  | LocatedNode<'TMapped', MappedType>
  | LocatedNode<'TObject', { members: TypeMember[] }>
) & { end?: number; text?: string };

export type Node = Statement | Expression | Block | BindingPattern | MatchPattern | TypeNode | Rest;
