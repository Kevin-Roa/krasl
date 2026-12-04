import { createEsbuildPlugin } from 'unplugin';
import { unpluginFactory } from './index.js';

/** Krasl plugin for Esbuild. */
export default createEsbuildPlugin(unpluginFactory);
