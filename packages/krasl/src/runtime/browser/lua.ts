import type { RuntimeApi } from '../core.js';
import type { BrowserSettings } from '../browser.js';

// Lua in the browser: wasmoon (Lua 5.4 compiled to WebAssembly), in-process & synchronous.
// Loaded on demand by ../browser.js the first time a module uses Lua.
import { LuaBackend } from '../lua.js';

/** Start the Lua engine. Resolves to the 'lua' backend. */
export async function create(rt: RuntimeApi, config: BrowserSettings) {
  const l = new LuaBackend(rt, { wasmUrl: config.wasmoonWasmUrl });
  await l.init();
  return l;
}
