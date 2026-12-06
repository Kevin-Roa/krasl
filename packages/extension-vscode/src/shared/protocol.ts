// Custom requests between the Krasl extension (client) and the language server.

/** `krasl/embeddedDocument`: if a position is inside embedded foreign code, describe it. */
export const EmbeddedDocumentRequest = 'krasl/embeddedDocument';
export const WorkspaceTrustNotification = 'krasl/workspaceTrust';

export interface EmbeddedDocumentParams {
  textDocument: { uri: string };
  position: { line: number; character: number };
}

export interface EmbeddedDocument {
  /** VS Code language id of the embedded code: python, r, lua, javascript, typescript, ... */
  languageId: string;
  /** file extension for the virtual document (`.py`, `.tsx`, ...) */
  ext: string;
  /** Plugin fragments use separate virtual documents for each embed. */
  fragment?: number;
  /**
   * All embedded code of that language in the document, concatenated (Python, R and Lua share
   * one namespace per Krasl module, so earlier blocks are context for later ones), dedented,
   * with function bodies wrapped in a function header that declares the Krasl parameters.
   * A plugin embed is sent by itself with its original indentation.
   */
  content: string;
  /** the requested position, in `content` coordinates */
  position: { line: number; character: number };
  /**
   * For each line of `content`: `[documentLine, delta]` with documentCharacter = character + delta,
   * or null for lines that do not exist in the Krasl document (function headers, separators).
   */
  lines: Array<[number, number] | null>;
}

/** `krasl/fileInfo`: facts about a document for the status bar. */
export const FileInfoRequest = 'krasl/fileInfo';

export interface FileInfo {
  /** Embedded or imported languages used by the file, including plugin IDs. */
  languages: string[];
  /** number of declarations */
  declarations: number;
  /** .krasl files indexed in the workspace */
  workspaceFiles: number;
}
