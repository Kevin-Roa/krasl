import { createRollupPlugin } from 'unplugin';
import { unpluginFactory } from './index.js';

/** Krasl plugin for Rollup. */
export default createRollupPlugin(unpluginFactory);
