import { createVitePlugin } from 'unplugin';
import { unpluginFactory } from './index.js';

/** Krasl plugin for Vite. */
export default createVitePlugin(unpluginFactory);
