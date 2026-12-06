// `import '@krasl/krasl/register'` (or `node --import @krasl/krasl/register app.js`) enables importing
// .krasl files directly from JavaScript / TypeScript.
import * as mod from 'node:module';
import { MessageChannel } from 'node:worker_threads';
import * as hooks from './loader.js';
import { onSetConfig } from './config/state.js';

let registered = false;
export function register() {
  if (registered) return;
  registered = true;
  if (typeof mod.registerHooks === 'function') {
    mod.registerHooks({ resolve: hooks.resolve, load: hooks.loadSync });
  } else {
    // Node < 22.15 (no registerHooks): the hooks run on their own thread with their own config
    // state, so mirror every setConfig() (e.g. the CLI's --config / --no-config) over to it.
    const { port1, port2 } = new MessageChannel();
    port1.unref();
    mod.register(new URL('./loader.js', import.meta.url), { data: { port: port2 }, transferList: [port2] });
    onSetConfig((config, file, programmatic) => {
      try { port1.postMessage({ config, file }); }
      // not cloneable (e.g. a function in a JS config): let the hooks thread load the same file
      catch { port1.postMessage({ file, hasProgrammaticPlugins: programmatic && !!config.languagePlugins?.length }); }
    });
  }
  if (typeof process.setSourceMapsEnabled === 'function') process.setSourceMapsEnabled(true);
}
register();
