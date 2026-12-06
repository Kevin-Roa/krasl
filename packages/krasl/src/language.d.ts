export const LANGUAGE_PLUGIN_API_VERSION: 1;

export interface LanguageSource {
  /** Embedded source, with LF line endings and the delimiters removed. */
  readonly source: string;
  readonly file: string;
  /** One-based location of the first character of source in the Krasl file. */
  readonly line: number;
  readonly column: number;
  readonly target: 'node' | 'browser';
  /** Environment running the compiler. Bundlers run in Node even for a browser target. */
  readonly host: 'node' | 'browser';
  readonly jsxImportSource: string;
}

export type LanguageValue = null | boolean | number | bigint | string
  | readonly LanguageValue[] | { readonly [key: string]: LanguageValue };

export type LanguageResult =
  | { kind: 'value'; value: LanguageValue; dependencies?: readonly string[] }
  | {
    kind: 'javascript';
    /** A synchronous function body whose return value becomes the embed's value. */
    body: string;
    /** Namespace imports supplied as local parameters to the body, in order. */
    imports?: readonly { specifier: string; parameter: string }[];
    dependencies?: readonly string[];
    /** One-based source line in the embed for each line of the generated body. */
    sourceLines?: readonly (number | undefined)[];
  }
  | { kind: 'error'; message: string; offset?: number };

export type LanguageTransform = (input: LanguageSource) => LanguageResult;

interface LanguagePluginMetadata {
  readonly id: string;
  readonly apiVersion: typeof LANGUAGE_PLUGIN_API_VERSION;
  readonly aliases?: readonly string[];
  readonly resultType?: 'string';
  /** Optional language mode and virtual filename extension for editor request forwarding. */
  readonly editor?: { readonly languageId: string; readonly extension?: string };
}

export type LanguagePlugin = LanguagePluginMetadata & (
  | { readonly transform: LanguageTransform; readonly load?: never }
  | { readonly load: () => LanguageTransform | Promise<LanguageTransform>; readonly transform?: never }
);

export interface LanguageRegistry {
  get(tag: string): Readonly<LanguagePlugin> | undefined;
  prepared(plugin: Readonly<LanguagePlugin>): LanguageTransform | undefined;
  prepare(plugin: Readonly<LanguagePlugin>): Promise<void>;
}

export function createLanguageRegistry(plugins?: readonly LanguagePlugin[]): LanguageRegistry;
/** @internal Reuse a registry for an immutable array supplied in configuration. */
export function registryFor(plugins: readonly LanguagePlugin[]): LanguageRegistry;
