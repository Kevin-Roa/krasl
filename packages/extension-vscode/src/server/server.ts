// Krasl language server: diagnostics from the real compiler, plus completion, hover,
// go-to-definition, document symbols and signature help from a forgiving token-level analysis.
import {
  createConnection, ProposedFeatures, TextDocuments, TextDocumentSyncKind,
  type InitializeParams, type InitializeResult, type Diagnostic, DiagnosticSeverity,
  type CompletionItem, CompletionItemKind, InsertTextFormat, type Hover, MarkupKind,
  type Location, type DocumentSymbol, SymbolKind, type SignatureHelp, type SignatureInformation,
  type ParameterInformation, type Range,
} from 'vscode-languageserver/node';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { compile } from '@krasl/krasl/compiler';
import { KEYWORDS } from 'krasl-lexer';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  type Analysis, type Sym, type SymKind, analyze, offsetAt, positionAt, visibleSymbols, resolve,
  regionAt, inString, inComment, wordAt, classMembers, enclosingClassAt, callContext, tokenAt,
} from './analyzer';
import { BUILTINS, KEYWORD_DOCS, LANGUAGE_TAGS, languageTagDoc, type BuiltinDoc } from './builtins';
import { buildEmbeddedDocument } from './embedded';
import { EmbeddedDocumentRequest, type EmbeddedDocumentParams, type EmbeddedDocument } from '../shared/protocol';

const connection = createConnection(ProposedFeatures.all);
const documents = new TextDocuments(TextDocument);

interface Settings {
  diagnostics: { enable: boolean; delay: number };
  completion: { snippets: boolean };
}
const defaults: Settings = { diagnostics: { enable: true, delay: 250 }, completion: { snippets: true } };
let settings: Settings = defaults;
let canPullConfig = false;

// ------------------------------------------------------------------ analysis cache

const cache = new Map<string, { version: number; analysis: Analysis }>();

function analysisFor(doc: TextDocument): Analysis {
  const hit = cache.get(doc.uri);
  if (hit && hit.version === doc.version) return hit.analysis;
  let analysis: Analysis;
  try {
    analysis = analyze(doc.getText());
  } catch (e) {
    connection.console.error(`krasl: analysis failed: ${(e as Error).stack ?? e}`);
    analysis = analyze('');
  }
  cache.set(doc.uri, { version: doc.version, analysis });
  return analysis;
}

function uriToPath(uri: string): string | null {
  try { return uri.startsWith('file:') ? fileURLToPath(uri) : null; } catch { return null; }
}

/** Analysis of another .krasl file (an open document if there is one, else read from disk). */
const fileCache = new Map<string, { mtime: number; analysis: Analysis }>();
function analysisForFile(file: string): Analysis | null {
  const uri = pathToFileURL(file).toString();
  const open = documents.all().find((d) => uriToPath(d.uri) === file || d.uri === uri);
  if (open) return analysisFor(open);
  try {
    const st = fs.statSync(file);
    const hit = fileCache.get(file);
    if (hit && hit.mtime === st.mtimeMs) return hit.analysis;
    const analysis = analyze(fs.readFileSync(file, 'utf8'));
    fileCache.set(file, { mtime: st.mtimeMs, analysis });
    return analysis;
  } catch {
    return null;
  }
}

/** File a `use` spec points to, if it is a relative path that exists. */
function resolveUseFile(fromUri: string, lang: string, spec: string): string | null {
  const from = uriToPath(fromUri);
  if (!from || !/^\.{1,2}[/\\]/.test(spec)) return null;
  const base = path.resolve(path.dirname(from), spec);
  const exts: Record<string, string[]> = {
    krasl: ['', '.krasl', '.kr'], py: ['', '.py'], r: ['', '.R', '.r'], lua: ['', '.lua'],
    js: ['', '.js', '.mjs', '.jsx', '/index.js'], ts: ['', '.ts', '.tsx', '/index.ts'],
  };
  for (const ext of exts[lang] ?? ['']) {
    const f = base + ext;
    try { if (fs.statSync(f).isFile()) return f; } catch { /* next */ }
  }
  return null;
}

// ------------------------------------------------------------------ helpers

function range(a: Analysis, s: number, e: number): Range {
  return { start: positionAt(a, s), end: positionAt(a, e) };
}

function lineOf(a: Analysis, sym: Sym): number {
  return positionAt(a, sym.start).line + 1;
}

const COMPLETION_KIND: Record<SymKind, CompletionItemKind> = {
  variable: CompletionItemKind.Variable, constant: CompletionItemKind.Constant,
  function: CompletionItemKind.Function, class: CompletionItemKind.Class,
  method: CompletionItemKind.Method, field: CompletionItemKind.Field, property: CompletionItemKind.Property,
  parameter: CompletionItemKind.Variable, import: CompletionItemKind.Module, foreign: CompletionItemKind.Variable,
};
const SYMBOL_KIND: Record<SymKind, SymbolKind> = {
  variable: SymbolKind.Variable, constant: SymbolKind.Constant, function: SymbolKind.Function,
  class: SymbolKind.Class, method: SymbolKind.Method, field: SymbolKind.Field, property: SymbolKind.Property,
  parameter: SymbolKind.Variable, import: SymbolKind.Module, foreign: SymbolKind.Variable,
};
const KIND_LABEL: Record<SymKind, string> = {
  variable: 'variable', constant: 'constant', function: 'function', class: 'class', method: 'method',
  field: 'field', property: 'property', parameter: 'parameter', import: 'import', foreign: 'foreign name',
};

function symMarkdown(a: Analysis, sym: Sym, where = ''): string {
  const parts = ['```krasl\n' + sym.detail + '\n```'];
  let info = `*${KIND_LABEL[sym.kind]}*`;
  if (sym.kind === 'foreign') info += ` defined in embedded ${sym.lang === 'py' ? 'Python' : sym.lang === 'r' ? 'R' : sym.lang === 'lua' ? 'Lua' : sym.lang === 'ts' ? 'TypeScript' : 'JavaScript'} code`;
  info += ` — line ${lineOf(a, sym)}${where}`;
  parts.push(info);
  return parts.join('\n\n');
}

function builtinMarkdown(b: BuiltinDoc): string {
  return '```krasl\n' + b.sig + '\n```\n\n' + b.doc + `\n\n*Krasl prelude${b.value ? ' value' : ''}*`;
}

/** The identifier before a `.` that precedes `start` (for `obj.member`), if any. */
function memberObject(a: Analysis, start: number): string | null {
  let k = start - 1;
  while (k >= 0 && (a.src[k] === ' ' || a.src[k] === '\t')) k--;
  if (a.src[k] !== '.' || a.src[k - 1] === '.') return null;
  if (a.src[k - 1] === '?') k--;
  k--;
  while (k >= 0 && (a.src[k] === ' ' || a.src[k] === '\t')) k--;
  const w = wordAt(a, k);
  return w ? w.word : (a.src[k] === ')' || a.src[k] === ']' || a.src[k] === '"' ? '' : null);
}

/** Members reachable from `obj.`: class members for `self` / class names, exports for Krasl modules. */
function membersOf(a: Analysis, uri: string, obj: string, off: number): { members: Sym[]; analysis: Analysis; file?: string } | null {
  if (obj === 'self') {
    const cls = enclosingClassAt(a, off);
    return cls ? { members: classMembers(a, cls), analysis: a } : null;
  }
  const sym = resolve(a, obj, off);
  if (!sym) return null;
  if (sym.kind === 'class') return { members: classMembers(a, sym).filter((m) => m.isStatic), analysis: a };
  if (sym.kind === 'import' && sym.use && sym.use.lang === 'krasl' && sym.use.name === null) {
    const file = resolveUseFile(uri, 'krasl', sym.use.spec);
    const other = file ? analysisForFile(file) : null;
    if (other && file) return { members: other.root.symbols.filter((s) => s.exported), analysis: other, file };
  }
  return null;
}

/** Follow an import of a Krasl module to the exported declaration in that file. */
function followImport(uri: string, sym: Sym): { sym: Sym; analysis: Analysis; file: string } | null {
  if (!sym.use || sym.use.lang !== 'krasl' || sym.use.name === null) return null;
  const file = resolveUseFile(uri, 'krasl', sym.use.spec);
  const other = file ? analysisForFile(file) : null;
  if (!other || !file) return null;
  const target = other.root.symbols.find((s) => s.name === sym.use!.name && s.exported) ?? other.root.symbols.find((s) => s.name === sym.use!.name);
  return target ? { sym: target, analysis: other, file } : null;
}

// ------------------------------------------------------------------ lifecycle

connection.onInitialize((params: InitializeParams): InitializeResult => {
  canPullConfig = !!params.capabilities.workspace?.configuration;
  const init = params.initializationOptions as Partial<Settings> | undefined;
  if (init) settings = mergeSettings(init);
  return {
    capabilities: {
      textDocumentSync: TextDocumentSyncKind.Incremental,
      completionProvider: { triggerCharacters: ['.'], resolveProvider: false },
      hoverProvider: true,
      definitionProvider: true,
      documentSymbolProvider: true,
      signatureHelpProvider: { triggerCharacters: ['(', ','], retriggerCharacters: [','] },
    },
    serverInfo: { name: 'krasl-language-server', version: '0.1.0' },
  };
});

function mergeSettings(s: Partial<Settings> | undefined): Settings {
  return {
    diagnostics: { ...defaults.diagnostics, ...(s?.diagnostics ?? {}) },
    completion: { ...defaults.completion, ...(s?.completion ?? {}) },
  };
}

async function refreshSettings(): Promise<void> {
  if (!canPullConfig) return;
  try {
    settings = mergeSettings(await connection.workspace.getConfiguration({ section: 'krasl' }) as Partial<Settings>);
  } catch { /* keep the previous settings */ }
}

connection.onInitialized(() => { void refreshSettings(); });
connection.onDidChangeConfiguration(async (change) => {
  if (canPullConfig) await refreshSettings();
  else settings = mergeSettings((change.settings as { krasl?: Partial<Settings> } | undefined)?.krasl);
  for (const d of documents.all()) scheduleValidation(d);
});

// ------------------------------------------------------------------ diagnostics

const timers = new Map<string, ReturnType<typeof setTimeout>>();

function scheduleValidation(doc: TextDocument): void {
  const t = timers.get(doc.uri);
  if (t) clearTimeout(t);
  timers.set(doc.uri, setTimeout(() => { timers.delete(doc.uri); validate(doc); }, Math.max(0, settings.diagnostics.delay)));
}

function diagnose(text: string, file: string, a: Analysis): Diagnostic[] {
  try {
    compile(text, { file });
    return [];
  } catch (err) {
    const e = err as Error & { line?: number; col?: number };
    const first = String(e.message ?? e).split('\n')[0];
    const message = first.replace(/^.*?:\d+:\d+:\s*/, '');
    if (typeof e.line === 'number' && e.line > 0) {
      const line = e.line - 1;
      const ch = Math.max(0, (e.col ?? 1) - 1);
      const off = offsetAt(a, line, ch);
      const tok = tokenAt(a, off);
      let end = tok && tok.t !== 'eof' ? Math.min(tok.e, a.lineStarts[line + 1] ? a.lineStarts[line + 1] - 1 : a.src.length) : off + 1;
      if (end <= off) end = off + 1;
      const lineEnd = line + 1 < a.lineStarts.length ? a.lineStarts[line + 1] - 1 : a.src.length;
      return [{
        severity: DiagnosticSeverity.Error,
        range: { start: positionAt(a, Math.min(off, lineEnd)), end: positionAt(a, Math.min(Math.max(end, off), Math.max(lineEnd, off))) },
        message,
        source: 'krasl',
      }];
    }
    // errors without a position (e.g. from the TypeScript/JSX transform of an embedded block)
    return [{
      severity: DiagnosticSeverity.Error,
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
      message: `${e.name && e.name !== 'Error' ? e.name + ': ' : ''}${message}`,
      source: 'krasl',
    }];
  }
}

function validate(doc: TextDocument): void {
  if (!documents.get(doc.uri)) return;
  if (!settings.diagnostics.enable) { void connection.sendDiagnostics({ uri: doc.uri, diagnostics: [] }); return; }
  const a = analysisFor(doc);
  const file = uriToPath(doc.uri) ?? doc.uri;
  const diagnostics = diagnose(doc.getText(), file, a);
  void connection.sendDiagnostics({ uri: doc.uri, version: doc.version, diagnostics });
}

documents.onDidOpen((e) => validate(e.document));
documents.onDidChangeContent((e) => scheduleValidation(e.document));
documents.onDidClose((e) => {
  cache.delete(e.document.uri);
  const t = timers.get(e.document.uri);
  if (t) clearTimeout(t);
  void connection.sendDiagnostics({ uri: e.document.uri, diagnostics: [] });
});

// ------------------------------------------------------------------ completion

const SNIPPETS: Array<[string, string, string]> = [
  ['fn', 'fn ${1:name}(${2:params}) {\n\t$0\n}', 'function'],
  ['fn=>', 'fn ${1:name}(${2:params}) => ${0:expr}', 'function with an expression body'],
  ['async fn', 'async fn ${1:name}(${2:params}) {\n\t$0\n}', 'async function'],
  ['if', 'if ${1:cond} {\n\t$0\n}', 'if statement'],
  ['ifelse', 'if ${1:cond} {\n\t$2\n} else {\n\t$0\n}', 'if / else'],
  ['elif', 'elif ${1:cond} {\n\t$0\n}', 'else-if branch'],
  ['for', 'for ${1:x} in ${2:xs} {\n\t$0\n}', 'for loop'],
  ['fori', 'for ${1:i}, ${2:x} in ${3:xs} {\n\t$0\n}', 'for loop with index'],
  ['forrange', 'for ${1:i} in ${2:0}..${3:n} {\n\t$0\n}', 'counting loop'],
  ['while', 'while ${1:cond} {\n\t$0\n}', 'while loop'],
  ['loop', 'loop {\n\t$0\n}', 'infinite loop'],
  ['match', 'match ${1:value} {\n\t${2:pattern} => ${3:result}\n\t_ => ${0:other}\n}', 'pattern match'],
  ['try', 'try {\n\t$1\n} catch ${2:e} {\n\t$0\n}', 'try / catch'],
  ['class', 'class ${1:Name} {\n\tinit(${2:self.value}) {}\n\n\tfn ${3:method}() {\n\t\t$0\n\t}\n}', 'class'],
  ['use', 'use "${1:./module}" { ${0:names} }', 'import from a Krasl module'],
  ['use py', 'use py ${1:numpy} as ${0:np}', 'import a Python package'],
  ['use js', 'use js "${1:package}" as ${0:name}', 'import an npm package'],
  ['defer', 'defer { $0 }', 'run when the function exits'],
  ['do', 'do {\n\t$0\n}', 'block expression'],
  ['py{', 'py {\n\t$0\n}', 'Python block'],
  ['py>', 'py> $0', 'Python line'],
  ['r{', 'r {\n\t$0\n}', 'R block'],
  ['lua{', 'lua {\n\t$0\n}', 'Lua block'],
  ['js{', 'js {\n\t$0\n}', 'JavaScript block'],
  ['ts{', 'ts {\n\t$0\n}', 'TypeScript block'],
  ['jsx{', 'jsx {\n\t$0\n}', 'JSX block'],
  ['fnpy', 'fn ${1:name}(${2:params}) py {\n\t$0\n}', 'function with a Python body'],
  ['"""sql', '"""sql\n${0}\n"""', 'SQL string (language-tagged)'],
];

function symbolItem(a: Analysis, s: Sym, sortPrefix: string): CompletionItem {
  return {
    label: s.name,
    kind: COMPLETION_KIND[s.kind],
    detail: s.detail,
    documentation: { kind: MarkupKind.Markdown, value: `*${KIND_LABEL[s.kind]}* — line ${lineOf(a, s)}` },
    sortText: sortPrefix + s.name,
  };
}

connection.onCompletion((params) => {
  const doc = documents.get(params.textDocument.uri);
  if (!doc) return [];
  try {
    const a = analysisFor(doc);
    const off = offsetAt(a, params.position.line, params.position.character);
    if (inComment(a, off)) return [];
    const region = regionAt(a, off);
    if (region) {
      // inside foreign code, Krasl variables are passed in; the client adds the embedded
      // language's own completions (request forwarding)
      const items = visibleSymbols(a, region.tokStart).filter((s) => s.kind !== 'class' || region.lang === 'js' || region.lang === 'ts').map((s) => ({ ...symbolItem(a, s, '~'), detail: `(krasl) ${s.detail}` }));
      for (const p of region.fn?.params ?? []) items.push({ label: p, kind: CompletionItemKind.Variable, detail: '(krasl parameter)', sortText: '~' + p, documentation: { kind: MarkupKind.Markdown, value: '' } });
      return items;
    }
    if (inString(a, off)) return [];

    const w = wordAt(a, off);
    const wordStart = w && w.start < off ? w.start : off;
    const obj = memberObject(a, wordStart);
    if (obj !== null) {
      const m = obj ? membersOf(a, doc.uri, obj, off) : null;
      if (!m) return [];
      return m.members.map((s) => symbolItem(m.analysis, s, '0'));
    }

    const items: CompletionItem[] = [];
    const lineText = a.src.slice(a.lineStarts[params.position.line], off);
    if (/^\s*use\s+\w*$/.test(lineText)) {
      for (const tag of ['py', 'r', 'lua', 'js', 'ts']) items.push({ label: tag, kind: CompletionItemKind.Keyword, detail: `use ${LANGUAGE_TAGS[tag]} module`, sortText: '0' + tag });
      return items;
    }
    const seen = new Set<string>();
    for (const s of visibleSymbols(a, off)) {
      if (w && s.start === w.start) continue; // the name being typed
      seen.add(s.name);
      items.push(symbolItem(a, s, s.kind === 'parameter' ? '0' : '1'));
    }
    for (const [name, b] of BUILTINS) {
      if (seen.has(name)) continue;
      items.push({
        label: name,
        kind: b.value ? CompletionItemKind.Constant : CompletionItemKind.Function,
        detail: b.sig,
        documentation: { kind: MarkupKind.Markdown, value: b.doc },
        sortText: '2' + name,
      });
    }
    for (const kw of KEYWORDS) {
      if (seen.has(kw)) continue;
      items.push({ label: kw, kind: CompletionItemKind.Keyword, documentation: KEYWORD_DOCS[kw] ? { kind: MarkupKind.Markdown, value: KEYWORD_DOCS[kw] } : undefined, sortText: '3' + kw });
    }
    for (const tag of Object.keys(LANGUAGE_TAGS)) {
      if (seen.has(tag)) continue;
      items.push({ label: tag, kind: CompletionItemKind.Keyword, detail: `${LANGUAGE_TAGS[tag]} (language tag)`, documentation: { kind: MarkupKind.Markdown, value: languageTagDoc(tag) }, sortText: '4' + tag });
    }
    if (settings.completion.snippets) {
      for (const [label, body, detail] of SNIPPETS) {
        items.push({ label, kind: CompletionItemKind.Snippet, insertText: body, insertTextFormat: InsertTextFormat.Snippet, detail, sortText: '5' + label });
      }
    }
    return items;
  } catch (e) {
    connection.console.error(`krasl: completion failed: ${(e as Error).stack ?? e}`);
    return [];
  }
});

// ------------------------------------------------------------------ hover

connection.onHover((params): Hover | null => {
  const doc = documents.get(params.textDocument.uri);
  if (!doc) return null;
  try {
    const a = analysisFor(doc);
    const off = offsetAt(a, params.position.line, params.position.character);
    if (inComment(a, off) || inString(a, off)) return null;
    const w = wordAt(a, off);
    if (!w) return null;
    const r = range(a, w.start, w.end);
    const md = (value: string): Hover => ({ contents: { kind: MarkupKind.Markdown, value }, range: r });

    const obj = memberObject(a, w.start);
    if (obj !== null) {
      const m = obj ? membersOf(a, doc.uri, obj, off) : null;
      const s = m?.members.find((x) => x.name === w.word);
      return s && m ? md(symMarkdown(m.analysis, s, m.file ? ` of ${path.basename(m.file)}` : '')) : null;
    }
    const region = regionAt(a, off);
    const sym = resolve(a, w.word, region ? region.tokStart : off);
    if (sym) {
      const target = followImport(doc.uri, sym);
      if (target) return md(symMarkdown(target.analysis, target.sym, ` of ${path.basename(target.file)}`) + '\n\n```krasl\n' + sym.detail + '\n```');
      return md(symMarkdown(a, sym));
    }
    if (region) return null;
    const next = a.src.slice(w.end, w.end + 2);
    if (LANGUAGE_TAGS[w.word] && /^(>|`|\s*\{)/.test(next)) return md(languageTagDoc(w.word));
    const b = BUILTINS.get(w.word);
    if (b) return md(builtinMarkdown(b));
    if (KEYWORD_DOCS[w.word]) return md(`**${w.word}** — ${KEYWORD_DOCS[w.word]}`);
    return null;
  } catch (e) {
    connection.console.error(`krasl: hover failed: ${(e as Error).stack ?? e}`);
    return null;
  }
});

// ------------------------------------------------------------------ definition

connection.onDefinition((params): Location | Location[] | null => {
  const doc = documents.get(params.textDocument.uri);
  if (!doc) return null;
  try {
    const a = analysisFor(doc);
    const off = offsetAt(a, params.position.line, params.position.character);
    if (inComment(a, off)) return null;
    // `use "./other"`: jump to the file
    const useSym = a.symbols.find((s) => s.use && s.use.specStart <= off && off <= s.use.specEnd);
    if (useSym && useSym.use) {
      const file = resolveUseFile(doc.uri, useSym.use.lang, useSym.use.spec);
      if (file) return { uri: pathToFileURL(file).toString(), range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } } };
    }
    if (inString(a, off)) return null;
    const w = wordAt(a, off);
    if (!w) return null;
    const obj = memberObject(a, w.start);
    if (obj !== null) {
      const m = obj ? membersOf(a, doc.uri, obj, off) : null;
      const s = m?.members.find((x) => x.name === w.word);
      if (!s || !m) return null;
      return { uri: m.file ? pathToFileURL(m.file).toString() : doc.uri, range: range(m.analysis, s.start, s.end) };
    }
    const region = regionAt(a, off);
    const sym = resolve(a, w.word, region ? region.tokStart : off);
    if (!sym) return null;
    const target = followImport(doc.uri, sym);
    if (target) return { uri: pathToFileURL(target.file).toString(), range: range(target.analysis, target.sym.start, target.sym.end) };
    return { uri: doc.uri, range: range(a, sym.start, sym.end) };
  } catch (e) {
    connection.console.error(`krasl: definition failed: ${(e as Error).stack ?? e}`);
    return null;
  }
});

// ------------------------------------------------------------------ document symbols

function toDocumentSymbol(a: Analysis, s: Sym): DocumentSymbol {
  const selection = range(a, s.start, s.end);
  const declStart = Math.min(s.declStart, s.start);
  const declEnd = Math.max(s.declEnd, s.end);
  const children: DocumentSymbol[] = [];
  for (const c of s.children) children.push(toDocumentSymbol(a, c));
  if (s.body) children.push(...outline(a, s.body, false));
  children.sort((x, y) => x.range.start.line - y.range.start.line || x.range.start.character - y.range.start.character);
  return {
    name: s.name,
    detail: s.kind === 'function' || s.kind === 'method' ? s.detail.replace(/^.*?\(/, '(') : undefined,
    kind: SYMBOL_KIND[s.kind],
    range: range(a, declStart, declEnd),
    selectionRange: selection,
    children,
  };
}

/** Declarations in a scope: everything at the top level, functions and classes when nested. */
function outline(a: Analysis, scope: Analysis['root'], top: boolean): DocumentSymbol[] {
  const out: DocumentSymbol[] = [];
  for (const s of scope.symbols) {
    if (s.kind === 'parameter') continue;
    if (!top && s.kind !== 'function' && s.kind !== 'class') continue;
    out.push(toDocumentSymbol(a, s));
  }
  for (const c of scope.children) if (!c.owner) out.push(...outline(a, c, false));
  return out;
}

connection.onDocumentSymbol((params) => {
  const doc = documents.get(params.textDocument.uri);
  if (!doc) return [];
  try {
    const a = analysisFor(doc);
    return outline(a, a.root, true).sort((x, y) => x.range.start.line - y.range.start.line);
  } catch (e) {
    connection.console.error(`krasl: documentSymbol failed: ${(e as Error).stack ?? e}`);
    return [];
  }
});

// ------------------------------------------------------------------ signature help

function signature(label: string, paramLabels: string[], doc?: string): SignatureInformation {
  const parameters: ParameterInformation[] = [];
  let from = label.indexOf('(') + 1;
  for (const p of paramLabels) {
    const at = label.indexOf(p, from);
    if (at < 0) { parameters.push({ label: p }); continue; }
    parameters.push({ label: [at, at + p.length] });
    from = at + p.length;
  }
  return { label, parameters, documentation: doc ? { kind: MarkupKind.Markdown, value: doc } : undefined };
}

function splitParams(sig: string): string[] {
  const inner = sig.slice(sig.indexOf('(') + 1, sig.lastIndexOf(')'));
  const out: string[] = [];
  let depth = 0, cur = '', quote = '';
  for (const c of inner) {
    if (quote) { cur += c; if (c === quote) quote = ''; continue; }
    if (c === '"' || c === "'") { quote = c; cur += c; continue; }
    if ('([{'.includes(c)) depth++;
    if (')]}'.includes(c)) depth--;
    if (c === ',' && depth === 0) { out.push(cur.trim()); cur = ''; continue; }
    cur += c;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

connection.onSignatureHelp((params): SignatureHelp | null => {
  const doc = documents.get(params.textDocument.uri);
  if (!doc) return null;
  try {
    const a = analysisFor(doc);
    const off = offsetAt(a, params.position.line, params.position.character);
    if (regionAt(a, off) || inComment(a, off) || inString(a, off)) return null;
    const call = callContext(a, off);
    if (!call) return null;
    let sig: SignatureInformation | null = null;
    let names: string[] = [];
    let sym: Sym | undefined;
    let symAnalysis = a;
    if (call.object !== undefined) {
      const m = membersOf(a, doc.uri, call.object, call.openOffset);
      sym = m?.members.find((s) => s.name === call.callee);
      if (m) symAnalysis = m.analysis;
    } else {
      sym = resolve(a, call.callee, call.openOffset);
      if (sym) { const t = followImport(doc.uri, sym); if (t) { sym = t.sym; symAnalysis = t.analysis; } }
      if (sym && sym.kind === 'class') {
        const init = classMembers(symAnalysis, sym).find((m) => m.name === 'init');
        const ps = init?.params ?? [];
        sig = signature(`${sym.name}(${ps.map((p) => p.label).join(', ')})`, ps.map((p) => p.label), `*class* ${sym.name}`);
        names = ps.map((p) => p.name.replace(/^\.\.\./, ''));
      }
    }
    if (!sig && sym && sym.params) {
      sig = signature(`${sym.name}(${sym.params.map((p) => p.label).join(', ')})`, sym.params.map((p) => p.label), `*${KIND_LABEL[sym.kind]}* — line ${lineOf(symAnalysis, sym)}`);
      names = sym.params.map((p) => p.name);
    }
    if (!sig && !sym && call.object === undefined) {
      const b = BUILTINS.get(call.callee);
      if (b && !b.value) {
        const ps = splitParams(b.sig);
        sig = signature(b.sig, ps, b.doc);
        names = ps.map((p) => p.replace(/^\.\.\./, '').replace(/[=\s].*$/, ''));
      }
    }
    if (!sig) return null;
    const count = sig.parameters?.length ?? 0;
    let active = call.activeParameter;
    if (call.namedArg) {
      const k = names.indexOf(call.namedArg);
      if (k >= 0) active = k;
    }
    const restAt = (sig.parameters ?? []).findIndex((p) => (typeof p.label === 'string' ? p.label : sig!.label.slice(p.label[0], p.label[1])).startsWith('...'));
    if (restAt >= 0 && active > restAt && !call.namedArg) active = restAt;
    if (count > 0) active = Math.min(active, count - 1);
    return { signatures: [sig], activeSignature: 0, activeParameter: active };
  } catch (e) {
    connection.console.error(`krasl: signatureHelp failed: ${(e as Error).stack ?? e}`);
    return null;
  }
});

// ------------------------------------------------------------------ embedded code (request forwarding)

connection.onRequest(EmbeddedDocumentRequest, (params: EmbeddedDocumentParams): EmbeddedDocument | null => {
  const doc = documents.get(params.textDocument.uri);
  if (!doc) return null;
  try {
    return buildEmbeddedDocument(analysisFor(doc), params.position.line, params.position.character);
  } catch (e) {
    connection.console.error(`krasl: embeddedDocument failed: ${(e as Error).stack ?? e}`);
    return null;
  }
});

process.on('uncaughtException', (e) => { connection.console.error(`krasl: uncaught: ${e.stack ?? e}`); });
process.on('unhandledRejection', (e) => { connection.console.error(`krasl: unhandled rejection: ${String(e)}`); });

documents.listen(connection);
connection.listen();
