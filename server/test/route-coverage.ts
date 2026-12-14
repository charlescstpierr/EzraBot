/**
 * Keeps the route table of `public-routes.ts` complete. It reads `server/src` with the TypeScript parser and finds the
 * paths written there that start with `/api`, `/m` or `/events`:
 * - a string literal, or a template without substitution;
 * - a template with substitutions, where each substitution is a variable part (`` `/api/a/${id}/b` `` gives `/api/a/:/b`);
 * - a `+` chain that starts with a literal, where each operand that is not a literal is a variable part;
 * - a regex literal, with each alternative of its groups.
 * Each path must be a segment prefix of a probed route. A fixed segment matches only the same fixed segment of the table.
 * A variable segment matches any segment.
 *
 * Not seen: a path that starts with a constant or a variable (`${BROWSER_SESSIONS_PATH}/x`), and a sub-route that a
 * delegated handler compares after it cut the prefix (`route === 'view'` in agent-http.ts, browser-session-http.ts and
 * tool-desk.ts, the skill actions of http.ts). A sub-route added there is not reported. A sub-route removed or renamed
 * there changes the answers of the probe.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { PROBED_ROUTES } from './public-routes.js';

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const ROUTE_SHAPE = /^\/(api|m|events)(\/|$)/;
const VARIABLE = ':';

/** Route-shaped paths of `server/src` that name no route. Each entry gives the file, the path as reported and the reason. */
const NOT_ROUTES: readonly { file: string; path: string; reason: string }[] = [];

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return entry.name.endsWith('.ts') ? [path] : [];
  });
}

/** The segments of a path, without its query and its last `/`. A segment with a variable part is `:`. */
function segments(path: string): string[] {
  const parts = path.replace(/\?.*$/, '').split('/').map(part => part.includes(VARIABLE) ? VARIABLE : part);
  if (parts.length > 2 && parts.at(-1) === '') parts.pop();
  return parts;
}

/** `:name` in the table is a sample, so only a variable segment of the source matches it. */
function matches(source: string, probed: string): boolean {
  return source === VARIABLE || (!probed.startsWith(VARIABLE) && source === probed);
}

const probed = PROBED_ROUTES.map(segments);

function covered(path: string): boolean {
  const wanted = segments(path);
  return probed.some(route => wanted.length <= route.length && wanted.every((segment, i) => matches(segment, route[i]!)));
}

/** The end of the character class that starts at `start`. */
function classEnd(source: string, start: number): number {
  let i = start + 1;
  if (source[i] === '^') i++;
  if (source[i] === ']') i++;
  while (i < source.length && source[i] !== ']') i += source[i] === '\\' ? 2 : 1;
  return i;
}

/**
 * The strings a regex body accepts, with `:` for each part that is not fixed text: a class, `.`, `\d`, a repeated
 * part. A group `( )`, `(?: )` or `(?<name> )` gives each of its alternatives; a lookaround gives nothing; `?` adds the
 * empty string.
 */
function expand(source: string): string[] {
  let i = 0;
  const alternatives = (): string[] => {
    const branches: string[] = [];
    let current = [''];
    while (i < source.length && source[i] !== ')') {
      const char = source[i]!;
      if (char === '|') {
        branches.push(...current);
        current = [''];
        i++;
        continue;
      }
      let atom: string[];
      if (char === '(') {
        i++;
        const lookaround = /^\?(=|!|<=|<!)/.exec(source.slice(i))?.[0];
        const marker = lookaround ?? /^\?(:|<[A-Za-z_]\w*>)/.exec(source.slice(i))?.[0] ?? '';
        i += marker.length;
        const inner = alternatives();
        i++;
        atom = lookaround ? [''] : inner;
      } else if (char === '[') {
        i = classEnd(source, i) + 1;
        atom = [VARIABLE];
      } else if (char === '\\') {
        atom = [/[/.\-_]/.test(source[i + 1] ?? '') ? source[i + 1]! : VARIABLE];
        i += 2;
      } else {
        atom = [char === '.' ? VARIABLE : char];
        i++;
      }
      const quantifier = /^(\{\d*(,\d*)?\}|[*+?])\??/.exec(source.slice(i))?.[0];
      if (quantifier) {
        i += quantifier.length;
        atom = quantifier.startsWith('?') ? [...atom, ''] : [VARIABLE];
      }
      current = current.flatMap(prefix => atom.map(part => prefix + part));
    }
    return [...branches, ...current];
  };
  return alternatives();
}

/** The route paths a regex literal accepts. Empty when it does not start with a route path. */
function regexPaths(literal: string): string[] {
  const body = literal.slice(1, literal.lastIndexOf('/')).replace(/^\^/, '').replace(/\$$/, '');
  return expand(body).filter(path => ROUTE_SHAPE.test(path));
}

/** The operands of a `+` chain, from left to right. */
function operands(node: ts.Expression): ts.Expression[] {
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) return [...operands(node.left), ...operands(node.right)];
  return ts.isParenthesizedExpression(node) ? operands(node.expression) : [node];
}

/** The path a node writes, with `:` for each variable part, and the child nodes that still need a visit. */
function pathOf(node: ts.Node, file: ts.SourceFile): { paths: string[]; children: readonly ts.Node[] } | null {
  if (ts.isStringLiteralLike(node)) return { paths: [node.text], children: [] };
  if (node.kind === ts.SyntaxKind.RegularExpressionLiteral) return { paths: regexPaths(node.getText(file)), children: [] };
  if (ts.isTemplateExpression(node)) {
    const path = node.head.text + node.templateSpans.map(span => VARIABLE + span.literal.text).join('');
    return { paths: [path], children: node.templateSpans.map(span => span.expression) };
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const parts = operands(node);
    if (!ts.isStringLiteralLike(parts[0]!)) return null;
    const path = parts.map(part => ts.isStringLiteralLike(part) ? part.text : VARIABLE).join('');
    return { paths: [path], children: parts.filter(part => !ts.isStringLiteralLike(part)) };
  }
  return null;
}

/** Route paths of `server/src` that no probed route covers, as `file:line path`. */
export function uncoveredRoutePaths(): string[] {
  const out: string[] = [];
  for (const path of sourceFiles(join(root, 'src')).sort()) {
    const file = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true);
    const name = relative(root, path);
    const visit = (node: ts.Node): void => {
      const found = pathOf(node, file);
      if (!found) return ts.forEachChild(node, visit);
      for (const route of found.paths) {
        if (!ROUTE_SHAPE.test(route) || covered(route) || NOT_ROUTES.some(entry => entry.file === name && entry.path === route)) continue;
        out.push(`${name}:${file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1} ${route}`);
      }
      found.children.forEach(visit);
    };
    visit(file);
  }
  return out;
}
