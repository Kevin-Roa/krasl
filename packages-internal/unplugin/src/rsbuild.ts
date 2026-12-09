import { createRsbuildPlugin } from 'unplugin';
import { unpluginFactory } from './index.js';

/** Krasl plugin for Rsbuild. */
export default createRsbuildPlugin(unpluginFactory);
