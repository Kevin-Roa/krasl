import type { UnpluginInstance, UnpluginFactory } from 'unplugin';
import type { Options } from './options.js';

export type { Options, FilterPattern } from './options.js';
export declare const unpluginFactory: UnpluginFactory<Options | undefined>;
export declare const unplugin: UnpluginInstance<Options | undefined>;
export default unplugin;
