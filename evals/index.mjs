import admission from './cases/admission.mjs';
import approval from './cases/approval.mjs';
import context from './cases/context.mjs';
import continuity from './cases/continuity.mjs';
import skills from './cases/skills.mjs';
import web from './cases/web.mjs';

/** Every case, by category. Each one drives the compiled server modules in `server/dist/src`. */
export const CASES = [...approval, ...web, ...admission, ...context, ...continuity, ...skills];
export const CATEGORIES = [...new Set(CASES.map(evalCase => evalCase.category))];
