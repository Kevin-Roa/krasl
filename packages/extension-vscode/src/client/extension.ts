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
import { EmbeddedDocumentRequest, type EmbeddedDocument, type EmbeddedDocumentParams } from '../shared/protocol';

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
    const uri = vscode.Uri.from({ scheme: SCHEME, path: `/${emb.languageId}/${hash(original.toString())}/${base}${emb.ext}` });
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
          if (h) return new vscode.Hover(h.contents, h.range ? rangeToKrasl(at.emb, h.range) ?? undefined : undefined);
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
  const clientOptions: LanguageClientOptions = {
    documentSelector: [{ language: 'krasl', scheme: 'file' }, { language: 'krasl', scheme: 'untitled' }],
    synchronize: { configurationSection: 'krasl' },
    initializationOptions: {
      diagnostics: config.get('diagnostics'),
      completion: config.get('completion'),
    },
    outputChannelName: 'Krasl Language Server',
    middleware,
  };

  client = new LanguageClient('krasl', 'Krasl Language Server', serverOptions, clientOptions);
  context.subscriptions.push(vscode.commands.registerCommand('krasl.restartServer', async () => {
    if (client) await client.restart();
  }));
  await client.start();
}

export async function deactivate(): Promise<void> {
  if (client) await client.stop();
  client = undefined;
}
