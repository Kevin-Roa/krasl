import { createRspackPlugin } from 'unplugin';
import { unpluginFactory } from './index.js';

/** Krasl plugin for Rspack. */
export default createRspackPlugin(unpluginFactory);
