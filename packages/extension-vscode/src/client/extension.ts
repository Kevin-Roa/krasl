// VS Code client for the Krasl language server.
//
// Besides starting the server, it forwards requests made inside embedded foreign code
// (`py { }`, `ts> ...`, lua`...` and friends) to whatever extension handles that language,
// using virtual documents served under the `krasl-embedded` scheme: the server says which
// code surrounds the cursor, the client mirrors it into a virtual .py/.ts/... document and runs
// VS Code's own completion / hover / signature-help / definition commands on it, then maps the
// results back into the Krasl document.
import * as vscode from 'vscode';
import {
  LanguageClient, TransportKind, type LanguageClientOptions, type ServerOptions, type Middleware,
} from 'vscode-languageclient/node';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { EmbeddedDocumentRequest, type EmbeddedDocument, type EmbeddedDocumentParams, FileInfoRequest, type FileInfo, WorkspaceTrustNotification } from '../shared/protocol';

const SCHEME = 'krasl-embedded';
let client: LanguageClient | undefined;

// ------------------------------------------------------------------ virtual documents

class VirtualDocuments implements vscode.TextDocumentContentProvider {
  private readonly contents = new Map<string, string>();
  private readonly emitter = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this.emitter.event;

  provideTextDocumentContent(uri: vscode.Uri): string {
    return this.contents.get(uri.toString()) ?? '';
  }

  /** Mirror `emb` for `original` and wait until VS Code sees the new content. */
  async sync(original: vscode.Uri, emb: EmbeddedDocument): Promise<vscode.Uri> {
    const base = (original.path.split('/').pop() ?? 'document').replace(/\.[^.]*$/, '');
    const fragment = emb.fragment === undefined ? '' : `/${emb.fragment}`;
    const uri = vscode.Uri.from({ scheme: SCHEME, path: `/${emb.languageId}/${hash(original.toString())}${fragment}/${base}${emb.ext}` });
    const key = uri.toString();
    if (this.contents.get(key) === emb.content) return uri;
    this.contents.set(key, emb.content);
    const open = vscode.workspace.textDocuments.find((d) => d.uri.toString() === key);
    if (open && open.getText() !== emb.content) {
      const updated = new Promise<void>((resolve) => {
        const timer = setTimeout(() => { sub.dispose(); resolve(); }, 500);
        const sub = vscode.workspace.onDidChangeTextDocument((e) => {
          if (e.document.uri.toString() === key && e.document.getText() === emb.content) {
            clearTimeout(timer); sub.dispose(); resolve();
          }
        });
      });
      this.emitter.fire(uri);
      await updated;
    }
    return uri;
  }

  dispose(): void { this.emitter.dispose(); }
}

function hash(s: string): string {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}

// ------------------------------------------------------------------ position mapping

function toKrasl(emb: EmbeddedDocument, p: vscode.Position): vscode.Position | null {
  const m = emb.lines[p.line];
  return m ? new vscode.Position(m[0], Math.max(0, p.character + m[1])) : null;
}

function rangeToKrasl(emb: EmbeddedDocument, r: vscode.Range): vscode.Range | null {
  const s = toKrasl(emb, r.start);
  const e = toKrasl(emb, r.end);
  return s && e ? new vscode.Range(s, e) : null;
}

function mapCompletion(emb: EmbeddedDocument, item: vscode.CompletionItem): vscode.CompletionItem {
  if (item.range) {
    if (item.range instanceof vscode.Range) {
      item.range = rangeToKrasl(emb, item.range) ?? undefined;
    } else {
      const inserting = rangeToKrasl(emb, item.range.inserting);
      const replacing = rangeToKrasl(emb, item.range.replacing);
      item.range = inserting && replacing ? { inserting, replacing } : undefined;
    }
  }
  if (item.textEdit) {
    const r = rangeToKrasl(emb, item.textEdit.range);
    item.textEdit = r ? new vscode.TextEdit(r, item.textEdit.newText) : undefined;
  }
  // auto-import edits and follow-up commands target the virtual document: drop them
  item.additionalTextEdits = undefined;
  if (item.command && !/^editor\.action\.(triggerParameterHints|triggerSuggest)$/.test(item.command.command)) item.command = undefined;
  return item;
}

function forwardingEnabled(document: vscode.TextDocument): boolean {
  return vscode.workspace.getConfiguration('krasl', document.uri).get<boolean>('embedded.forwarding', true);
}

// ------------------------------------------------------------------ activation

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const virtualDocs = new VirtualDocuments();
  context.subscriptions.push(virtualDocs, vscode.workspace.registerTextDocumentContentProvider(SCHEME, virtualDocs));

  async function embeddedAt(document: vscode.TextDocument, position: vscode.Position): Promise<{ emb: EmbeddedDocument; uri: vscode.Uri; pos: vscode.Position } | null> {
    if (!client || !forwardingEnabled(document)) return null;
    try {
      const params: EmbeddedDocumentParams = {
        textDocument: { uri: client.code2ProtocolConverter.asUri(document.uri) },
        position: { line: position.line, character: position.character },
      };
      const emb = await client.sendRequest<EmbeddedDocument | null>(EmbeddedDocumentRequest, params);
      if (!emb) return null;
      const uri = await virtualDocs.sync(document.uri, emb);
      if (emb.fragment !== undefined) {
        const virtual = await vscode.workspace.openTextDocument(uri);
        if (virtual.languageId !== emb.languageId) await vscode.languages.setTextDocumentLanguage(virtual, emb.languageId);
      }
      return { emb, uri, pos: new vscode.Position(emb.position.line, emb.position.character) };
    } catch {
      return null;
    }
  }

  const middleware: Middleware = {
    async provideCompletionItem(document, position, context, token, next) {
      const [own, forwarded] = await Promise.all([
        Promise.resolve(next(document, position, context, token)),
        (async () => {
          const at = await embeddedAt(document, position);
          if (!at) return null;
          const list = await vscode.commands.executeCommand<vscode.CompletionList | undefined>(
            'vscode.executeCompletionItemProvider', at.uri, at.pos, context.triggerCharacter, 20);
          return list ? list.items.map((i) => mapCompletion(at.emb, i)) : [];
        })().catch(() => null),
      ]);
      if (!forwarded) return own;
      const ownItems = Array.isArray(own) ? own : own?.items ?? [];
      return new vscode.CompletionList([...forwarded, ...ownItems], true);
    },

    async provideHover(document, position, token, next) {
      const at = await embeddedAt(document, position);
      if (at) {
        try {
          const hovers = await vscode.commands.executeCommand<vscode.Hover[] | undefined>('vscode.executeHoverProvider', at.uri, at.pos);
          const h = hovers?.find((x) => x.contents.length > 0);
          if (h) {
            const jsx = at.emb.languageId === 'javascriptreact' || at.emb.languageId === 'typescriptreact';
            const untyped = jsx && h.contents.some((content) =>
              /(?:^|[:\n])\s*any\s*(?:$|\n)/.test(typeof content === 'string' ? content : content.value));
            if (untyped) {
              const typed = await next(document, position, token);
              if (typed) return typed;
            }
            return new vscode.Hover(h.contents, h.range ? rangeToKrasl(at.emb, h.range) ?? undefined : undefined);
          }
        } catch { /* fall back to the Krasl server */ }
      }
      return next(document, position, token);
    },

    async provideSignatureHelp(document, position, context, token, next) {
      const at = await embeddedAt(document, position);
      if (at) {
        try {
          const help = await vscode.commands.executeCommand<vscode.SignatureHelp | undefined>(
            'vscode.executeSignatureHelpProvider', at.uri, at.pos, context.triggerCharacter);
          if (help && help.signatures.length) return help;
        } catch { /* fall back */ }
      }
      return next(document, position, context, token);
    },

    async provideDefinition(document, position, token, next) {
      const own = await Promise.resolve(next(document, position, token));
      const at = await embeddedAt(document, position);
      if (!at) return own;
      try {
        const results = await vscode.commands.executeCommand<Array<vscode.Location | vscode.LocationLink> | undefined>(
          'vscode.executeDefinitionProvider', at.uri, at.pos);
        const mapped: vscode.Location[] = [];
        for (const r of results ?? []) {
          const uri = 'targetUri' in r ? r.targetUri : r.uri;
          const range = 'targetUri' in r ? (r.targetSelectionRange ?? r.targetRange) : r.range;
          if (uri.toString() === at.uri.toString()) {
            const k = rangeToKrasl(at.emb, range);
            if (k) mapped.push(new vscode.Location(document.uri, k));
          } else if (uri.scheme !== SCHEME) {
            mapped.push(new vscode.Location(uri, range));
          }
        }
        if (!mapped.length) return own;
        const ownList = own ? (Array.isArray(own) ? own : [own]) : [];
        return [...mapped, ...(ownList as vscode.Location[])];
      } catch {
        return own;
      }
    },
  };

  const serverModule = context.asAbsolutePath('dist/server.js');
  const serverOptions: ServerOptions = {
    run: { module: serverModule, transport: TransportKind.ipc },
    debug: { module: serverModule, transport: TransportKind.ipc, options: { execArgv: ['--nolazy', '--inspect=6009'] } },
  };
  const config = vscode.workspace.getConfiguration('krasl');
  const watcher = vscode.workspace.createFileSystemWatcher('**/*.{krasl,kr}');
  const typesWatcher = vscode.workspace.createFileSystemWatcher('**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs,py,pyi,lua,R,r,json}');
  const pluginWatcher = vscode.workspace.createFileSystemWatcher('**/{krasl.config.js,krasl.config.mjs,krasl.config.cjs,krasl.config.json,package.json}');
  context.subscriptions.push(watcher, pluginWatcher, typesWatcher);
  const clientOptions: LanguageClientOptions = {
    documentSelector: [{ language: 'krasl', scheme: 'file' }, { language: 'krasl', scheme: 'untitled' }],
    synchronize: { configurationSection: 'krasl', fileEvents: [watcher, pluginWatcher, typesWatcher] },
    initializationOptions: {
      diagnostics: config.get('diagnostics'),
      completion: config.get('completion'),
      typeCheck: config.get('typeCheck'),
      inlayHints: config.get('inlayHints'),
      format: config.get('format'),
      codeLens: config.get('codeLens'),
      workspaceTrusted: vscode.workspace.isTrusted,
    },
    outputChannelName: 'Krasl Language Server',
    middleware,
  };

  client = new LanguageClient('krasl', 'Krasl Language Server', serverOptions, clientOptions);
  context.subscriptions.push(
    vscode.commands.registerCommand('krasl.restartServer', async () => { if (client) await client.restart(); }),
    vscode.commands.registerCommand('krasl.runFile', (arg?: string | vscode.Uri) => runFile(arg)),
  );
  setupStatus(context, pluginWatcher);
  context.subscriptions.push(vscode.workspace.onDidGrantWorkspaceTrust(() => {
    if (client?.isRunning()) void client.sendNotification(WorkspaceTrustNotification, true);
  }));
  await client.start();
  if (vscode.workspace.isTrusted) await client.sendNotification(WorkspaceTrustNotification, true);
}

// ------------------------------------------------------------------ run file

/** The Krasl CLI to use for a file: the `krasl.run.command` setting, a local install, or npx. */
function kraslCommand(file: vscode.Uri): string {
  const configured = vscode.workspace.getConfiguration('krasl', file).get<string>('run.command', '').trim();
  if (configured) return configured;
  const win = process.platform === 'win32';
  let dir = path.dirname(file.fsPath);
  for (;;) {
    const bin = path.join(dir, 'node_modules', '.bin', win ? 'krasl.cmd' : 'krasl');
    if (fs.existsSync(bin)) return quoteForShell(bin);
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return 'npx --yes --package @krasl/krasl krasl';
}

function quoteForShell(p: string): string {
  if (!/\s/.test(p)) return p;
  const powershell = /pwsh|powershell/i.test(vscode.env.shell);
  return powershell ? `& "${p}"` : `"${p}"`;
}

async function runFile(arg?: string | vscode.Uri): Promise<void> {
  const uri = typeof arg === 'string' ? vscode.Uri.parse(arg) : arg ?? vscode.window.activeTextEditor?.document.uri;
  if (!uri || uri.scheme !== 'file') {
    void vscode.window.showWarningMessage('Krasl: save the file to disk before running it.');
    return;
  }
  const doc = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri.toString());
  if (doc?.isDirty) await doc.save();
  let terminal = vscode.window.terminals.find((t) => t.name === 'Krasl');
  if (!terminal || terminal.exitStatus) terminal = vscode.window.createTerminal({ name: 'Krasl', cwd: path.dirname(uri.fsPath) });
  terminal.show(true);
  terminal.sendText(`${kraslCommand(uri)} run "${uri.fsPath}"`);
}

// ------------------------------------------------------------------ language status

function setupStatus(context: vscode.ExtensionContext, pluginWatcher: vscode.FileSystemWatcher): void {
  const item = vscode.languages.createLanguageStatusItem('krasl.status', { language: 'krasl' });
  item.name = 'Krasl';
  item.text = 'Krasl';
  item.command = { title: 'Run File', command: 'krasl.runFile' };
  context.subscriptions.push(item);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const update = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(async () => {
      const ed = vscode.window.activeTextEditor;
      if (!client || !ed || ed.document.languageId !== 'krasl') return;
      try {
        const info = await client.sendRequest<FileInfo | null>(FileInfoRequest, { textDocument: { uri: client.code2ProtocolConverter.asUri(ed.document.uri) } });
        if (!info) return;
        item.text = info.languages.length ? `Krasl + ${info.languages.join(', ')}` : 'Krasl';
        item.detail = `${info.declarations} declarations${info.workspaceFiles ? ` · ${info.workspaceFiles} .krasl files indexed` : ''}`;
      } catch { /* server not ready */ }
    }, 300);
  };
  context.subscriptions.push(
    vscode.window.onDidChangeActiveTextEditor(update),
    vscode.workspace.onDidChangeTextDocument((e) => { if (e.document === vscode.window.activeTextEditor?.document) update(); }),
    pluginWatcher.onDidCreate(update),
    pluginWatcher.onDidChange(update),
    pluginWatcher.onDidDelete(update),
    vscode.workspace.onDidGrantWorkspaceTrust(update),
  );
  update();
}

export async function deactivate(): Promise<void> {
  if (client) await client.stop();
  client = undefined;
}
