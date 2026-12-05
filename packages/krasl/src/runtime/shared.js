// Bridge primitives shared by the runtime core and every language backend. Kept apart from
// remote.js so that a bundle which uses no Python/R does not carry the remote bridge.
export const FOREIGN = Symbol.for('krasl.foreign');

// ---- JS-side handle table (objects referenced from other languages) ----
let nextJsId = 1;
const jsHandles = new Map(); // id -> {obj, n}
const jsIds = new Map(); // obj -> id

export function jsRef(obj) {
  let id = jsIds.get(obj);
  if (id === undefined) {
    id = nextJsId++;
    jsIds.set(obj, id);
    jsHandles.set(id, { obj, n: 1 });
  } else jsHandles.get(id).n++;
  return id;
}
export function jsDeref(id) {
  const h = jsHandles.get(id);
  if (!h) throw new ReferenceError(`krasl: stale JS object reference #${id}`);
  return h.obj;
}
export function jsRelease(items) {
  for (const [id, n] of items) {
    const h = jsHandles.get(id);
    if (!h) continue;
    h.n -= n;
    if (h.n <= 0) { jsHandles.delete(id); jsIds.delete(h.obj); }
  }
}

export class KraslForeignError extends Error {
  /**
   * @param {string} lang
   * @param {any} info
   */
  constructor(lang, info) {
    const msg = info.msg ?? info.message ?? String(info);
    super(`${info.type || 'Error'}: ${msg}`);
    this.name = `${{ py: 'Python', r: 'R', lua: 'Lua' }[lang] || lang}Error`;
    this.lang = lang;
    this.type = info.type || 'Error';
    this.foreignMessage = msg;
    this.traceback = info.tb || null;
    this.foreignRef = info.ref || null;
    if (info.tb) this.stack = `${this.name}: ${this.message}\n${info.tb.trimEnd().split('\n').map((l) => '    | ' + l).join('\n')}\n${(this.stack || '').split('\n').slice(1).join('\n')}`;
  }
}

// Assign a property whose key came from foreign data. `o[k] = v` with k === '__proto__' would
// replace the object's prototype instead of creating a key (prototype pollution), so that one key
// is defined as an ordinary own data property.
export function setOwn(o, k, v) {
  if (k === '__proto__') Object.defineProperty(o, k, { value: v, enumerable: true, writable: true, configurable: true });
  else o[k] = v;
  return o;
}
