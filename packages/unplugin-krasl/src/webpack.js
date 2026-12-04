import { createWebpackPlugin } from 'unplugin';
import { unpluginFactory } from './index.js';

/** Krasl plugin for Webpack. */
export default createWebpackPlugin(unpluginFactory);
