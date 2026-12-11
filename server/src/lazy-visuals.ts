import { createRequire } from 'node:module';

type InlineVisuals = typeof import('./inline-visuals.js');

const require = createRequire(import.meta.url);
let visuals: InlineVisuals | undefined;

/**
 * The inline-visual parser and markdown-it load at their first use, after the server has started. `require` serves
 * the sync callers. A TypeScript test loader serves it too, since `inline-visuals.ts` imports only markdown-it.
 */
export const inlineVisuals = (): InlineVisuals => visuals ??= require('./inline-visuals.js') as InlineVisuals;
