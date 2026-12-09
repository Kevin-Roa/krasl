// Krasl language server.
//
// - diagnostics: compile errors from the real compiler, unused declarations, conservative type checks
// - completion (names, members of inferred types, JS globals, `use` paths), hover with types,
//   signature help, inlay hints
// - definition, references, rename, highlights, call hierarchy, document / workspace symbols
// - semantic tokens, folding, selection ranges, document links, formatting, code actions, code lens
//
// Everything except diagnostics-from-the-compiler runs on the Krasl type system
// (`@krasl/krasl/types`): a forgiving token-level analysis with on-demand type inference, so it
// keeps working on half-typed code. Type checking is the same checker `krasl check` runs.
import {
  createConnection, ProposedFeatures, TextDocuments, TextDocumentSyncKind, ResponseError, ErrorCodes,
  type InitializeParams, type InitializeResult, type Diagnostic, DiagnosticSeverity, DiagnosticTag,
  type CompletionItem, CompletionItemKind, InsertTextFormat, type Hover, MarkupKind,
  type Location, type DocumentSymbol, SymbolKind, type SignatureHelp, type SignatureInformation,
  type ParameterInformation, type Range, type TextEdit, type WorkspaceEdit, DocumentHighlightKind,
  type DocumentHighlight, type SelectionRange, type FoldingRange, type CodeAction, CodeActionKind,
  type InlayHint, InlayHintKind, type CallHierarchyItem, type SymbolInformation, type DocumentLink, type CodeLens,
  FileChangeType,
} from 'vscode-languageserver/node';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { compileAsync } from '@krasl/krasl/compiler';
import { createNodeHost } from '@krasl/krasl/types/node';
import { KEYWORDS } from 'krasl-lexer';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  type Analysis, type Sym, type SymKind, analyze, offsetAt, positionAt, visibleSymbols, resolve, resolveType, exportedSymbols,
  regionAt, inString, inComment, wordAt, callContext, tokenAt, tokenIndexBefore, chainStartIn, scopeAt,
  symbolAt, BUILTINS, KEYWORD_DOCS, TYPE_KEYWORD_DOCS, LANGUAGE_TAGS, languageTagDoc, type BuiltinDoc,
  type Type, inferFor, setInferHost, show, showExpanded, callableParams, jsGlobalType, type MemberInfo, deref, nonNil, parts,
  jsGlobal, jsGlobalNames, jsType, jsTypeNames, jsTypeMembers, jsxOpeningTag, jsxTagAt, typeIssues, type CheckMode, type Issue, BUILTIN_TYPE_NAMES, type TypeDeclaration,
} from '@krasl/krasl/types';
import { buildEmbeddedDocument } from './embedded';
import { EmbeddedDocumentRequest, type EmbeddedDocumentParams, type EmbeddedDocument, FileInfoRequest, type FileInfo, WorkspaceTrustNotification } from '../shared/protocol';
import { builtinTags, ProjectLanguagePlugins, type ProjectLanguages } from './language-plugins';
import { Workspace, uriToPath, pathToUri, resolveUseFile, samePath, isKraslFile } from './workspace';
import { Navigator, type Doc, type Target, ownerClass } from './navigation';
import { semanticTokens, foldingRanges, selectionChain, TOKEN_TYPES, TOKEN_MODIFIERS } from './structure';
import { formatEdits } from './format';
import {
  unusedIssues, inlayHints, fixLetReassign, unusedFixes, addImportAction, concatToInterpolation,
  undefinedRefAt, calleeType, typeImportFix, type Action,
} from './checks';
import { SNIPPETS } from './snippets';
import { inTypePosition, isLocalType, isTypeDeclaration, qualifierBefore, resolveTypePath, typeDefinitions, typeReference, foreignDeclarationKind } from './type-features';

const connection = createConnection(ProposedFeatures.all);
const documents = new TextDocuments(TextDocument);

// ------------------------------------------------------------------ settings

interface Settings {
  diagnostics: { enable: boolean; delay: number; unused: boolean };
  completion: { snippets: boolean; jsGlobals: boolean };
  typeCheck: CheckMode;
  inlayHints: { types: boolean; parameterNames: boolean };
  format: { enable: boolean };
  codeLens: { run: boolean };
}
const defaults: Settings = {
  diagnostics: { enable: true, delay: 250, unused: true },
  completion: { snippets: true, jsGlobals: true },
  typeCheck: 'basic',
  inlayHints: { types: true, parameterNames: true },
  format: { enable: true },
  codeLens: { run: true },
};
let settings: Settings = defaults;
let canPullConfig = false;

function mergeSettings(s: Partial<Settings> | undefined): Settings {
  const tc = s?.typeCheck;
  return {
    diagnostics: { ...defaults.diagnostics, ...(s?.diagnostics ?? {}) },
    completion: { ...defaults.completion, ...(s?.completion ?? {}) },
    typeCheck: tc === 'off' || tc === 'basic' || tc === 'strict' ? tc : defaults.typeCheck,
    inlayHints: { ...defaults.inlayHints, ...(s?.inlayHints ?? {}) },
    format: { ...defaults.format, ...(s?.format ?? {}) },
    codeLens: { ...defaults.codeLens, ...(s?.codeLens ?? {}) },
  };
}

// ------------------------------------------------------------------ documents, workspace

const cache = new Map<string, { version: number; analysis: Analysis }>();
const analysisFile = new WeakMap<Analysis, string>();
const foreignTypeHost = createNodeHost();
const ws = new Workspace();
const languagePlugins = new ProjectLanguagePlugins();
let trusted = false;
ws.languageRegistryFor = file => languagePlugins.registry(file);

function analysisFor(doc: TextDocument): Analysis {
  const hit = cache.get(doc.uri);
  const languageRegistry = languagePlugins.registry(uriToPath(doc.uri));
  if (hit && hit.version === doc.version && hit.analysis.languageRegistry === languageRegistry) return hit.analysis;
  let analysis: Analysis;
  try {
    analysis = analyze(doc.getText(), { languageRegistry });
  } catch (e) {
    connection.console.error(`krasl: analysis failed: ${(e as Error).stack ?? e}`);
    analysis = analyze('');
  }
  cache.set(doc.uri, { version: doc.version, analysis });
  return analysis;
}

function openDocForFile(file: string): TextDocument | undefined {
  return documents.all().find((d) => { const p = uriToPath(d.uri); return !!p && samePath(p, file); });
}

function docOf(td: TextDocument): Doc {
  const file = uriToPath(td.uri);
  const a = analysisFor(td);
  if (file) analysisFile.set(a, file);
  return { uri: td.uri, file, a };
}

function docForFile(file: string): Doc | null {
  const open = openDocForFile(file);
  if (open) return docOf(open);
  const a = ws.analysis(file);
  if (!a) return null;
  analysisFile.set(a, file);
  return { uri: pathToUri(file), file, a };
}

ws.openAnalysis = (file) => { const d = openDocForFile(file); return d ? analysisFor(d) : null; };
const nav = new Navigator(ws, docForFile, (a) => {
  const file = analysisFile.get(a);
  return file ? docForFile(file) : null;
});

setInferHost({
  foreignModule(a, lang, spec) {
    const file = analysisFile.get(a);
    if (!file) return null;
    foreignTypeHost.register(a, file);
    return foreignTypeHost.foreignModule?.(a, lang, spec) ?? null;
  },
  foreignDeclarations(a, region) {
    const file = analysisFile.get(a);
    if (file) foreignTypeHost.register(a, file);
    return foreignTypeHost.foreignDeclarations?.(a, region) ?? null;
  },
  jsxRuntimeType(a) {
    const file = analysisFile.get(a);
    const source = file && languagePlugins.current(file)?.options?.jsxImportSource;
    if (!file || !source || source === 'react') return null;
    foreignTypeHost.register(a, file);
    return foreignTypeHost.jsxRuntimeType?.(a, source) ?? null;
  },
  fileOf(a) { return analysisFile.get(a) ?? null; },
  readFile(file) { try { return fs.readFileSync(file, 'utf8'); } catch { return null; } },
  followImport(a, sym) {
    const file = analysisFile.get(a) ?? null;
    if (!sym.use) return null;
    if (sym.use.lang !== 'krasl') {
      if (!file) return null;
      foreignTypeHost.register(a, file);
      const target = foreignTypeHost.followImport(a, sym);
      if (!target) return null;
      const d = docForFile(target.file);
      if (!d) return null;
      const s = sym.use.name === null ? null : exportedSymbols(d.a.root).get(sym.use.name);
      return s === undefined ? null : { analysis: d.a, sym: s, file: target.file };
    }
    const target = resolveUseFile(file, 'krasl', sym.use.spec);
    if (!target) return null;
    const d = docForFile(target);
    if (!d) return null;
    if (sym.use.name === null) return { analysis: d.a, sym: null, file: target };
    const s = exportedSymbols(d.a.root).get(sym.use.name);
    return s ? { analysis: d.a, sym: s, file: target } : null;
  },
});

// ------------------------------------------------------------------ helpers

function range(a: Analysis, s: number, e: number): Range {
  return { start: positionAt(a, s), end: positionAt(a, e) };
}
function lineOf(a: Analysis, sym: Sym): number {
  return positionAt(a, sym.start).line + 1;
}
const md = (value: string) => ({ kind: MarkupKind.Markdown, value });

const COMPLETION_KIND: Record<SymKind, CompletionItemKind> = {
  variable: CompletionItemKind.Variable, constant: CompletionItemKind.Constant,
  function: CompletionItemKind.Function, class: CompletionItemKind.Class,
  method: CompletionItemKind.Method, field: CompletionItemKind.Field, property: CompletionItemKind.Property,
  parameter: CompletionItemKind.Variable, import: CompletionItemKind.Module, foreign: CompletionItemKind.Variable,
  type: CompletionItemKind.Struct, interface: CompletionItemKind.Interface, typeParam: CompletionItemKind.TypeParameter,
  namespace: CompletionItemKind.Module, enum: CompletionItemKind.Enum, enumMember: CompletionItemKind.EnumMember,
};
const SYMBOL_KIND: Record<SymKind, SymbolKind> = {
  variable: SymbolKind.Variable, constant: SymbolKind.Constant, function: SymbolKind.Function,
  class: SymbolKind.Class, method: SymbolKind.Method, field: SymbolKind.Field, property: SymbolKind.Property,
  parameter: SymbolKind.Variable, import: SymbolKind.Module, foreign: SymbolKind.Variable,
  type: SymbolKind.Struct, interface: SymbolKind.Interface, typeParam: SymbolKind.TypeParameter,
  namespace: SymbolKind.Namespace, enum: SymbolKind.Enum, enumMember: SymbolKind.EnumMember,
};
const KIND_LABEL: Record<SymKind, string> = {
  variable: 'variable', constant: 'constant', function: 'function', class: 'class', method: 'method',
  field: 'field', property: 'property', parameter: 'parameter', import: 'import', foreign: 'foreign name',
  type: 'type alias', interface: 'interface', typeParam: 'type parameter',
  namespace: 'namespace', enum: 'enum', enumMember: 'enum member',
};
const LANG_NAMES: Record<string, string> = { py: 'Python', r: 'R', lua: 'Lua', js: 'JavaScript', ts: 'TypeScript', krasl: 'Krasl' };

/**
 * One-line declaration with its type: `let total: int`, `fn add(a, b) -> int`. At a reference
 * (`at`), variables and parameters show the type they are narrowed to there.
 */
function declLabel(a: Analysis, sym: Sym, at?: number): string {
  const inf = inferFor(a);
  const ty = (() => {
    try {
      if (at !== undefined && (sym.kind === 'constant' || sym.kind === 'variable' || sym.kind === 'parameter')) return show(inf.identType(sym.name, at));
      return show(inf.typeOfSym(sym));
    } catch { return 'unknown'; }
  })();
  const owner = ownerClass(a, sym);
  switch (sym.kind) {
    case 'constant': return `let ${sym.name}: ${ty}`;
    case 'variable':
      if (sym.iter) return `(loop) ${sym.name}: ${ty}`;
      if (sym.catchVar) return `(catch) ${sym.name}: ${ty}`;
      if (sym.matchSubject) return `(match) ${sym.name}: ${ty}`;
      return `var ${sym.name}: ${ty}`;
    case 'parameter': return `(parameter) ${sym.name}: ${ty}`;
    case 'type': {
      // the expansion of the alias
      const tps = sym.typeParams?.length ? `[${sym.typeParams.map((t) => t.name).join(', ')}]` : '';
      let body = '';
      try { const type = inf.typeOfDeclaration({ analysis: a, sym }); if (type) body = showExpanded(type); } catch { body = ''; }
      return `type ${sym.name}${tps} = ${body && body !== 'unknown' ? body : sym.detail.replace(/^.*?=\s*/, '')}`;
    }
    case 'interface': {
      const members = sym.children.map((c) => `  ${c.detail.replace(`${sym.name}.`, '')}`);
      return `${sym.detail.replace(/^export\s+/, '')} {\n${members.join('\n')}\n}`;
    }
    case 'typeParam': return sym.detail;
    case 'field': if (sym.memberOf) return `(property) ${sym.memberOf.name}.${sym.name}: ${ty}`; return `(field) ${owner ? owner.name + '.' : ''}${sym.name}: ${ty}`;
    case 'property': return `(property) ${owner ? owner.name + '.' : ''}${sym.name}: ${show(inf.returnType(sym))}`;
    case 'function': case 'method': {
      if (sym.memberOf) return `(method) ${sym.detail}`;
      if (sym.overloads?.length) return sym.overloads.map((s) => s.detail).join('\n');
      if (sym.annotation) return sym.detail;
      let ret = 'unknown';
      try { ret = show(inf.returnType(sym)); } catch { /* keep unknown */ }
      return ret !== 'unknown' && !/->/.test(sym.detail) ? `${sym.detail.replace(/ (py|r|lua|js|ts|jsx|tsx) \{ … \}$/, '')} -> ${ret}` : sym.detail;
    }
    case 'import': return ty !== 'unknown' && sym.use?.name ? `${sym.detail}\n${sym.name}: ${ty}` : sym.detail;
    case 'foreign': return `(${sym.lang}) ${sym.name}: ${ty}`;
    default: return sym.detail;
  }
}

function symMarkdown(a: Analysis, sym: Sym, where = '', at?: number): string {
  let info = `*${KIND_LABEL[sym.kind]}*`;
  if (sym.kind === 'foreign') info += ` defined in embedded ${LANG_NAMES[sym.lang ?? 'py'] ?? sym.lang} code`;
  info += ` — line ${lineOf(a, sym)}${where}`;
  const inf = inferFor(a);
  const type = isLocalType(sym) ? inf.typeOfDeclaration({ analysis: a, sym })
    : at === undefined ? inf.typeOfSym(sym) : inf.identType(sym.name, at);
  return codeBlock(declLabel(a, sym, at)) + expansion(type, sym.kind === 'type') + '\n\n' + info;
}

function codeBlock(text: string): string {
  return '```krasl\n' + text + '\n```';
}

function expansion(type: Type | null, topLevelShown = false): string {
  if (!type) return '';
  const expanded = showExpanded(type, true);
  if (expanded === (topLevelShown ? showExpanded(type) : show(type))) return '';
  const text = expanded.length > 1200 ? expanded.slice(0, 1200) + '…' : expanded;
  return '\n\n**Expanded type**\n\n' + codeBlock(text);
}

function builtinMarkdown(b: BuiltinDoc): string {
  return '```krasl\n' + b.sig + '\n```\n\n' + b.doc + `\n\n*Krasl prelude${b.value ? ' value' : ''}*`;
}

function memberMarkdown(m: MemberInfo, where?: string): string {
  let type = null as Type | null;
  try { type = m.type(); } catch { /* keep the declared signature */ }
  const ty = type ? show(type) : '';
  const head = m.kind === 'field' || m.kind === 'property' ? `(${m.kind}) ${m.name}: ${ty}` : (m.sym && m.a ? declLabel(m.a, m.sym) : m.detail);
  return codeBlock(head) + expansion(type) + (m.doc ? `\n\n${m.doc}` : '') + (where ? `\n\n${where}` : '');
}

function jsGlobalMarkdown(name: string): string | null {
  const g = jsGlobal(name);
  if (!g) return null;
  const t = jsGlobalType(name);
  const head = g.f ? `${name}${g.f[0]}` : `${name}: ${t ? show(t) : g.t}`;
  const origin = g.o === 'dom' ? 'browser global' : g.o === 'node' ? 'Node.js global' : 'JavaScript global';
  return '```ts\n' + head + '\n```' + (g.d ? `\n\n${g.d}` : '') + `\n\n*${origin}*`;
}

/** For `obj.name` at `start`: the receiver range, or null if `start` is not after a dot. */
function receiverBefore(a: Analysis, start: number): { objStart: number } | null {
  let k = start - 1;
  while (k >= 0 && (a.src[k] === ' ' || a.src[k] === '\t')) k--;
  if (a.src[k] !== '.' || a.src[k - 1] === '.') return null;
  const dotTok = tokenIndexBefore(a, k + 1);
  if (dotTok < 1) return null;
  let j = dotTok - 1;
  if (a.tokens[dotTok].t !== 'op') return null;
  return { objStart: chainStartIn(a.tokens, j) };
}

function membersAt(a: Analysis, objStart: number, memberStart: number): MemberInfo[] {
  const inf = inferFor(a);
  return inf.members(inf.receiverType(objStart, memberStart));
}

// ------------------------------------------------------------------ lifecycle

connection.onInitialize((params: InitializeParams): InitializeResult => {
  canPullConfig = !!params.capabilities.workspace?.configuration;
  const init = params.initializationOptions as (Partial<Settings> & { workspaceTrusted?: boolean }) | undefined;
  if (init) settings = mergeSettings(init);
  const roots: string[] = [];
  for (const f of params.workspaceFolders ?? []) { const p = uriToPath(f.uri); if (p) roots.push(p); }
  if (!roots.length && params.rootUri) { const p = uriToPath(params.rootUri); if (p) roots.push(p); }
  ws.setRoots(roots);
  trusted = init?.workspaceTrusted === true;
  languagePlugins.reset(ws.roots, trusted);
  return {
    capabilities: {
      textDocumentSync: TextDocumentSyncKind.Incremental,
      completionProvider: { triggerCharacters: ['.', '"', '/', ':', '[', '>', '=', '|', '&', '{', ','], resolveProvider: false },
      hoverProvider: true,
      definitionProvider: true,
      typeDefinitionProvider: true,
      referencesProvider: true,
      documentHighlightProvider: true,
      renameProvider: { prepareProvider: true },
      documentSymbolProvider: true,
      workspaceSymbolProvider: true,
      signatureHelpProvider: { triggerCharacters: ['(', ','], retriggerCharacters: [','] },
      semanticTokensProvider: { legend: { tokenTypes: [...TOKEN_TYPES], tokenModifiers: [...TOKEN_MODIFIERS] }, full: true },
      foldingRangeProvider: true,
      selectionRangeProvider: true,
      codeActionProvider: { codeActionKinds: [CodeActionKind.QuickFix, CodeActionKind.RefactorRewrite] },
      documentLinkProvider: { resolveProvider: false },
      documentFormattingProvider: true,
      codeLensProvider: { resolveProvider: false },
      inlayHintProvider: true,
      callHierarchyProvider: true,
      workspace: { workspaceFolders: { supported: true, changeNotifications: true } },
    },
    serverInfo: { name: 'krasl-language-server', version: '0.2.0' },
  };
});

async function refreshSettings(): Promise<void> {
  if (!canPullConfig) return;
  try {
    settings = mergeSettings(await connection.workspace.getConfiguration({ section: 'krasl' }) as Partial<Settings>);
  } catch { /* keep the previous settings */ }
}

connection.onInitialized(() => {
  void refreshSettings();
  try {
    connection.workspace.onDidChangeWorkspaceFolders((e) => {
      const roots = ws.roots.filter((r) => !e.removed.some((f) => { const p = uriToPath(f.uri); return p && samePath(p, r); }));
      for (const f of e.added) { const p = uriToPath(f.uri); if (p) roots.push(p); }
      ws.setRoots(roots);
      languagePlugins.reset(ws.roots, trusted);
      for (const d of documents.all()) scheduleValidation(d);
    });
  } catch { /* client without workspace folder support */ }
});
connection.onNotification(WorkspaceTrustNotification, (value: boolean) => {
  if ((value === true) === trusted) return;
  trusted = value === true;
  languagePlugins.reset(ws.roots, trusted);
  for (const d of documents.all()) scheduleValidation(d);
});
connection.onDidChangeConfiguration(async (change) => {
  if (canPullConfig) await refreshSettings();
  else settings = mergeSettings((change.settings as { krasl?: Partial<Settings> } | undefined)?.krasl);
  for (const d of documents.all()) scheduleValidation(d);
  try { connection.languages.inlayHint.refresh(); } catch { /* optional */ }
});
connection.onDidChangeWatchedFiles((e) => {
  foreignTypeHost.invalidateTypeScript?.();
  let configChanged = false;
  for (const c of e.changes) {
    const p = uriToPath(c.uri);
    if (!p) continue;
    if (isKraslFile(p)) ws.changed(p, c.type === FileChangeType.Deleted);
    if (/^(?:krasl\.config\.(?:js|mjs|cjs|json)|package\.json)$/.test(path.basename(p))) configChanged = true;
  }
  if (configChanged) languagePlugins.invalidate();
  for (const d of documents.all()) scheduleValidation(d);
});

// ------------------------------------------------------------------ diagnostics

const timers = new Map<string, ReturnType<typeof setTimeout>>();

function scheduleValidation(doc: TextDocument): void {
  const t = timers.get(doc.uri);
  if (t) clearTimeout(t);
  timers.set(doc.uri, setTimeout(() => { timers.delete(doc.uri); void validate(doc); }, Math.max(0, settings.diagnostics.delay)));
}

async function compileDiagnostics(text: string, file: string, a: Analysis, project?: ProjectLanguages): Promise<Diagnostic[]> {
  try {
    await compileAsync(text, { ...project?.options, file });
    return [];
  } catch (err) {
    const e = err as Error & { code?: string; line?: number; col?: number };
    if (e.code === 'KRASL_UNREGISTERED_LANGUAGE_PLUGIN' && !project?.tags) return [];
    const first = String(e.message ?? e).split('\n')[0];
    const message = first.replace(/^.*?:\d+:\d+:\s*/, '');
    if (typeof e.line === 'number' && e.line > 0) {
      const line = e.line - 1;
      const ch = Math.max(0, (e.col ?? 1) - 1);
      const off = offsetAt(a, line, ch);
      const tok = tokenAt(a, off);
      const lineEnd = line + 1 < a.lineStarts.length ? a.lineStarts[line + 1] - 1 : a.src.length;
      let end = tok && tok.t !== 'eof' ? Math.min(tok.e, lineEnd) : off + 1;
      if (end <= off) end = off + 1;
      return [{
        severity: DiagnosticSeverity.Error,
        range: { start: positionAt(a, Math.min(off, lineEnd)), end: positionAt(a, Math.min(Math.max(end, off), Math.max(lineEnd, off))) },
        message, source: 'krasl', code: /cannot reassign/.test(message) ? 'let-reassign' : e.code,
      }];
    }
    return [{
      severity: DiagnosticSeverity.Error,
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
      message: `${e.name && e.name !== 'Error' ? e.name + ': ' : ''}${message}`,
      source: 'krasl',
    }];
  }
}

function issueToDiagnostic(a: Analysis, i: Issue): Diagnostic {
  const severity = { error: DiagnosticSeverity.Error, warning: DiagnosticSeverity.Warning, info: DiagnosticSeverity.Information, hint: DiagnosticSeverity.Hint }[i.severity];
  return {
    severity, range: range(a, i.start, i.end), message: i.message, source: 'krasl', code: i.code,
    tags: i.unnecessary ? [DiagnosticTag.Unnecessary] : undefined,
    data: i.symStart !== undefined ? { symStart: i.symStart } : undefined,
  };
}

async function allDiagnostics(doc: TextDocument, project?: ProjectLanguages): Promise<Diagnostic[]> {
  const d = docOf(doc);
  const out = await compileDiagnostics(doc.getText(), d.file ?? doc.uri, d.a, project);
  if (project?.error) out.push({
    severity: DiagnosticSeverity.Warning, source: 'krasl', code: 'language-plugin-config',
    range: range(d.a, 0, 0), message: project.error,
  });
  try { if (settings.diagnostics.unused) for (const i of unusedIssues(d.a)) out.push(issueToDiagnostic(d.a, i)); } catch (e) { connection.console.error(`krasl: unused check failed: ${(e as Error).stack ?? e}`); }
  try { for (const i of typeIssues(d.a, settings.typeCheck)) out.push(issueToDiagnostic(d.a, i)); } catch (e) { connection.console.error(`krasl: type check failed: ${(e as Error).stack ?? e}`); }
  return out;
}

async function validate(doc: TextDocument): Promise<void> {
  if (!documents.get(doc.uri)) return;
  if (!settings.diagnostics.enable) { void connection.sendDiagnostics({ uri: doc.uri, diagnostics: [] }); return; }
  const version = doc.version;
  const generation = languagePlugins.generation;
  const current = () => documents.get(doc.uri)?.version === version && languagePlugins.generation === generation;
  const project = await languagePlugins.prepare(uriToPath(doc.uri));
  if (!current()) return;
  const diagnostics = await allDiagnostics(doc, project);
  if (current() && settings.diagnostics.enable) void connection.sendDiagnostics({ uri: doc.uri, version, diagnostics });
}

documents.onDidOpen((e) => { const p = uriToPath(e.document.uri); if (p) ws.addFile(p); void validate(e.document); });
documents.onDidChangeContent((e) => scheduleValidation(e.document));
documents.onDidClose((e) => {
  cache.delete(e.document.uri);
  const p = uriToPath(e.document.uri);
  if (p) ws.changed(p, false);
  const t = timers.get(e.document.uri);
  if (t) clearTimeout(t);
  void connection.sendDiagnostics({ uri: e.document.uri, diagnostics: [] });
});

// ------------------------------------------------------------------ completion

function symbolItem(a: Analysis, s: Sym, sortPrefix: string): CompletionItem {
  let detail = s.detail;
  try { detail = declLabel(a, s).split('\n').pop() ?? s.detail; } catch { /* keep the plain detail */ }
  return {
    label: s.name,
    kind: COMPLETION_KIND[s.kind],
    detail,
    documentation: md(`*${KIND_LABEL[s.kind]}* — line ${lineOf(a, s)}`),
    sortText: sortPrefix + s.name,
  };
}

function memberItem(m: MemberInfo, sortPrefix: string): CompletionItem {
  return {
    label: m.name,
    kind: m.kind === 'method' ? CompletionItemKind.Method : m.kind === 'property' ? CompletionItemKind.Property : CompletionItemKind.Field,
    detail: m.detail,
    documentation: m.doc ? md(m.doc) : undefined,
    sortText: sortPrefix + m.name,
  };
}

const NODE_BUILTINS = ['fs', 'fs/promises', 'path', 'os', 'url', 'http', 'https', 'crypto', 'child_process', 'events', 'stream', 'util', 'zlib', 'readline', 'worker_threads', 'process', 'buffer', 'timers/promises', 'net', 'assert', 'module'];

/** Completion inside the string of a `use` statement: files relative to the document, npm packages. */
function usePathCompletions(doc: Doc, lineText: string, position: { line: number; character: number }): CompletionItem[] | null {
  const m = /^\s*use\s+(?:(py|python|r|lua|js|javascript|ts|typescript)\s+)?(["'])([^"']*)$/.exec(lineText);
  if (!m) return null;
  const lang = { python: 'py', javascript: 'js', typescript: 'ts' }[m[1] ?? ''] ?? m[1] ?? 'krasl';
  const typed = m[3];
  const replace: Range = { start: { line: position.line, character: position.character - typed.length }, end: position };
  const items: CompletionItem[] = [];
  if (typed.startsWith('.') || typed.startsWith('/') || !doc.file) {
    if (!doc.file) return [];
    const dirPart = typed.includes('/') ? typed.slice(0, typed.lastIndexOf('/') + 1) : '';
    const dir = path.resolve(path.dirname(doc.file), dirPart || '.');
    const exts: Record<string, RegExp> = { krasl: /\.(krasl|kr)$/, py: /\.py$/, r: /\.[rR]$/, lua: /\.lua$/, js: /\.(m?js|cjs|jsx|json)$/, ts: /\.(m?ts|tsx)$/ };
    let entries: fs.Dirent[] = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
    const prefix = dirPart || './';
    if (!dirPart && typed.startsWith('..')) items.push({ label: '../', kind: CompletionItemKind.Folder, textEdit: { range: replace, newText: '../' }, command: { title: 'next', command: 'editor.action.triggerSuggest' } });
    for (const e of entries) {
      if (e.name.startsWith('.') || e.name === 'node_modules') continue;
      if (e.isDirectory()) {
        items.push({ label: e.name + '/', kind: CompletionItemKind.Folder, sortText: '0' + e.name, textEdit: { range: replace, newText: prefix + e.name + '/' }, command: { title: 'next', command: 'editor.action.triggerSuggest' } });
      } else if ((exts[lang] ?? /$^/).test(e.name) && path.join(dir, e.name) !== doc.file) {
        const shown = lang === 'krasl' ? e.name.replace(/\.(krasl|kr)$/, '') : e.name;
        items.push({ label: shown, kind: CompletionItemKind.File, sortText: '1' + shown, detail: path.join(path.relative(path.dirname(doc.file), dir) || '.', e.name), textEdit: { range: replace, newText: prefix + shown } });
      }
    }
    return items;
  }
  if (lang === 'js' || lang === 'ts') {
    for (const n of NODE_BUILTINS) items.push({ label: `node:${n}`, kind: CompletionItemKind.Module, detail: 'Node.js built-in', sortText: '2' + n, textEdit: { range: replace, newText: `node:${n}` } });
    const seen = new Set<string>();
    for (let dir = path.dirname(doc.file); ; dir = path.dirname(dir)) {
      const nm = path.join(dir, 'node_modules');
      let entries: fs.Dirent[] = [];
      try { entries = fs.readdirSync(nm, { withFileTypes: true }); } catch { entries = []; }
      for (const e of entries) {
        if (e.name.startsWith('.')) continue;
        const names = e.name.startsWith('@')
          ? (() => { try { return fs.readdirSync(path.join(nm, e.name)).map((x) => `${e.name}/${x}`); } catch { return []; } })()
          : [e.name];
        for (const n of names) {
          if (seen.has(n) || n.startsWith('@types/')) continue;
          seen.add(n);
          items.push({ label: n, kind: CompletionItemKind.Module, detail: 'npm package', sortText: '1' + n, textEdit: { range: replace, newText: n } });
        }
      }
      if (path.dirname(dir) === dir || items.length > 3000) break;
    }
    return items;
  }
  return [];
}

connection.onCompletion(async (params) => {
  const td = documents.get(params.textDocument.uri);
  if (!td) return [];
  try {
    const project = await languagePlugins.prepare(uriToPath(td.uri));
    const doc = docOf(td);
    const a = doc.a;
    const off = offsetAt(a, params.position.line, params.position.character);
    const lineText = a.src.slice(a.lineStarts[params.position.line], off);
    const paths = usePathCompletions(doc, lineText, params.position);
    if (paths) return paths;
    if (inComment(a, off)) return [];
    const region = regionAt(a, off);
    if (region?.jsx) {
      const props = jsxAttributeCompletions(a, region, off);
      if (props) return props;
    }
    if (region) {
      if (region.mode === 'plugin') return [];
      // inside foreign code, Krasl variables are passed in; the client adds the embedded
      // language's own completions (request forwarding)
      const items = visibleSymbols(a, region.tokStart).filter((s) => s.kind !== 'class' || region.lang === 'js' || region.lang === 'ts').map((s) => ({ ...symbolItem(a, s, '~'), detail: `(krasl) ${s.detail}` }));
      for (const p of region.fn?.params ?? []) items.push({ label: p, kind: CompletionItemKind.Variable, detail: '(krasl parameter)', sortText: '~' + p, documentation: md('') });
      return items;
    }
    const w = wordAt(a, off);
    const wordStart = w && w.start < off ? w.start : off;
    const inf = inferFor(a);
    const imports = a.importLists.find((clause) => clause.start <= off && off <= clause.end);
    if (imports) {
      const target = inf.typeDeclaration(imports.module);
      if (!target) return [];
      const segment = a.src.slice(imports.start, wordStart).split(',').at(-1) ?? '';
      if (/\bas\s*$/.test(segment)) return [];
      const typeOnly = /^\s*type\s+/.test(segment);
      const entries: CompletionItem[] = [];
      for (const [name, exported] of inf.typeMembers(target)) {
        if (typeOnly && !isTypeDeclaration(exported)) continue;
        const item = typeItem(name, exported);
        if (!typeOnly && pureType(exported)) item.insertText = `type ${name}`;
        entries.push(item);
      }
      return entries;
    }
    const bindings = bindingCompletions(a, off);
    if (bindings) return bindings;
    if (params.context?.triggerCharacter === '{' || params.context?.triggerCharacter === ',' || inString(a, off)) return [];
    if (inTypePosition(a, wordStart)) {
      const parts = qualifierBefore(a, wordStart);
      if (!parts.length) return typeCompletions(a, off, wordStart);
      const namespace = resolveTypePath(a, parts, wordStart);
      if (!namespace && parts.length === 1 && parts[0] === 'JSX' && !resolveType(a, 'JSX', wordStart)) {
        return [{ label: 'Element', kind: CompletionItemKind.Interface, detail: 'JSX.Element' }];
      }
      if (!namespace) return [];
      return [...inf.typeMembers(namespace)].filter(([, target]) => isTypeDeclaration(target))
        .map(([name, target]) => typeItem(name, target));
    }
    const recv = receiverBefore(a, wordStart);
    if (recv) {
      const members = membersAt(a, recv.objStart, wordStart);
      return { isIncomplete: false, items: members.map((m, k) => memberItem(m, m.sym ? '0' : k < 0 ? '1' : '1')) };
    }

    const items: CompletionItem[] = [];
    if (/^\s*use\s+\w*$/.test(lineText)) {
      for (const tag of ['py', 'r', 'lua', 'js', 'ts']) items.push({ label: tag, kind: CompletionItemKind.Keyword, detail: `use ${LANGUAGE_TAGS[tag]} module`, sortText: '0' + tag });
      return items;
    }
    const seen = new Set<string>();
    for (const s of visibleSymbols(a, off)) {
      if (w && s.start === w.start) continue; // the name being typed
      if (s.kind === 'type' || s.kind === 'interface' || s.kind === 'typeParam' || s.use?.typeOnly) continue;
      seen.add(s.name);
      items.push(symbolItem(a, s, s.kind === 'parameter' ? '0' : '1'));
    }
    for (const [name, b] of BUILTINS) {
      if (seen.has(name)) continue;
      seen.add(name);
      items.push({ label: name, kind: b.value ? CompletionItemKind.Constant : CompletionItemKind.Function, detail: b.sig, documentation: md(b.doc), sortText: '2' + name });
    }
    for (const kw of KEYWORDS) {
      if (seen.has(kw)) continue;
      items.push({ label: kw, kind: CompletionItemKind.Keyword, documentation: KEYWORD_DOCS[kw] ? md(KEYWORD_DOCS[kw]) : undefined, sortText: '3' + kw });
    }
    for (const tag of Object.keys(LANGUAGE_TAGS)) {
      if (seen.has(tag)) continue;
      items.push({ label: tag, kind: CompletionItemKind.Keyword, detail: `${LANGUAGE_TAGS[tag]} (language tag)`, documentation: md(languageTagDoc(tag)), sortText: '4' + tag });
    }
    if (settings.completion.jsGlobals) {
      for (const name of jsGlobalNames()) {
        if (seen.has(name) || name.includes('$')) continue;
        const g = jsGlobal(name)!;
        const isClass = !!g.t && (/Constructor$|\$Type$/.test(g.t) && /^[A-Z]/.test(name));
        items.push({
          label: name,
          kind: g.f ? CompletionItemKind.Function : isClass ? CompletionItemKind.Class : CompletionItemKind.Variable,
          detail: g.f ? `${name}${g.f[0]}`.slice(0, 120) : `${g.o === 'dom' ? 'browser' : g.o === 'node' ? 'Node.js' : 'JS'} global`,
          documentation: g.d ? md(g.d) : undefined,
          sortText: (g.o === 'dom' && !g.d ? '7' : '6') + name,
        });
      }
    }
    if (settings.completion.snippets) {
      for (const [label, body, detail] of SNIPPETS) {
        items.push({ label, kind: CompletionItemKind.Snippet, insertText: body, insertTextFormat: InsertTextFormat.Snippet, detail, sortText: '5' + label });
      }
      for (const [tag, language] of project?.tags ?? builtinTags) {
        const label = `${tag}'''`;
        items.push({
          label, kind: CompletionItemKind.Snippet, insertText: `${label}\n$0\n'''`,
          insertTextFormat: InsertTextFormat.Snippet,
          detail: `Language plugin embed (${language.id})`, sortText: '5' + label,
        });
      }
    }
    return items;
  } catch (e) {
    connection.console.error(`krasl: completion failed: ${(e as Error).stack ?? e}`);
    return [];
  }
});

/** Complete keys in an object binding, including empty and partially typed patterns. */
function bindingCompletions(a: Analysis, off: number): CompletionItem[] | null {
  for (const pattern of a.objectBindings) {
    const slot = pattern.slots.find(({ start, end }) => start <= off && off <= end);
    if (!slot) continue;
    const inf = inferFor(a);
    let type = inf.bindingInput(pattern.input, pattern.path[0]);
    for (const step of pattern.path) type = inf.bindingType(type, step);
    const source = nonNil(type);
    const choices = parts(source);
    const members = new Map(choices.flatMap((part) => inf.members(part)).map((member) => [member.name, member]));
    if (!members.size) return null;
    const separate = !!slot.key && positionAt(a, off).line < positionAt(a, slot.key.start).line;
    const used = new Set(pattern.slots.filter((other) => separate || other !== slot).flatMap((other) => other.key ? [other.key.name] : []));
    const keyRange = slot.key && !separate ? range(a, Math.min(off, slot.key.start), slot.key.end) : range(a, off, off);
    return [...members.values()].filter((member) => !used.has(member.name)).map((member) => {
      const { name } = member;
      const identifier = /^[A-Za-z_$][\w$]*$/.test(name);
      const property = identifier ? name : JSON.stringify(name);
      const needsAlias = (separate || !slot.aliased) && (!identifier || KEYWORDS.has(name));
      const sanitized = name.replace(/[^\w$]/g, '_');
      const alias = /^[A-Za-z_$][\w$]*$/.test(sanitized) && !KEYWORDS.has(sanitized) ? sanitized : 'value';
      const binding = needsAlias ? `${property}: ${alias}` : property;
      const item = memberItem(member, '0');
      if (choices.length > 1) item.detail = `${name}: ${show(inf.bindingType(source, name))}`;
      return { ...item, textEdit: { range: keyRange, newText: separate ? binding + ', ' : binding } };
    });
  }
  return null;
}

/** Props of the opening tag under the cursor: a component's first parameter, or the DOM element. */
function jsxAttributeCompletions(a: Analysis, region: { start: number; end: number }, off: number): CompletionItem[] | null {
  const tag = jsxOpeningTag(a.src.slice(region.start, region.end), off - region.start);
  if (!tag) return null;
  if (tag.inValue) return [];
  const items: CompletionItem[] = [];
  const seen = new Set<string>();
  const add = (item: CompletionItem) => {
    const label = item.label;
    if (seen.has(label) || tag.used.has(label)) return;
    seen.add(label);
    items.push(item);
  };
  const members = tag.intrinsic ? intrinsicAttributeMembers(tag.name) : componentAttributeMembers(a, tag.name, off);
  if (!tag.intrinsic && !members.length) return null;
  for (const member of members) add(memberItem(member, '0'));
  for (const name of tag.intrinsic ? ['children', 'key', 'ref', 'dangerouslySetInnerHTML'] : ['key', 'ref']) {
    add({ label: name, kind: CompletionItemKind.Property, detail: name, sortText: '1' + name });
  }
  return tag.intrinsic || items.length ? items : null;
}

const REACT_EVENT: Record<string, string> = {
  onclick: 'onClick', ondblclick: 'onDoubleClick', onchange: 'onChange', oninput: 'onInput', onsubmit: 'onSubmit',
  onfocus: 'onFocus', onblur: 'onBlur', onkeydown: 'onKeyDown', onkeyup: 'onKeyUp', onkeypress: 'onKeyPress',
  onmousedown: 'onMouseDown', onmouseup: 'onMouseUp', onmouseenter: 'onMouseEnter', onmouseleave: 'onMouseLeave',
  onmousemove: 'onMouseMove', onmouseover: 'onMouseOver', onmouseout: 'onMouseOut', oncontextmenu: 'onContextMenu',
  onscroll: 'onScroll', onwheel: 'onWheel', onpointerdown: 'onPointerDown', onpointerup: 'onPointerUp',
  onpointermove: 'onPointerMove', ondrag: 'onDrag', ondragstart: 'onDragStart', ondragend: 'onDragEnd',
  ondragover: 'onDragOver', ondrop: 'onDrop', oncopy: 'onCopy', oncut: 'onCut', onpaste: 'onPaste',
  onanimationstart: 'onAnimationStart', onanimationend: 'onAnimationEnd', ontransitionend: 'onTransitionEnd',
};

const REACT_PROPERTY = new Set(['className', 'tabIndex', 'contentEditable', 'htmlFor', 'readOnly', 'autoFocus', 'srcSet', 'crossOrigin', 'useMap', 'dateTime', 'formAction', 'formMethod', 'formTarget', 'formNoValidate', 'formEncType', 'acceptCharset', 'defaultValue', 'defaultChecked', 'colSpan', 'rowSpan', 'allowFullScreen', 'inputMode', 'enterKeyHint', 'accessKey']);

/** Attributes that live on element interfaces the JS catalog does not include. */
const ELEMENT_ATTRIBUTES: Record<string, string[]> = {
  a: ['href', 'target', 'rel', 'download'],
  button: ['disabled', 'name', 'type', 'value'],
  form: ['action', 'method'],
  img: ['alt', 'src', 'srcSet'],
  label: ['htmlFor'],
  option: ['selected', 'value'],
  select: ['disabled', 'multiple', 'name', 'value'],
  textarea: ['cols', 'disabled', 'name', 'placeholder', 'readOnly', 'rows', 'value'],
};

function intrinsicAttributeMembers(tag: string): MemberInfo[] {
  const html = jsType('HTMLElementTagNameMap')?.m?.[tag]?.t;
  const svg = jsType('SVGElementTagNameMap')?.m?.[tag]?.t;
  const named = (html ?? svg)?.match(/[A-Za-z_$][\w$]*/)?.[0];
  const name = named && jsType(named) ? named : html ? 'HTMLElement' : svg ? 'SVGElement' : '';
  if (!name) return [];
  const out: MemberInfo[] = [];
  const seen = new Set<string>();
  for (const member of jsTypeMembers({ k: 'js', name })) {
    const react = REACT_EVENT[member.name];
    const attribute = react ?? (member.kind !== 'method' && (member.name === 'className' || !member.readonly) && (!/[A-Z]/.test(member.name) || REACT_PROPERTY.has(member.name)) ? member.name : null);
    if (!attribute || !/^[A-Za-z_][\w:-]*$/.test(attribute) || seen.has(attribute)) continue;
    seen.add(attribute);
    out.push(attribute === member.name ? member : { ...member, name: attribute, detail: attribute });
  }
  for (const extra of ELEMENT_ATTRIBUTES[tag] ?? []) {
    if (seen.has(extra)) continue;
    seen.add(extra);
    out.push({ name: extra, kind: 'property', detail: extra, type: () => ({ k: 'any' }) });
  }
  return out;
}

function componentAttributeMembers(a: Analysis, name: string, off: number): MemberInfo[] {
  const inf = inferFor(a);
  const type = deref(inf.valueTypeAt(name, off));
  const fn = type.k === 'fn' ? type : type.k === 'union' ? type.of.map(deref).find((part) => part.k === 'fn') : undefined;
  const param = fn?.k === 'fn' ? fn.params?.[0] : undefined;
  if (!param || param.rest) return [];
  const typed = param.type ? attributeMembers(inf, param.type) : [];
  if (typed.length) return typed;
  return patternKeys(param.pattern).map((prop) => ({ name: prop, kind: 'property' as const, detail: prop, type: () => ({ k: 'any' as const }) }));
}

function attributeMembers(inf: ReturnType<typeof inferFor>, type: Type): MemberInfo[] {
  const value = deref(type);
  if (value.k === 'inter' || value.k === 'union') return value.of.flatMap((part) => attributeMembers(inf, part));
  if (value.k === 'dict') return inf.members(value).filter((member) => member.kind !== 'method');
  if (value.k === 'js') return jsTypeMembers(value).filter((member) => member.kind === 'property' || member.name.startsWith('on'));
  return [];
}

function patternKeys(pattern: string | undefined): string[] {
  if (!pattern) return [];
  const keys: string[] = [];
  let depth = 0;
  const token = /[{},:]|"[^"]*"|'[^']*'|[A-Za-z_$][\w$]*|\.\.\./g;
  for (let match = token.exec(pattern); match; match = token.exec(pattern)) {
    const text = match[0];
    if (text === '{') depth++;
    else if (text === '}') depth--;
    else if (depth === 1 && /^[A-Za-z_$]/.test(text) && !/\.\.\.\s*$/.test(pattern.slice(0, match.index))) {
      const after = pattern.slice(token.lastIndex).match(/^\s*(.)/)?.[1];
      if (after === ',' || after === '}' || after === ':') keys.push(text);
    }
  }
  return keys;
}

function pureType(target: TypeDeclaration): boolean {
  const kind = 'entry' in target ? foreignDeclarationKind(target.entry) : target.sym?.kind;
  return kind === 'type' || kind === 'interface';
}

function typeItem(name: string, target: TypeDeclaration): CompletionItem {
  if ('entry' in target) {
    const kind = foreignDeclarationKind(target.entry);
    const doc = target.entry.documentation?.();
    const value = kind === 'value' ? target.entry.value() : null;
    const shown = value && value.k !== 'any' && value.k !== 'unknown' ? show(value) : '';
    const language = LANG_NAMES[target.entry.language ?? 'ts'] ?? target.entry.language;
    const labelKind = kind === 'value' ? 'variable' : kind;
    const detail = shown ? `${name}: ${shown.length > 160 ? shown.slice(0, 160) + '…' : shown}` : `${language} ${KIND_LABEL[labelKind]}`;
    return { label: name, kind: COMPLETION_KIND[labelKind], detail, documentation: doc && doc !== detail ? md(doc) : undefined, sortText: '0' + name };
  }
  return target.sym ? { ...symbolItem(target.analysis, target.sym, '0'), label: name, sortText: '0' + name }
    : { label: name, kind: CompletionItemKind.Module, sortText: '0' + name };
}

/** Types visible at `off`: declarations, the builtin types, and JavaScript classes. */
function typeCompletions(a: Analysis, off: number, wordStart: number): CompletionItem[] {
  const items: CompletionItem[] = [];
  const seen = new Set<string>();
  const inf = inferFor(a);
  for (let scope: Analysis['root'] | null = scopeAt(a, off); scope; scope = scope.parent) {
    for (const s of scope.symbols) {
      if (s.start === wordStart || seen.has(s.name) || (!isLocalType(s) && !s.use && !s.foreignRegion)) continue;
      const target = inf.typeDeclaration(s);
      if (target ? !isTypeDeclaration(target) : !s.use?.typeOnly) continue;
      seen.add(s.name);
      items.push(target ? typeItem(s.name, target) : symbolItem(a, s, '0'));
    }
  }
  for (const name of BUILTIN_TYPE_NAMES) {
    if (seen.has(name)) continue;
    seen.add(name);
    items.push({ label: name, kind: CompletionItemKind.TypeParameter, detail: 'Krasl type', sortText: '1' + name });
  }
  for (const kw of ['keyof', 'typeof', 'readonly']) items.push({ label: kw, kind: CompletionItemKind.Keyword, sortText: '3' + kw });
  if (settings.completion.jsGlobals) {
    for (const name of jsTypeNames()) {
      if (seen.has(name) || !/^[A-Z]/.test(name) || /[.$]/.test(name) || name.endsWith('Constructor')) continue;
      const g = jsGlobal(name);
      items.push({ label: name, kind: CompletionItemKind.Class, detail: `${g?.o === 'dom' ? 'browser' : g?.o === 'node' ? 'Node.js' : 'JS'} type`, documentation: g?.d ? md(g.d) : undefined, sortText: '6' + name });
    }
  }
  return items;
}

// ------------------------------------------------------------------ hover

function useHover(doc: Doc, sym: Sym): string {
  const u = sym.use!;
  const names = doc.a.root.symbols.filter((s) => s.use && s.declStart === sym.declStart);
  const binds = names.map((s) => (s.use!.name === null ? `\`${s.name}\` (the whole module)` : s.name === s.use!.name ? `\`${s.name}\`` : `\`${s.use!.name}\` as \`${s.name}\``)).join(', ');
  const lines = [`**use ${u.lang === 'krasl' ? '' : u.lang + ' '}${JSON.stringify(u.spec)}**`];
  const file = resolveUseFile(doc.file, u.lang, u.spec);
  if (u.lang === 'krasl') {
    lines.push(`Imports from the Krasl module ${file ? `\`${path.relative(path.dirname(doc.file ?? ''), file)}\`` : `"${u.spec}" (not found)`}: ${binds}.`);
    if (file) {
      const other = docForFile(file);
      const exps = other ? [...exportedSymbols(other.a.root).keys()] : [];
      if (exps.length) lines.push(`Exports: ${exps.map((x) => `\`${x}\``).join(', ')}`);
    }
  } else {
    const what = file ? `the ${LANG_NAMES[u.lang]} file \`${path.relative(path.dirname(doc.file ?? ''), file)}\`` : /^\.{1,2}\//.test(u.spec) ? `${LANG_NAMES[u.lang]} file "${u.spec}" (not found)` : `the ${LANG_NAMES[u.lang]} ${u.lang === 'js' || u.lang === 'ts' ? 'package' : u.lang === 'r' ? 'package' : u.lang === 'lua' ? 'module' : 'module'} \`${u.spec}\``;
    lines.push(`Imports ${what}: ${u.lang === 'r' && names.length === 1 && names[0].use!.name === null && names[0].start === u.specStart ? 'attached to the R session (like `library()`); also available as ' : ''}${binds}.`);
    if ((u.lang === 'js' || u.lang === 'ts') && !file && doc.file) {
      const pkgName = u.spec.replace(/^node:/, '').split('/').slice(0, u.spec.startsWith('@') ? 2 : 1).join('/');
      if (u.spec.startsWith('node:')) lines.push('Node.js built-in module.');
      else {
        for (let dir = path.dirname(doc.file); ; dir = path.dirname(dir)) {
          try {
            const pj = JSON.parse(fs.readFileSync(path.join(dir, 'node_modules', pkgName, 'package.json'), 'utf8'));
            lines.push(`npm package \`${pj.name}@${pj.version}\`${pj.description ? ` — ${pj.description}` : ''}`);
            break;
          } catch { /* keep looking */ }
          if (path.dirname(dir) === dir) { lines.push('Not installed in a `node_modules` folder above this file (resolved from esm.sh in browsers).'); break; }
        }
      }
    }
    if (u.lang === 'py' && !file) lines.push('Members are Python objects (live references): Krasl cannot list them; completion inside `py` blocks comes from your Python extension.');
  }
  return lines.join('\n\n');
}

function declarationMarkdown(target: TypeDeclaration, name: string, type?: Type | null): string {
  if ('entry' in target) {
    const { entry } = target;
    const kind = foreignDeclarationKind(entry);
    const declared = entry.type();
    const params = declared?.tparams.length && !name.includes('[') ? `[${declared.tparams.map((p) => p.name).join(', ')}]` : '';
    const value = type ?? declared?.type ?? entry.value();
    const shown = value ? showExpanded(value, true) : '';
    const label = kind === 'value' ? name : `${kind} ${name}${params}`;
    const header = shown ? `${label}${kind === 'value' ? ': ' : ' = '}${shown.length > 1200 ? shown.slice(0, 1200) + '…' : shown}` : label;
    const doc = entry.documentation?.();
    const file = entry.definition?.()?.file;
    const language = LANG_NAMES[entry.language ?? 'ts'] ?? entry.language;
    return codeBlock(header) + (doc ? '\n\n' + doc : '') + (file ? `\n\n*${language} · ${path.basename(file)}*` : '');
  }
  if (!target.sym) return codeBlock(`module ${name}`);
  const { sym, analysis } = target;
  const where = analysisFile.get(analysis);
  if (type && name.includes('[') && !['any', 'unknown'].includes(type.k)) {
    return codeBlock(`type ${name} = ${showExpanded(type, true)}`) + `\n\n*${KIND_LABEL[sym.kind]}* — line ${lineOf(analysis, sym)}${where ? ` of ${path.basename(where)}` : ''}`;
  }
  return symMarkdown(analysis, sym, where ? ` of ${path.basename(where)}` : '');
}

function declarationLocation(doc: Doc, target: TypeDeclaration): Location | null {
  if ('entry' in target) {
    const definition = target.entry.definition?.();
    return definition ? { uri: pathToUri(definition.file), range: { start: definition.start, end: definition.end } } : null;
  }
  const file = analysisFile.get(target.analysis);
  const uri = target.analysis === doc.a ? doc.uri : file ? pathToUri(file) : null;
  if (!uri) return null;
  return { uri, range: target.sym ? range(target.analysis, target.sym.start, target.sym.end) : range(target.analysis, 0, 0) };
}

connection.onHover(async (params): Promise<Hover | null> => {
  const td = documents.get(params.textDocument.uri);
  if (!td) return null;
  try {
    const project = await languagePlugins.prepare(uriToPath(td.uri));
    const doc = docOf(td);
    const a = doc.a;
    const off = offsetAt(a, params.position.line, params.position.character);
    if (inComment(a, off)) return null;
    const embed = a.regions.find(r => r.mode === 'plugin' && r.tokStart <= off && off < r.tokStart + r.tag.length);
    if (embed) {
      const language = project?.tags?.get(embed.tag) ?? builtinTags.get(embed.tag);
      if (language) return {
        contents: md(`**${embed.tag}** · language plugin (${language.id})`),
        range: range(a, embed.tokStart, embed.tokStart + embed.tag.length),
      };
    }
    // `use` specs
    const useSym = a.symbols.find((s) => s.use && s.use.specStart <= off && off <= s.use.specEnd);
    if (useSym) return { contents: md(useHover(doc, useSym)), range: range(a, useSym.use!.specStart, useSym.use!.specEnd) };
    const region = regionAt(a, off);
    if (region?.jsx) {
      const tag = jsxTagAt(a.src.slice(region.start, region.end), off - region.start);
      if (tag) {
        const intrinsic = tag.intrinsic
          ? jsType('HTMLElementTagNameMap')?.m?.[tag.name]?.t ?? jsType('SVGElementTagNameMap')?.m?.[tag.name]?.t
          : undefined;
        const component = !tag.intrinsic ? inferFor(a).valueTypeAt(tag.name, off) : null;
        const detail = intrinsic ? `\n\n*Intrinsic tag for \`${intrinsic}\`*`
          : component && !['any', 'unknown'].includes(component.k) ? '\n\n' + codeBlock(`${tag.name}: ${show(component)}`) : '';
        const type = inferFor(a).jsxElementType();
        return { contents: md(codeBlock(`<${tag.name}>: ${show(type)}`) + detail), range: range(a, region.start + tag.start, region.start + tag.end) };
      }
    }
    if (inString(a, off)) return null;
    const w = wordAt(a, off);
    if (!w) return null;
    const r = range(a, w.start, w.end);
    const hover = (value: string): Hover => ({ contents: md(value), range: r });
    if (!region && inTypePosition(a, w.start)) {
      const ref = typeReference(a, w);
      if (ref?.target && isTypeDeclaration(ref.target)) return hover(declarationMarkdown(ref.target, ref.written, ref.type));
      if (ref?.type && !['any', 'unknown'].includes(ref.type.k) && !TYPE_KEYWORD_DOCS[w.word]) {
        const expanded = showExpanded(ref.type, true);
        return hover(codeBlock(expanded === ref.written ? expanded : `${ref.written} = ${expanded}`));
      }
    }

    const recv = receiverBefore(a, w.start);
    if (recv) {
      const m = membersAt(a, recv.objStart, w.start).find((x) => x.name === w.word);
      if (!m) return null;
      const where = m.sym && m.a && m.a !== a ? `*defined in ${path.basename(analysisFile.get(m.a) ?? '')}*` : m.sym && m.a ? `*${KIND_LABEL[m.sym.kind]}* — line ${lineOf(m.a, m.sym)}` : undefined;
      return hover(memberMarkdown(m, where));
    }
    const hit = symbolAt(a, off);
    const sym = hit?.sym ?? resolve(a, w.word, region ? region.tokStart : off);
    if (sym && (!region || hit)) {
      if (sym.use && sym.use.lang === 'krasl' && sym.use.name !== null) {
        const f = nav.followImport(doc, sym);
        if (f) return hover(symMarkdown(f.doc.a, f.sym, ` of ${path.basename(f.doc.file ?? f.doc.uri)}`) + '\n\n```krasl\n' + sym.detail + '\n```');
      }
      if ((sym.use && sym.use.lang !== 'krasl' && sym.use.name !== null) || sym.foreignRegion) {
        const target = inferFor(a).typeDeclaration(sym);
        if (target) return hover(declarationMarkdown(target, sym.name));
      }
      return hover(symMarkdown(a, sym, '', hit?.ref && !hit.ref.type ? hit.ref.start : undefined));
    }
    if (region) return null;
    const next = a.src.slice(w.end, w.end + 2);
    if (LANGUAGE_TAGS[w.word] && /^(>|`|\s*\{)/.test(next)) return hover(languageTagDoc(w.word));
    // `type` / `interface` declarations, `implements`, `satisfies`, `keyof` ... in types
    const tk = TYPE_KEYWORD_DOCS[w.word];
    if (tk && (w.word === 'implements' || w.word === 'satisfies' || a.annotations.some(([s, e]) => s <= w.start && w.start < e) ||
      a.symbols.some((s) => (s.kind === 'type' || s.kind === 'interface') && s.declStart <= w.start && w.start < s.start))) return hover(`**${w.word}** — ${tk}`);
    const b = BUILTINS.get(w.word);
    if (b) return hover(builtinMarkdown(b));
    if (KEYWORD_DOCS[w.word]) return hover(`**${w.word}** — ${KEYWORD_DOCS[w.word]}`);
    const js = jsGlobalMarkdown(w.word);
    if (js) return hover(js);
    return null;
  } catch (e) {
    connection.console.error(`krasl: hover failed: ${(e as Error).stack ?? e}`);
    return null;
  }
});

// ------------------------------------------------------------------ definition

connection.onDefinition((params): Location | Location[] | null => {
  const td = documents.get(params.textDocument.uri);
  if (!td) return null;
  try {
    const doc = docOf(td);
    const a = doc.a;
    const off = offsetAt(a, params.position.line, params.position.character);
    if (inComment(a, off)) return null;
    const useSym = a.symbols.find((s) => s.use && s.use.specStart <= off && off <= s.use.specEnd);
    if (useSym && useSym.use) {
      const file = resolveUseFile(doc.file, useSym.use.lang, useSym.use.spec);
      if (file) return { uri: openDocForFile(file)?.uri ?? pathToUri(file), range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } } };
    }
    if (inString(a, off)) return null;
    const w = wordAt(a, off);
    if (!w) return null;
    if (!regionAt(a, off) && inTypePosition(a, w.start)) {
      const type = typeReference(a, w)?.target;
      if (type) {
        const location = declarationLocation(doc, type);
        if (location) return location;
      }
    }
    const importSym = symbolAt(a, off)?.sym;
    if (importSym && ((importSym.use && importSym.use.lang !== 'krasl' && importSym.use.name !== null) || importSym.foreignRegion)) {
      const target = inferFor(a).typeDeclaration(importSym);
      if (target) {
        const location = declarationLocation(doc, target);
        if (location) return location;
      }
    }
    const recv = receiverBefore(a, w.start);
    if (recv) {
      const m = membersAt(a, recv.objStart, w.start).find((x) => x.name === w.word);
      if (!m || !m.sym || !m.a) return null;
      const file = analysisFile.get(m.a);
      const uri = m.a === a ? doc.uri : file ? (openDocForFile(file)?.uri ?? pathToUri(file)) : doc.uri;
      return { uri, range: range(m.a, m.sym.start, m.sym.end) };
    }
    const t = nav.targetAt(doc, off);
    if (t) {
      const s = t.kind === 'sym' ? t.sym : t.member;
      return { uri: t.doc.uri, range: range(t.doc.a, s.start, s.end) };
    }
    const region = regionAt(a, off);
    const sym = resolve(a, w.word, region ? region.tokStart : off);
    return sym ? { uri: doc.uri, range: range(a, sym.start, sym.end) } : null;
  } catch (e) {
    connection.console.error(`krasl: definition failed: ${(e as Error).stack ?? e}`);
    return null;
  }
});

connection.onTypeDefinition((params): Location[] => {
  const td = documents.get(params.textDocument.uri);
  if (!td) return [];
  try {
    const doc = docOf(td);
    const a = doc.a;
    const off = offsetAt(a, params.position.line, params.position.character);
    const w = wordAt(a, off);
    if (!w || inString(a, off) || inComment(a, off)) return [];
    const inf = inferFor(a);
    const declaration = inTypePosition(a, w.start) ? typeReference(a, w)?.target : null;
    if (declaration) {
      const location = declarationLocation(doc, declaration);
      if (location) return [location];
    }
    const recv = receiverBefore(a, w.start);
    const sym = recv ? null : symbolAt(a, off)?.sym;
    const named = sym && (isLocalType(sym) || sym.use?.typeOnly) ? inf.typeDeclaration(sym) : null;
    const member = recv ? inf.member(inf.receiverType(recv.objStart, w.start), w.word) : null;
    const type = member?.type() ?? (sym && inf.typeOfSym(sym));
    const targets = named ? [named] : type ? typeDefinitions(type) : [];
    const locations = new Map<string, Location>();
    for (const target of targets) {
      const location = declarationLocation(doc, target);
      if (location) locations.set(JSON.stringify(location), location);
    }
    return [...locations.values()];
  } catch (e) {
    connection.console.error(`krasl: type definition failed: ${(e as Error).stack ?? e}`);
    return [];
  }
});

// ------------------------------------------------------------------ references, highlights, rename

connection.onReferences((params): Location[] => {
  const td = documents.get(params.textDocument.uri);
  if (!td) return [];
  try {
    const doc = docOf(td);
    const t = nav.targetAt(doc, offsetAt(doc.a, params.position.line, params.position.character));
    if (!t) return [];
    return nav.occurrences(t, params.context.includeDeclaration).map((o) => ({ uri: o.uri, range: range(o.a, o.start, o.end) }));
  } catch (e) {
    connection.console.error(`krasl: references failed: ${(e as Error).stack ?? e}`);
    return [];
  }
});

connection.onDocumentHighlight((params): DocumentHighlight[] => {
  const td = documents.get(params.textDocument.uri);
  if (!td) return [];
  try {
    const doc = docOf(td);
    const t = nav.targetAt(doc, offsetAt(doc.a, params.position.line, params.position.character));
    if (!t) return [];
    return nav.occurrences(t).filter((o) => o.uri === doc.uri && o.a === doc.a).map((o) => ({
      range: range(o.a, o.start, o.end), kind: o.write ? DocumentHighlightKind.Write : DocumentHighlightKind.Read,
    }));
  } catch (e) {
    connection.console.error(`krasl: highlight failed: ${(e as Error).stack ?? e}`);
    return [];
  }
});

connection.onPrepareRename((params) => {
  const td = documents.get(params.textDocument.uri);
  if (!td) return null;
  const doc = docOf(td);
  const off = offsetAt(doc.a, params.position.line, params.position.character);
  const t = nav.targetAt(doc, off);
  const problem = nav.renameProblem(doc, off, t);
  if (problem) throw new ResponseError(ErrorCodes.InvalidRequest, problem);
  const w = wordAt(doc.a, off);
  if (!w) return null;
  return { range: range(doc.a, w.start, w.end), placeholder: w.word };
});

connection.onRenameRequest((params): WorkspaceEdit | null => {
  const td = documents.get(params.textDocument.uri);
  if (!td) return null;
  const doc = docOf(td);
  const off = offsetAt(doc.a, params.position.line, params.position.character);
  const t = nav.targetAt(doc, off);
  const problem = nav.renameProblem(doc, off, t);
  if (problem || !t) throw new ResponseError(ErrorCodes.InvalidRequest, problem ?? 'nothing to rename');
  const name = params.newName.trim();
  if (!/^[A-Za-z_À-￿][\wÀ-￿]*$/.test(name)) throw new ResponseError(ErrorCodes.InvalidParams, `'${name}' is not a valid Krasl identifier`);
  if (KEYWORDS.has(name)) throw new ResponseError(ErrorCodes.InvalidParams, `'${name}' is a keyword`);
  const changes: Record<string, TextEdit[]> = {};
  for (const o of nav.occurrences(t)) (changes[o.uri] ??= []).push({ range: range(o.a, o.start, o.end), newText: name });
  return { changes };
});

// ------------------------------------------------------------------ document / workspace symbols

function toDocumentSymbol(a: Analysis, s: Sym): DocumentSymbol {
  const selection = range(a, s.start, s.end);
  const declStart = Math.min(s.declStart, s.start);
  const declEnd = Math.max(s.declEnd, s.end);
  const children: DocumentSymbol[] = [];
  for (const c of s.children) if (!c.overloadSignature) children.push(toDocumentSymbol(a, c));
  if (s.body) children.push(...outline(a, s.body, s.kind === 'namespace'));
  children.sort((x, y) => x.range.start.line - y.range.start.line || x.range.start.character - y.range.start.character);
  let detail: string | undefined;
  try {
    if ((s.kind === 'function' || s.kind === 'method') && !s.memberOf) detail = declLabel(a, s).replace(/^.*?\(/, '(');
    else if (s.kind === 'type' || s.kind === 'interface' || s.memberOf) detail = s.detail.replace(/^(export\s+)?(type|interface)\s+\w+/, '').replace(`${s.memberOf?.name ?? ''}.`, '').trim() || undefined;
    else if (s.kind === 'constant' || s.kind === 'variable' || s.kind === 'field') detail = show(inferFor(a).typeOfSym(s));
  } catch { detail = undefined; }
  return {
    name: s.name, detail: detail === 'unknown' ? undefined : detail, kind: SYMBOL_KIND[s.kind],
    range: range(a, declStart, declEnd), selectionRange: selection, children,
  };
}

function outline(a: Analysis, scope: Analysis['root'], top: boolean): DocumentSymbol[] {
  const out: DocumentSymbol[] = [];
  for (const s of scope.symbols) {
    if (s.kind === 'parameter' || s.overloadSignature) continue;
    if (!top && s.kind !== 'function' && s.kind !== 'class') continue;
    out.push(toDocumentSymbol(a, s));
  }
  for (const c of scope.children) if (!c.owner) out.push(...outline(a, c, false));
  return out;
}

connection.onDocumentSymbol((params) => {
  const td = documents.get(params.textDocument.uri);
  if (!td) return [];
  try {
    const a = analysisFor(td);
    return outline(a, a.root, true).sort((x, y) => x.range.start.line - y.range.start.line);
  } catch (e) {
    connection.console.error(`krasl: documentSymbol failed: ${(e as Error).stack ?? e}`);
    return [];
  }
});

connection.onWorkspaceSymbol((params): SymbolInformation[] => {
  try {
    const open = documents.all().map(docOf);
    return nav.workspaceSymbols(params.query, open).map(({ doc, sym, container }) => ({
      name: sym.name, kind: SYMBOL_KIND[sym.kind], containerName: container ?? (doc.file ? path.basename(doc.file) : undefined),
      location: { uri: doc.uri, range: range(doc.a, sym.start, sym.end) },
    }));
  } catch (e) {
    connection.console.error(`krasl: workspaceSymbol failed: ${(e as Error).stack ?? e}`);
    return [];
  }
});

// ------------------------------------------------------------------ signature help

function signatureInfo(label: string, params: Array<{ label: string }>, doc?: string): SignatureInformation {
  const parameters: ParameterInformation[] = [];
  let from = label.indexOf('(') + 1;
  for (const p of params) {
    const at = label.indexOf(p.label, from);
    if (at < 0) { parameters.push({ label: p.label }); continue; }
    parameters.push({ label: [at, at + p.label.length] });
    from = at + p.label.length;
  }
  return { label, parameters, documentation: doc ? md(doc) : undefined };
}

connection.onSignatureHelp((params): SignatureHelp | null => {
  const td = documents.get(params.textDocument.uri);
  if (!td) return null;
  try {
    const a = analysisFor(td);
    const off = offsetAt(a, params.position.line, params.position.character);
    if (regionAt(a, off) || inComment(a, off) || inString(a, off)) return null;
    // innermost call whose parentheses contain the cursor
    let call = null as (typeof a.calls)[number] | null;
    for (const c of a.calls) if (c.open < off && (off < c.close || c.close <= c.open + 1 || a.src[c.close - 1] !== ')') && (!call || c.open > call.open)) call = c;
    const ctx = callContext(a, off);
    if (!call || !ctx || ctx.openOffset !== call.open) {
      if (!ctx) return null;
      call = a.calls.find((c) => c.open === ctx.openOffset) ?? null;
      if (!call) return null;
    }
    let t: Type | null = null;
    try { t = calleeType(a, call); } catch { t = null; }
    if (!t) return null;
    t = deref(t);
    const inf = inferFor(a);
    const fn = t.k === 'fn' ? t : inf.constructorSignature(t);
    const exposed = fn?.overloads;
    let selected = 0;
    if (fn && exposed?.length) {
      const args: Type[] = [];
      const named = new Map<string, Type>();
      for (const arg of call.args) {
        const start = arg.name ? a.src.indexOf('=', arg.start) + 1 : arg.start;
        const value = inf.typeAt({ start, end: arg.end });
        if (arg.name) named.set(arg.name, value);
        else args.push(value);
      }
      const best = inf.selectOverload(fn, args, named, inf.typeArgsAt(call.typeArgs));
      if (best) selected = Math.max(0, exposed.indexOf(best));
    }
    const sig = callableParams(exposed?.[selected] ?? t);
    if (!sig) return null;
    let info = signatureInfo(sig.label, sig.params, sig.doc);
    let active = ctx.activeParameter;
    if (ctx.namedArg) { const k = sig.params.findIndex((p) => p.name === ctx.namedArg); if (k >= 0) active = k; }
    const restAt = sig.params.findIndex((p) => p.rest);
    if (restAt >= 0 && active > restAt && !ctx.namedArg) active = restAt;
    if (sig.params.length) active = Math.min(active, sig.params.length - 1);
    if (!exposed && t.k === 'fn' && t.sym && t.a) {
      const loc = `*${KIND_LABEL[t.sym.kind]}* — line ${lineOf(t.a, t.sym)}`;
      let ret = '';
      try { ret = show(t.ret()); } catch { ret = ''; }
      info = signatureInfo(`${sig.label}${ret && ret !== 'unknown' ? ` -> ${ret}` : ''}`, sig.params, loc);
    }
    const signatures = exposed?.map((overload) => {
      const signature = callableParams(overload);
      return signature ? signatureInfo(`${signature.label} -> ${show(overload.ret())}`, signature.params, signature.doc) : info;
    }) ?? [info];
    return { signatures, activeSignature: selected, activeParameter: active };
  } catch (e) {
    connection.console.error(`krasl: signatureHelp failed: ${(e as Error).stack ?? e}`);
    return null;
  }
});

// ------------------------------------------------------------------ inlay hints

connection.languages.inlayHint.on((params): InlayHint[] => {
  const td = documents.get(params.textDocument.uri);
  if (!td) return [];
  if (!settings.inlayHints.types && !settings.inlayHints.parameterNames) return [];
  try {
    const a = analysisFor(td);
    const start = offsetAt(a, params.range.start.line, params.range.start.character);
    const end = offsetAt(a, params.range.end.line, params.range.end.character);
    return inlayHints(a, start, end, settings.inlayHints).map((h) => ({
      position: positionAt(a, h.off), label: h.label,
      kind: h.kind === 'type' ? InlayHintKind.Type : InlayHintKind.Parameter,
      paddingLeft: h.padLeft, paddingRight: h.padRight,
    }));
  } catch (e) {
    connection.console.error(`krasl: inlayHint failed: ${(e as Error).stack ?? e}`);
    return [];
  }
});

// ------------------------------------------------------------------ semantic tokens, folding, selection

connection.languages.semanticTokens.on((params) => {
  const td = documents.get(params.textDocument.uri);
  if (!td) return { data: [] };
  try { return { data: semanticTokens(analysisFor(td)) }; } catch (e) {
    connection.console.error(`krasl: semanticTokens failed: ${(e as Error).stack ?? e}`);
    return { data: [] };
  }
});

connection.onFoldingRanges((params): FoldingRange[] => {
  const td = documents.get(params.textDocument.uri);
  if (!td) return [];
  try { return foldingRanges(analysisFor(td)).map((f) => ({ startLine: f.startLine, endLine: f.endLine, kind: f.kind })); } catch { return []; }
});

connection.onSelectionRanges((params): SelectionRange[] => {
  const td = documents.get(params.textDocument.uri);
  if (!td) return [];
  const a = analysisFor(td);
  return params.positions.map((p) => {
    const chain = selectionChain(a, offsetAt(a, p.line, p.character));
    let parent: SelectionRange | undefined;
    for (let k = chain.length - 1; k >= 0; k--) parent = { range: range(a, chain[k][0], chain[k][1]), parent };
    return parent ?? { range: { start: p, end: p } };
  });
});

// ------------------------------------------------------------------ document links, code lens, formatting

connection.onDocumentLinks((params): DocumentLink[] => {
  const td = documents.get(params.textDocument.uri);
  if (!td) return [];
  const doc = docOf(td);
  const out: DocumentLink[] = [];
  const seen = new Set<number>();
  for (const s of doc.a.symbols) {
    if (!s.use || seen.has(s.use.specStart)) continue;
    seen.add(s.use.specStart);
    const file = resolveUseFile(doc.file, s.use.lang, s.use.spec);
    if (!file) continue;
    const quoted = /^["'`]/.test(doc.a.src[s.use.specStart]);
    out.push({ range: range(doc.a, s.use.specStart + (quoted ? 1 : 0), s.use.specEnd - (quoted ? 1 : 0)), target: openDocForFile(file)?.uri ?? pathToUri(file), tooltip: `Open ${path.basename(file)}` });
  }
  return out;
});

connection.onCodeLens((params): CodeLens[] => {
  if (!settings.codeLens.run) return [];
  const td = documents.get(params.textDocument.uri);
  if (!td || !uriToPath(td.uri)) return [];
  return [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, command: { title: '$(play) Run file', command: 'krasl.runFile', arguments: [td.uri] } }];
});

connection.onDocumentFormatting((params): TextEdit[] => {
  if (!settings.format.enable) return [];
  const td = documents.get(params.textDocument.uri);
  if (!td) return [];
  try {
    const a = analysisFor(td);
    return formatEdits(a, { tabSize: params.options.tabSize, insertSpaces: params.options.insertSpaces }).map((e) => ({
      range: { start: { line: e.line, character: e.startChar }, end: { line: e.line, character: e.endChar } }, newText: e.text,
    }));
  } catch (e) {
    connection.console.error(`krasl: formatting failed: ${(e as Error).stack ?? e}`);
    return [];
  }
});

// ------------------------------------------------------------------ code actions

connection.onCodeAction((params): CodeAction[] => {
  const td = documents.get(params.textDocument.uri);
  if (!td) return [];
  try {
    const doc = docOf(td);
    const a = doc.a;
    const off = offsetAt(a, params.range.start.line, params.range.start.character);
    const actions: Array<Action & { diag?: Diagnostic }> = [];
    for (const d of params.context.diagnostics) {
      if (d.source !== 'krasl') continue;
      const dOff = offsetAt(a, d.range.start.line, d.range.start.character);
      const msg = typeof d.message === 'string' ? d.message : d.message.value;
      if (d.code === 'let-reassign' || /cannot reassign/.test(msg)) {
        const f = fixLetReassign(a, dOff, msg);
        if (f) actions.push({ ...f, diag: d });
      }
      if (d.code === 'unused') {
        const symStart = (d.data as { symStart?: number } | undefined)?.symStart ?? dOff;
        for (const f of unusedFixes(a, symStart)) actions.push({ ...f, diag: d });
      }
      if (d.code === 'type-import') {
        const f = typeImportFix(a, dOff);
        if (f) actions.push({ ...f, diag: d });
      }
    }
    // names used but not declared: offer to import them from workspace modules that export them
    const missing = undefinedRefAt(a, off);
    if (missing && doc.file) {
      for (const ex of ws.findExports(missing).slice(0, 5)) {
        if (samePath(ex.file, doc.file)) continue;
        actions.push(addImportAction(a, doc.file, missing, ex.file, (spec) => resolveUseFile(doc.file, 'krasl', spec)));
      }
    }
    const conv = concatToInterpolation(a, off);
    if (conv) actions.push(conv);
    return actions.map((x) => ({
      title: x.title,
      kind: x.kind === 'quickfix' ? CodeActionKind.QuickFix : CodeActionKind.RefactorRewrite,
      isPreferred: x.preferred,
      diagnostics: x.diag ? [x.diag] : undefined,
      edit: { changes: { [doc.uri]: x.edits.map((e) => ({ range: range(a, e.start, e.end), newText: e.text })) } },
    }));
  } catch (e) {
    connection.console.error(`krasl: codeAction failed: ${(e as Error).stack ?? e}`);
    return [];
  }
});

// ------------------------------------------------------------------ call hierarchy

function hierarchyItem(doc: Doc, sym: Sym | null): CallHierarchyItem {
  const a = doc.a;
  if (!sym) {
    const name = doc.file ? path.basename(doc.file) : doc.uri;
    const whole = range(a, 0, a.src.length);
    return { name, kind: SymbolKind.File, uri: doc.uri, range: whole, selectionRange: { start: whole.start, end: whole.start }, data: { uri: doc.uri, start: -1 } };
  }
  const owner = ownerClass(a, sym);
  return {
    name: sym.name, kind: sym.kind === 'class' ? SymbolKind.Class : sym.kind === 'method' ? SymbolKind.Method : SymbolKind.Function,
    detail: owner ? owner.name : undefined, uri: doc.uri,
    range: range(a, Math.min(sym.declStart, sym.start), Math.max(sym.declEnd, sym.end)), selectionRange: range(a, sym.start, sym.end),
    data: { uri: doc.uri, start: sym.start },
  };
}

function docForUri(uri: string): Doc | null {
  const td = documents.get(uri);
  if (td) return docOf(td);
  const p = uriToPath(uri);
  return p ? docForFile(p) : null;
}

function targetFromItem(item: CallHierarchyItem): { doc: Doc; target: Target; sym: Sym } | null {
  const data = item.data as { uri: string; start: number } | undefined;
  const doc = docForUri(data?.uri ?? item.uri);
  if (!doc || !data || data.start < 0) return null;
  const sym = doc.a.symbols.find((s) => s.start === data.start);
  if (!sym) return null;
  const cls = ownerClass(doc.a, sym);
  return { doc, sym, target: cls ? { kind: 'member', doc, cls, member: sym } : { kind: 'sym', doc, sym } };
}

connection.languages.callHierarchy.onPrepare((params) => {
  const td = documents.get(params.textDocument.uri);
  if (!td) return null;
  const doc = docOf(td);
  const t = nav.targetAt(doc, offsetAt(doc.a, params.position.line, params.position.character));
  if (!t) return null;
  const sym = t.kind === 'sym' ? t.sym : t.member;
  if (!['function', 'method', 'class'].includes(sym.kind)) return null;
  return [hierarchyItem(t.doc, sym)];
});

connection.languages.callHierarchy.onIncomingCalls((params) => {
  const found = targetFromItem(params.item);
  if (!found) return [];
  return nav.incoming(found.target).map((g) => {
    const d = docForUri(g.doc.uri) ?? g.doc;
    return { from: hierarchyItem(d, g.from), fromRanges: g.ranges.map(([s, e]) => range(g.doc.a, s, e)) };
  });
});

connection.languages.callHierarchy.onOutgoingCalls((params) => {
  const found = targetFromItem(params.item);
  if (!found) return [];
  return nav.outgoing(found.doc, found.sym).map((g) => ({
    to: hierarchyItem(g.doc, g.target), fromRanges: g.ranges.map(([s, e]) => range(found.doc.a, s, e)),
  }));
});

// ------------------------------------------------------------------ custom requests

connection.onRequest(EmbeddedDocumentRequest, async (params: EmbeddedDocumentParams): Promise<EmbeddedDocument | null> => {
  const td = documents.get(params.textDocument.uri);
  if (!td) return null;
  try {
    const project = await languagePlugins.prepare(uriToPath(td.uri));
    return buildEmbeddedDocument(analysisFor(td), params.position.line, params.position.character, project?.tags);
  } catch (e) {
    connection.console.error(`krasl: embeddedDocument failed: ${(e as Error).stack ?? e}`);
    return null;
  }
});

connection.onRequest(FileInfoRequest, async (params: { textDocument: { uri: string } }): Promise<FileInfo | null> => {
  const td = documents.get(params.textDocument.uri);
  if (!td) return null;
  const project = await languagePlugins.prepare(uriToPath(td.uri));
  const a = analysisFor(td);
  const langs = new Set<string>();
  for (const r of a.regions) {
    const id = r.mode === 'plugin' ? (project?.tags?.get(r.tag) ?? builtinTags.get(r.tag))?.id : undefined;
    langs.add(id ?? (r.jsx ? (r.lang === 'ts' ? 'tsx' : 'jsx') : r.lang));
  }
  for (const s of a.symbols) if (s.use && s.use.lang !== 'krasl') langs.add(s.use.lang);
  return {
    languages: [...langs].sort(),
    declarations: a.symbols.filter((s) => s.kind !== 'parameter').length,
    workspaceFiles: ws.roots.length ? ws.allFiles().length : 0,
  };
});

process.on('uncaughtException', (e) => { connection.console.error(`krasl: uncaught: ${e.stack ?? e}`); });
process.on('unhandledRejection', (e) => { connection.console.error(`krasl: unhandled rejection: ${String(e)}`); });

documents.listen(connection);
connection.listen();
