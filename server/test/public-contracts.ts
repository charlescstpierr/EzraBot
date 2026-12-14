/**
 * Builds the snapshot of the public contracts shared by the server, the PC client and the phone: the contract files the
 * phone copies and those the PC imports, `src/protocol-lite.ts`, and the HTTP routes as `public-routes.ts` observes them.
 * `public-contracts.test.ts` compares it with `public-contracts.snapshot.json`.
 * After a wanted contract change: `npm run contracts:update --prefix server`.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { z } from 'zod';
import { probeRoutes } from './public-routes.js';

const server = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const repo = resolve(server, '..');
export const SNAPSHOT_PATH = join(server, 'test/public-contracts.snapshot.json');

/** The contracts that the PC client (`src/`, `desktop/src`) imports from the server, apart from those copied to the phone. */
const PC_CONTRACTS = [
  'browser-session-protocol.ts', 'channel-protocol.ts', 'integrations-config-protocol.ts', 'live-protocol.ts', 'memory-protocol.ts',
  'provider-config-protocol.ts', 'tools-protocol.ts',
];

/** The contracts that `server/mobile/scripts/sync-contract.mjs` copies to the phone. */
function syncedContracts(): string[] {
  const script = readFileSync(join(server, 'mobile/scripts/sync-contract.mjs'), 'utf8');
  const list = /const files = \[([^\]]*)\]/.exec(script)?.[1];
  if (!list) throw new Error('sync-contract.mjs ne déclare plus `const files = [...]`.');
  return [...list.matchAll(/"([^"]+)"/g)].map(match => match[1]!).sort();
}

/** Sorts object keys, and the `required` lists of JSON Schema: the order of the fields in a Zod object is no contract. */
function sortKeys(value: unknown, key?: string): unknown {
  if (Array.isArray(value)) return key === 'required' && value.every(item => typeof item === 'string') ? [...value].sort() : value.map(item => sortKeys(item));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(name => [name, sortKeys((value as Record<string, unknown>)[name], name)]));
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

const printer = ts.createPrinter({ removeComments: true, newLine: ts.NewLineKind.LineFeed });

function printed(node: ts.Node, file: ts.SourceFile): string {
  return printer.printNode(ts.EmitHint.Unspecified, node, file).replace(/\s+/g, ' ');
}

/**
 * Exported type aliases and interfaces, printed without comments so formatting does not count. A named re-export is
 * kept as its statement; `export * from` brings the types of the other file, whose values the module already exports.
 */
function exportedTypes(program: ts.Program, file: ts.SourceFile): Record<string, string> {
  const types: Record<string, string> = {};
  for (const statement of file.statements) {
    if (ts.isExportDeclaration(statement) && statement.moduleSpecifier && ts.isStringLiteral(statement.moduleSpecifier)) {
      if (statement.exportClause) types[`export from ${statement.moduleSpecifier.text}`] = printed(statement, file);
      else Object.assign(types, exportedTypes(program, reExported(program, file, statement.moduleSpecifier.text)));
      continue;
    }
    if (!(ts.isTypeAliasDeclaration(statement) || ts.isInterfaceDeclaration(statement))) continue;
    if (!statement.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword)) continue;
    types[statement.name.text] = printed(statement, file);
  }
  return types;
}

function reExported(program: ts.Program, file: ts.SourceFile, specifier: string): ts.SourceFile {
  const path = join(dirname(file.fileName), specifier.replace(/\.js$/, '.ts'));
  const target = program.getSourceFile(path);
  if (!target) throw new Error(`Réexport introuvable : ${path}`);
  return target;
}

async function importModule(path: string): Promise<Record<string, unknown>> {
  return await import(pathToFileURL(path).href) as Record<string, unknown>;
}

export async function buildSnapshot(): Promise<unknown> {
  const sourceDir = join(server, 'src');
  const names = [...new Set([...syncedContracts(), ...PC_CONTRACTS])].sort();
  const program = ts.createProgram(names.map(name => join(sourceDir, name)), { target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext, strict: true, noEmit: true, skipLibCheck: true });
  const modules = new Map<string, Record<string, unknown>>();
  for (const name of names) modules.set(name, await importModule(join(server, 'dist/src', name.replace(/\.ts$/, '.js'))));
  const { schemas, ids } = jsonSchemas(modules);
  const contracts: Record<string, unknown> = {};
  for (const [name, module] of modules) {
    const source = program.getSourceFile(join(sourceDir, name));
    if (!source) throw new Error(`Contrat introuvable : server/src/${name}`);
    contracts[name] = { types: exportedTypes(program, source), values: describeModule(module, ids) };
  }
  const protocolLite = describeModule(await importModule(join(repo, 'src/protocol-lite.ts')), ids);
  const { routes, phoneCors } = await probeRoutes();
  return sortKeys({ contracts, phoneCors, protocolLite, routes, schemas });
}

export function serialize(snapshot: unknown): string {
  return `${JSON.stringify(snapshot, null, 2)}\n`;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url) && process.argv.includes('--write')) {
  writeFileSync(SNAPSHOT_PATH, serialize(await buildSnapshot()));
  console.info(`Instantané des contrats publics écrit : ${SNAPSHOT_PATH}`);
}
