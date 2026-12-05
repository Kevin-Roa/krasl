// Custom requests between the Krasl extension (client) and the language server.

/** `krasl/embeddedDocument`: if a position is inside embedded foreign code, describe it. */
export const EmbeddedDocumentRequest = 'krasl/embeddedDocument';

export interface EmbeddedDocumentParams {
  textDocument: { uri: string };
  position: { line: number; character: number };
}

export interface EmbeddedDocument {
  /** VS Code language id of the embedded code: python, r, lua, javascript, typescript, ... */
  languageId: string;
  /** file extension for the virtual document (`.py`, `.tsx`, ...) */
  ext: string;
  /**
   * All embedded code of that language in the document, concatenated (Python, R and Lua share
   * one namespace per Krasl module, so earlier blocks are context for later ones), dedented,
   * with function bodies wrapped in a function header that declares the Krasl parameters.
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
  /** embedded / imported foreign languages used by the file (py, r, lua, js, ts, jsx, tsx) */
  languages: string[];
  /** number of declarations */
  declarations: number;
  /** .krasl files indexed in the workspace */
  workspaceFiles: number;
}
