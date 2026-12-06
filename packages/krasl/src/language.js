import { KEYWORDS, LANG_ALIASES } from './compiler/syntax-names.js';

export const LANGUAGE_PLUGIN_API_VERSION = 1;

/** @typedef {import('./language.js').LanguagePlugin} LanguagePlugin */
/** @typedef {import('./language.js').LanguageTransform} LanguageTransform */

class LanguageRegistry {
  /** @type {Map<string, Readonly<LanguagePlugin>>} */
  #tags = new Map();
  /** @type {WeakMap<Readonly<LanguagePlugin>, Promise<LanguageTransform>>} */
  #loading = new WeakMap();
  /** @type {WeakMap<Readonly<LanguagePlugin>, LanguageTransform>} */
  #transforms = new WeakMap();

  /** @param {readonly LanguagePlugin[]} plugins */
  constructor(plugins) {
    for (const plugin of plugins) {
      if (plugin?.apiVersion !== LANGUAGE_PLUGIN_API_VERSION) {
        throw new TypeError(`krasl: language plugin '${plugin?.id ?? '<unknown>'}' requires an unsupported API version`);
      }
      const { id, aliases = [], transform, load } = plugin;
      if (!Array.isArray(aliases) || (transform !== undefined && typeof transform !== 'function')
        || (load !== undefined && typeof load !== 'function') || (transform === undefined) === (load === undefined)) {
        throw new TypeError(`krasl: language plugin '${id}' must have exactly one transform or loader and an optional aliases array`);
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

  /** @param {string} tag */
  get(tag) { return this.#tags.get(tag); }

  /** @param {Readonly<LanguagePlugin>} plugin */
  prepared(plugin) { return plugin.transform ?? this.#transforms.get(plugin); }

  /** @param {Readonly<LanguagePlugin>} plugin */
  async prepare(plugin) {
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

/** @param {readonly LanguagePlugin[]} plugins */
export function createLanguageRegistry(plugins = []) {
  return new LanguageRegistry(plugins);
}

/** @type {WeakMap<readonly LanguagePlugin[], LanguageRegistry>} */
const registries = new WeakMap();

/** @param {readonly LanguagePlugin[]} plugins */
export function registryFor(plugins) {
  if (!Array.isArray(plugins)) throw new TypeError('krasl: languagePlugins must be an array of descriptors');
  let registry = registries.get(plugins);
  if (!registry) {
    registry = createLanguageRegistry(plugins);
    registries.set(plugins, registry);
  }
  return registry;
}
