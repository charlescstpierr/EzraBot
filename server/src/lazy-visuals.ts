import { createRequire } from 'node:module';

type InlineVisuals = typeof import('./inline-visuals.js');

const nodeRequire = createRequire(import.meta.url);
let visuals: InlineVisuals | undefined;

/**
 * The inline-visual parser and markdown-it load at their first use, after the server has started. `createRequire`
 * serves the sync callers on compiled `.js`; when a test runner executes `.ts` sources directly without transforming
 * `createRequire`, fall back to the compiled `dist` sibling.
 */
export const inlineVisuals = (): InlineVisuals => {
  if (visuals) return visuals;
  const target = import.meta.url.endsWith('.ts') ? '../dist/src/inline-visuals.js' : './inline-visuals.js';
  visuals = nodeRequire(target) as InlineVisuals;
  return visuals;
};
