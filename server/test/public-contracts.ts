/**
 * Builds the snapshot of the public contracts shared by the server, the PC client and the phone.
 * `public-contracts.test.ts` compares it with `public-contracts.snapshot.json`.
 * After a wanted contract change: `npm run contracts:update --prefix server`.
 */
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { z } from 'zod';

const server = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const repo = resolve(server, '..');
export const SNAPSHOT_PATH = join(server, 'test/public-contracts.snapshot.json');

const HTTP_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
/** Names of the values that HTTP handlers compare with a path or a sub-route. */
const ROUTE_SUBJECTS = new Set(['path', 'pathname', 'route', 'action']);
const ROUTE_LITERAL = /^\/(api|m)(\/|$)/;

/** The contracts that `server/mobile/scripts/sync-contract.mjs` copies to the phone. */
function syncedContracts(): string[] {
  const script = readFileSync(join(server, 'mobile/scripts/sync-contract.mjs'), 'utf8');
  const list = /const files = \[([^\]]*)\]/.exec(script)?.[1];
  if (!list) throw new Error('sync-contract.mjs ne déclare plus `const files = [...]`.');
  return [...list.matchAll(/"([^"]+)"/g)].map(match => match[1]!).sort();
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, sortKeys((value as Record<string, unknown>)[key])]));
  }
  return value;
}

/**
 * A JSON value for an exported runtime value. A Zod schema becomes a reference to its JSON Schema in `schemas`,
 * so a schema exported twice or nested in another one appears once.
 */
function describeValue(value: unknown, schemaIds: ReadonlyMap<z.ZodType, string>): unknown {
  if (value instanceof z.ZodType) return `[zod ${schemaIds.get(value) ?? 'anonymous'}]`;
  if (typeof value === 'function') return `[function ${value.name}/${value.length}]`;
  if (value instanceof RegExp) return `[regexp ${String(value)}]`;
  if (Array.isArray(value)) return value.map(item => describeValue(item, schemaIds));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, describeValue(item, schemaIds)]));
  return value;
}

function describeModule(module: Record<string, unknown>, schemaIds: ReadonlyMap<z.ZodType, string>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(module).map(([name, value]) => [name, describeValue(value, schemaIds)]));
}

/** Every exported schema as JSON Schema. A schema keeps its export name, or `file#name` when two schemas share a name. */
function jsonSchemas(modules: ReadonlyMap<string, Record<string, unknown>>): { schemas: Record<string, unknown>; ids: Map<z.ZodType, string> } {
  const exports = [...modules].flatMap(([file, module]) => Object.entries(module).flatMap(([name, value]) => value instanceof z.ZodType ? [{ file, name, value }] : []));
  const ids = new Map<z.ZodType, string>();
  for (const { file, name, value } of exports) {
    if (ids.has(value)) continue;
    const shared = exports.some(other => other.name === name && other.value !== value);
    ids.set(value, shared ? `${file}#${name}` : name);
  }
  const registry = z.registry<{ id: string }>();
  for (const [schema, id] of ids) registry.add(schema, { id });
  const converted = z.toJSONSchema(registry, { io: 'input', unrepresentable: 'any', uri: id => id }).schemas;
  const schemas = Object.fromEntries(Object.entries(converted).map(([id, { $id: _id, $schema: _schema, ...schema }]) => [id, schema]));
  return { schemas, ids };
}

/** Exported type aliases and interfaces, printed without comments so formatting does not count. */
function exportedTypes(file: ts.SourceFile): Record<string, string> {
  const printer = ts.createPrinter({ removeComments: true, newLine: ts.NewLineKind.LineFeed });
  const types: Record<string, string> = {};
  for (const statement of file.statements) {
    if (!(ts.isTypeAliasDeclaration(statement) || ts.isInterfaceDeclaration(statement))) continue;
    if (!statement.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword)) continue;
    types[statement.name.text] = printer.printNode(ts.EmitHint.Unspecified, statement, file).replace(/\s+/g, ' ');
  }
  return types;
}

/** HTTP handler modules: they import `node:http`, or take a request with a `method` and a `route`. */
function isRouteModule(file: ts.SourceFile): boolean {
  let found = false;
  const visit = (node: ts.Node): void => {
    if (found) return;
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && node.moduleSpecifier.text === 'node:http') found = true;
    else if (ts.isTypeLiteralNode(node)) {
      const names = new Set(node.members.map(member => member.name && ts.isIdentifier(member.name) ? member.name.text : ''));
      if (names.has('method') && names.has('route')) found = true;
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

function unwrap(node: ts.Expression): ts.Expression {
  return ts.isParenthesizedExpression(node) ? unwrap(node.expression) : node;
}

function terminalName(node: ts.Expression): string | null {
  const inner = unwrap(node);
  if (ts.isIdentifier(inner)) return inner.text;
  if (ts.isPropertyAccessExpression(inner)) return inner.name.text;
  return null;
}

function isEquality(kind: ts.SyntaxKind): boolean {
  return kind === ts.SyntaxKind.EqualsEqualsEqualsToken || kind === ts.SyntaxKind.ExclamationEqualsEqualsToken;
}

/** Collects the HTTP routes that the handler code tests, with the methods that guard each test. */
function routes(program: ts.Program, files: readonly ts.SourceFile[]): string[] {
  const checker = program.getTypeChecker();
  const out: string[] = [];
  /** Literals already listed by the route test that reads them. */
  const tested = new Set<ts.Node>();

  const constantText = (node: ts.Expression): string | null => {
    const inner = unwrap(node);
    tested.add(inner);
    if (ts.isStringLiteralLike(inner)) return inner.text;
    if (ts.isTemplateExpression(inner)) return inner.head.text + inner.templateSpans.map(span => `${constantText(span.expression) ?? `\${${span.expression.getText()}}`}${span.literal.text}`).join('');
    const type = checker.getTypeAtLocation(inner);
    return type.isStringLiteral() ? type.value : null;
  };
  const regexText = (node: ts.Expression): string | null => {
    const inner = unwrap(node);
    if (inner.kind === ts.SyntaxKind.RegularExpressionLiteral) return inner.getText();
    if (!ts.isIdentifier(inner)) return null;
    const declaration = checker.getSymbolAtLocation(inner)?.valueDeclaration;
    return declaration && ts.isVariableDeclaration(declaration) && declaration.initializer?.kind === ts.SyntaxKind.RegularExpressionLiteral
      ? declaration.initializer.getText() : null;
  };
  /** `method === 'GET'`, or an `||` of such tests. */
  const methodTest = (node: ts.Expression, equal: boolean): string[] => {
    const inner = unwrap(node);
    if (!ts.isBinaryExpression(inner)) return [];
    if (inner.operatorToken.kind === ts.SyntaxKind.BarBarToken && equal) return [...methodTest(inner.left, true), ...methodTest(inner.right, true)];
    const wanted = equal ? ts.SyntaxKind.EqualsEqualsEqualsToken : ts.SyntaxKind.ExclamationEqualsEqualsToken;
    if (inner.operatorToken.kind !== wanted) return [];
    for (const [subject, literal] of [[inner.left, inner.right], [inner.right, inner.left]] as const) {
      const text = unwrap(literal);
      if (terminalName(subject) === 'method' && ts.isStringLiteralLike(text) && HTTP_METHODS.has(text.text)) return [text.text];
    }
    return [];
  };
  const conjunctionMethods = (node: ts.Expression): string[] => {
    const inner = unwrap(node);
    if (ts.isBinaryExpression(inner) && inner.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) {
      return [...conjunctionMethods(inner.left), ...conjunctionMethods(inner.right)];
    }
    return methodTest(inner, true);
  };
  /** `if (req.method !== 'POST') throw …;` before the statement guards it. */
  const guardMethods = (statement: ts.Statement): string[] => {
    const parent = statement.parent;
    if (!ts.isBlock(parent) && !ts.isSourceFile(parent)) return [];
    const methods: string[] = [];
    for (const sibling of parent.statements) {
      if (sibling === statement) break;
      if (!ts.isIfStatement(sibling) || sibling.elseStatement) continue;
      const then = ts.isBlock(sibling.thenStatement) && sibling.thenStatement.statements.length === 1 ? sibling.thenStatement.statements[0]! : sibling.thenStatement;
      if (ts.isThrowStatement(then) || ts.isReturnStatement(then)) methods.push(...methodTest(sibling.expression, false));
    }
    return methods;
  };
  const methodsFor = (test: ts.Node): string => {
    const methods: string[] = [];
    let child: ts.Node = test;
    for (let node = test.parent; node && !ts.isFunctionLike(node); child = node, node = node.parent) {
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) {
        methods.push(...conjunctionMethods(child === node.left ? node.right : node.left));
      } else if (ts.isIfStatement(node) && child === node.thenStatement) {
        methods.push(...conjunctionMethods(node.expression));
      } else if (ts.isConditionalExpression(node) && child === node.whenTrue) {
        methods.push(...conjunctionMethods(node.condition));
      }
      if (ts.isStatement(node)) methods.push(...guardMethods(node));
    }
    return methods.length ? [...new Set(methods)].sort().join('|') : '*';
  };

  for (const file of files) {
    const visit = (node: ts.Node): void => {
      if (ts.isBinaryExpression(node) && isEquality(node.operatorToken.kind)) {
        const operator = node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken ? '==' : '!=';
        for (const [subject, other] of [[node.left, node.right], [node.right, node.left]] as const) {
          const text = ROUTE_SUBJECTS.has(terminalName(subject) ?? '') ? constantText(other) : null;
          if (text !== null) out.push(`${methodsFor(node)} ${operator} ${text}`);
        }
      } else if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
        const call = node.expression.name.text;
        const argument = node.arguments[0];
        if (call === 'startsWith' && argument && ROUTE_SUBJECTS.has(terminalName(node.expression.expression) ?? '')) {
          const text = constantText(argument);
          if (text !== null) out.push(`${methodsFor(node)} startsWith ${text}`);
        } else if ((call === 'exec' || call === 'test') && argument && ROUTE_SUBJECTS.has(terminalName(argument) ?? '')) {
          const text = regexText(node.expression.expression);
          if (text !== null) out.push(`${methodsFor(node)} matches ${text}`);
        }
      } else if (ts.isStringLiteralLike(node) && ROUTE_LITERAL.test(node.text) && !tested.has(node)) {
        out.push(`literal ${node.text}`);
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
  }
  return out.sort();
}

async function importModule(path: string): Promise<Record<string, unknown>> {
  return await import(pathToFileURL(path).href) as Record<string, unknown>;
}

export async function buildSnapshot(): Promise<unknown> {
  const sourceDir = join(server, 'src');
  const sources = readdirSync(sourceDir).filter(name => name.endsWith('.ts')).sort().map(name => join(sourceDir, name));
  const program = ts.createProgram(sources, { target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext, strict: true, noEmit: true, skipLibCheck: true });
  const modules = new Map<string, Record<string, unknown>>();
  for (const name of syncedContracts()) modules.set(name, await importModule(join(server, 'dist/src', name.replace(/\.ts$/, '.js'))));
  const { schemas, ids } = jsonSchemas(modules);
  const contracts: Record<string, unknown> = {};
  for (const [name, module] of modules) {
    const source = program.getSourceFile(join(sourceDir, name));
    if (!source) throw new Error(`Contrat introuvable : server/src/${name}`);
    contracts[name] = { types: exportedTypes(source), values: describeModule(module, ids) };
  }
  const protocolLite = describeModule(await importModule(join(repo, 'src/protocol-lite.ts')), ids);
  const routeFiles = sources.map(path => program.getSourceFile(path)!).filter(isRouteModule);
  return sortKeys({ contracts, protocolLite, routes: routes(program, routeFiles), schemas });
}

export function serialize(snapshot: unknown): string {
  return `${JSON.stringify(snapshot, null, 2)}\n`;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url) && process.argv.includes('--write')) {
  writeFileSync(SNAPSHOT_PATH, serialize(await buildSnapshot()));
  console.info(`Instantané des contrats publics écrit : ${SNAPSHOT_PATH}`);
}
