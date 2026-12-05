// `import '@krasl/krasl/register'` (or `node --import @krasl/krasl/register app.js`) enables importing
// .krasl files directly from JavaScript / TypeScript.
import * as mod from 'node:module';
import * as hooks from './loader.js';

let registered = false;
export function register() {
  if (registered) return;
  registered = true;
  if (typeof mod.registerHooks === 'function') {
    mod.registerHooks({ resolve: hooks.resolve, load: hooks.load });
  } else {
    mod.register(new URL('./loader.js', import.meta.url));
  }
  if (typeof process.setSourceMapsEnabled === 'function') process.setSourceMapsEnabled(true);
}
register();
