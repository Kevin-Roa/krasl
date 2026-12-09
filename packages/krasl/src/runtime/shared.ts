// Bridge primitives shared by the runtime core and every language backend. Kept apart from
// remote.js so that a bundle which uses no Python/R does not carry the remote bridge.
export const FOREIGN = Symbol.for('krasl.foreign');

// ---- JS-side handle table (objects referenced from other languages) ----
let nextJsId = 1;
const jsHandles = new Map<number, { obj: unknown; n: number }>(); // id -> {obj, n}
const jsIds = new Map<unknown, number>(); // obj -> id

export function jsRef(obj: unknown) {
  let id = jsIds.get(obj);
  if (id === undefined) {
    id = nextJsId++;
    jsIds.set(obj, id);
    jsHandles.set(id, { obj, n: 1 });
  } else { const handle = jsHandles.get(id); if (handle) handle.n++; }
  return id;
}
export function jsDeref(id: number) {
  const h = jsHandles.get(id);
  if (!h) throw new ReferenceError(`krasl: stale JS object reference #${id}`);
  return h.obj;
}
export function jsRelease(items: ReadonlyArray<readonly [number, number]>) {
  for (const [id, n] of items) {
    const h = jsHandles.get(id);
    if (!h) continue;
    h.n -= n;
    if (h.n <= 0) { jsHandles.delete(id); jsIds.delete(h.obj); }
  }
}

export class KraslForeignError extends Error {
  declare name: string;
  lang: string;
  type: string;
  foreignMessage: string;
  traceback: string | null;
  foreignRef: { $r: number } | null;
  declare foreignObject?: unknown;
  declare stack: string | undefined;

  constructor(lang: string, info: ForeignErrorInfo) {
    const msg = info.msg ?? info.message ?? String(info);
    super(`${info.type || 'Error'}: ${msg}`);
    this.name = `${LANGUAGE_NAMES[lang] || lang}Error`;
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
export function setOwn<T extends object>(o: T, k: PropertyKey, v: unknown): T {
  if (k === '__proto__') Object.defineProperty(o, k, { value: v, enumerable: true, writable: true, configurable: true });
  else (o as Record<PropertyKey, unknown>)[k] = v;
  return o;
}

const LANGUAGE_NAMES: Partial<Record<string, string>> = { py: 'Python', r: 'R', lua: 'Lua' };

export interface ForeignErrorInfo {
  type?: string;
  msg?: string;
  message?: string;
  tb?: string | null;
  ref?: { $r: number } | null;
  pyref?: number;
  stack?: string;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function errorCode(error: unknown): string | undefined {
  return error && typeof error === 'object' && 'code' in error && typeof error.code === 'string' ? error.code : undefined;
}
