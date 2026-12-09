import { KEYWORDS, LANG_ALIASES } from './compiler/syntax-names.js';

export const LANGUAGE_PLUGIN_API_VERSION = 1;

const PLUGIN_SCANS = new Set(['js', 'json', 'yaml', 'toml', 'css', 'scss', 'markup', 'md', 'mdx']);


class Registry implements LanguageRegistry {
  #tags: Map<string, Readonly<LanguagePlugin>> = new Map();
  #loading: WeakMap<Readonly<LanguagePlugin>, Promise<LanguageTransform>> = new WeakMap();
  #transforms: WeakMap<Readonly<LanguagePlugin>, LanguageTransform> = new WeakMap();

  constructor(plugins: readonly LanguagePlugin[]) {
    for (const plugin of plugins) {
      if (plugin?.apiVersion !== LANGUAGE_PLUGIN_API_VERSION) {
        throw new TypeError(`krasl: language plugin '${plugin?.id ?? '<unknown>'}' requires an unsupported API version`);
      }
      const { id, aliases = [], transform, load, syntax } = plugin;
      if (!Array.isArray(aliases) || (transform !== undefined && typeof transform !== 'function')
        || (load !== undefined && typeof load !== 'function') || (transform === undefined) === (load === undefined)) {
        throw new TypeError(`krasl: language plugin '${id}' must have exactly one transform or loader and an optional aliases array`);
      }
      if (syntax !== undefined && (typeof syntax !== 'object' || !syntax || !PLUGIN_SCANS.has(syntax.scan)
        || (syntax.extensions !== undefined && (!Array.isArray(syntax.extensions) || syntax.extensions.some((ext) => typeof ext !== 'string' || !/^\.[A-Za-z0-9.]+$/.test(ext)))))) {
        throw new TypeError(`krasl: language plugin '${id}' has an invalid syntax profile`);
      }
      const descriptor = Object.freeze({ ...plugin, aliases: Object.freeze([...aliases]) });
      for (const tag of [id, ...aliases]) {
        if (typeof tag !== 'string' || !/^[a-z][a-z0-9_]*$/.test(tag)) {
          throw new TypeError(`krasl: invalid language plugin tag '${tag}'`);
        }
        if (Object.hasOwn(LANG_ALIASES, tag) || tag === 'krasl' || KEYWORDS.has(tag) || this.#tags.has(tag)) {
          throw new TypeError(`krasl: duplicate or reserved language plugin tag '${tag}'`);
        }
        this.#tags.set(tag, descriptor);
      }
    }
  }

  get(tag: string) { return this.#tags.get(tag); }

  prepared(plugin: Readonly<LanguagePlugin>) { return plugin.transform ?? this.#transforms.get(plugin); }

  async prepare(plugin: Readonly<LanguagePlugin>) {
    if (this.prepared(plugin)) return;
    const load = plugin.load;
    if (!load) throw new TypeError(`language plugin '${plugin.id}' has no transform to load`);
    let pending = this.#loading.get(plugin);
    if (!pending) {
      pending = Promise.resolve().then(load).then((transform) => {
        if (typeof transform !== 'function') throw new TypeError(`language plugin '${plugin.id}' did not load a transform`);
        this.#transforms.set(plugin, transform);
        return transform;
      }).finally(() => this.#loading.delete(plugin));
      this.#loading.set(plugin, pending);
    }
    await pending;
  }
}

export function createLanguageRegistry(plugins: readonly LanguagePlugin[] = []): LanguageRegistry {
  return new Registry(plugins);
}

const registries: WeakMap<readonly LanguagePlugin[], LanguageRegistry> = new WeakMap();

export function registryFor(plugins: readonly LanguagePlugin[]) {
  if (!Array.isArray(plugins)) throw new TypeError('krasl: languagePlugins must be an array of descriptors');
  let registry = registries.get(plugins);
  if (!registry) {
    registry = createLanguageRegistry(plugins);
    registries.set(plugins, registry);
  }
  return registry;
}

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
  /**
   * How blocks, lines, expressions, and file imports are scanned, and which Krasl bindings
   * an embed may read. Defaults to JavaScript identifier rules and a `.<id>` file extension.
   */
  readonly syntax?: LanguageSyntax;
}

export type PluginScan = 'js' | 'json' | 'yaml' | 'toml' | 'css' | 'scss' | 'markup' | 'md' | 'mdx';

export interface LanguageSyntax {
  /** Lexical profile for brace matching and in-scope names. */
  readonly scan: PluginScan;
  /** File extensions for `use <tag> "./file"` when the path has none. The first is the default. */
  readonly extensions?: readonly string[];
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
