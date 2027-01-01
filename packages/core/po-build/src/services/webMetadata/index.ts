import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import type { ExtensionGraph } from '../../types/extensionGraph';
import { toKebab } from '../identity';
import { resolveTarget } from '../resolveTarget';
import type { SyntaxNode, WebMetadata } from './type';

const execute = promisify(execFile);
const MARKER = '\u0000po-web-metadata\u0000';
const SAFE_IMPORTS = new Set([
  '@agimon-ai/po-core/web',
  '@agimon-ai/po-core/native',
  '@agimon-ai/po-web-components/markdownMediaSlot',
]);
const DEFINE_SOURCES = new Set(['@agimon-ai/po-core/web', '@agimon-ai/po-core/native']);

function node(value: unknown): SyntaxNode | undefined {
  return value !== null && typeof value === 'object' && 'type' in value ? (value as SyntaxNode) : undefined;
}

/** Only direct default helper literals are evidence. A spread never becomes a path-authoritative claim. */
export function literalIdentity(ast: unknown): Record<string, string> | undefined {
  const body = node(ast)?.body;
  if (!Array.isArray(body)) return undefined;
  const declaration = body.map(node).find((item) => item?.type === 'ExportDefaultDeclaration')?.declaration;
  const call = node(declaration);
  if (call?.type !== 'CallExpression' || node(call.callee)?.type !== 'Identifier') return undefined;
  const callee = node(call.callee)?.name;
  const imported = body.map(node).some(
    (item) =>
      item?.type === 'ImportDeclaration' &&
      item.importKind !== 'type' &&
      DEFINE_SOURCES.has(String(node(item.source)?.value)) &&
      Array.isArray(item.specifiers) &&
      item.specifiers.some((raw) => {
        const specifier = node(raw);
        return (
          specifier?.type === 'ImportSpecifier' &&
          specifier.importKind !== 'type' &&
          node(specifier.local)?.name === callee &&
          ['defineFill', 'defineActivityGroup'].includes(String(node(specifier.imported)?.name))
        );
      }),
  );
  if (!imported) return undefined;
  const args = call.arguments;
  const object = Array.isArray(args) ? node(args[0]) : undefined;
  if (object?.type !== 'ObjectExpression' || !Array.isArray(object.properties)) return undefined;
  const result: Record<string, string> = {};
  for (const raw of object.properties) {
    const property = node(raw);
    if (property?.type !== 'Property' || property.computed || (property.kind !== undefined && property.kind !== 'init'))
      return undefined;
    const key = node(property.key);
    const name = key?.name ?? key?.value;
    if (name !== 'id' && name !== 'slot' && name !== 'name' && name !== 'description') continue;
    const value = node(property.value)?.value;
    if (typeof value !== 'string') {
      if (name === 'description') continue;
      return undefined;
    }
    result[name] = value;
  }
  return result;
}

/** Build only slot declarations into a detached data entry, never import a browser or native plugin in Node. */
export async function readWebMetadata(
  packageDir: string,
  graph: ExtensionGraph,
  pluginId: string,
  target: 'web' | 'native' = 'web',
): Promise<WebMetadata> {
  packageDir = path.resolve(packageDir);
  // The caller owns tsdown. Load its installed toolchain only when extracting metadata.
  const { build } = (await import(
    pathToFileURL(createRequire(import.meta.url).resolve('tsdown', { paths: [packageDir, import.meta.dirname] })).href
  )) as typeof import('tsdown');
  const resolution = resolveTarget(graph, target);
  const metadata: WebMetadata = { version: 1, slots: [], fills: [], diagnostics: [] };
  const slots = resolution.contributions.filter(({ entry }) => entry.surface === 'slot');
  const source = [
    ...slots.map(
      ({ entry }, index) => `import slot${index} from ${JSON.stringify(path.join(packageDir, entry.file))};`,
    ),
    `export default [${slots.map(({ entry }, index) => `{value:slot${index},name:${JSON.stringify(`${pluginId}.${toKebab(entry.name)}`)},scope:${JSON.stringify(entry.scope)}}`).join(',')}];`,
  ].join('\n');
  await fs.mkdir(path.join(packageDir, 'dist'), { recursive: true });
  const scratch = await fs.mkdtemp(path.join(packageDir, 'dist/.po-web-metadata-'));
  const output = path.join(scratch, 'extensions/web-metadata.mjs');
  await build({
    cwd: packageDir,
    config: false,
    entry: { 'extensions/web-metadata': '\0po-web-metadata' },
    outDir: scratch,
    clean: false,
    dts: false,
    exports: false,
    platform: 'node',
    format: ['esm'],
    fixedExtension: true,
    unbundle: false,
    sourcemap: false,
    logLevel: 'silent',
    // Only two proven pure public modules may stay external. Everything local is inspected transitively.
    external: (id) => SAFE_IMPORTS.has(id),
    plugins: [
      {
        name: 'po-data-only-metadata',
        resolveId(id, importer) {
          if (id === '\0po-web-metadata') return id;
          if (importer === '\0rolldown/runtime.js') return undefined;
          if (!id.startsWith('.') && !path.isAbsolute(id) && !SAFE_IMPORTS.has(id))
            throw new Error(`${importer ?? packageDir}: data-only slot metadata rejects import ${id}`);
          return undefined;
        },
        load(id) {
          return id === '\0po-web-metadata' ? source : undefined;
        },
        async transform(input, id) {
          if (id !== '\0po-web-metadata') {
            if (id.startsWith('\0')) return undefined;
            const ast = this.parse(input, { lang: id.endsWith('tsx') ? 'tsx' : 'ts' });
            const inspect = (value: unknown): void => {
              if (Array.isArray(value)) {
                value.forEach(inspect);
                return;
              }
              const item = node(value);
              if (!item) return;
              if (item.importKind === 'type' || item.exportKind === 'type') return;
              if (
                item.type === 'ImportDeclaration' &&
                Array.isArray(item.specifiers) &&
                item.specifiers.length > 0 &&
                item.specifiers.every((specifier) => node(specifier)?.importKind === 'type')
              )
                return;
              const imported = node(item.source)?.value;
              if (
                (item.type === 'ImportExpression' && typeof imported !== 'string') ||
                (item.type === 'CallExpression' && node(item.callee)?.name === 'require')
              )
                throw new Error(`${id}: data-only slot metadata rejects dynamic module loading`);
              if (
                typeof imported === 'string' &&
                !imported.startsWith('.') &&
                !path.isAbsolute(imported) &&
                !SAFE_IMPORTS.has(imported)
              )
                throw new Error(`${id}: data-only slot metadata rejects import ${imported}`);
              Object.values(item).forEach(inspect);
            };
            inspect(ast);
            return undefined;
          }
          for (const { entry } of resolution.contributions.filter(
            ({ entry }) => entry.surface === 'fill' || entry.surface === 'activity-group',
          )) {
            const authored = await fs.readFile(path.join(packageDir, entry.file), 'utf8');
            const literal = literalIdentity(this.parse(authored, { lang: entry.file.endsWith('tsx') ? 'tsx' : 'ts' }));
            if (entry.surface === 'activity-group') {
              if (literal)
                metadata.slots.push({
                  name: `activity.${literal.name ?? toKebab(entry.name)}`,
                  scope: entry.scope,
                  parent: 'activity',
                  kind: 'component',
                  ...(literal.description ? { description: literal.description } : {}),
                });
              else
                metadata.diagnostics.push(`${entry.file}: activity-group metadata unavailable (dynamic declaration)`);
              continue;
            }
            metadata.fills.push({
              id: literal?.id ?? toKebab(entry.name),
              slot: literal ? (literal.slot ?? entry.target ?? null) : null,
              scope: entry.scope,
              placement: literal && (literal.slot ?? entry.target) ? 'verified' : 'unverified',
            });
            if (!literal)
              metadata.diagnostics.push(
                `${entry.file}: fill identity unverified (spread or dynamic declaration); path is not placement evidence`,
              );
          }
          return input;
        },
      },
    ],
  }).catch(async (error: unknown) => {
    await fs.rm(scratch, { recursive: true, force: true });
    throw error;
  });
  const printer = `try { const rows = (await import(process.argv[1])).default; const slots = rows.map(({value,name,scope}) => ({name:value.slot ?? name,scope,...(typeof value.description === 'string' ? {description:value.description}:{}),...(typeof value.parent === 'string' ? {parent:value.parent}:{}),kind:typeof value.parse === 'function'?'data':'component'})); process.stdout.write(JSON.parse(process.argv[2])+JSON.stringify(slots),()=>process.exit(0)); } catch(e) { console.error(e); process.exit(1); }`;
  try {
    const { stdout } = await execute(
      process.execPath,
      ['--input-type=module', '-e', printer, pathToFileURL(output).href, JSON.stringify(MARKER)],
      { cwd: packageDir, timeout: 10_000, maxBuffer: 1024 * 1024 },
    );
    const marker = stdout.lastIndexOf(MARKER);
    if (marker < 0) throw new Error('Slot metadata child printed no result');
    metadata.slots.push(...(JSON.parse(stdout.slice(marker + MARKER.length)) as WebMetadata['slots']));
  } finally {
    await fs.rm(scratch, { recursive: true, force: true });
  }
  const byName = new Map(metadata.slots.map((slot) => [slot.name, slot]));
  for (const slot of metadata.slots) {
    const visited = new Set<string>([slot.name]);
    let parent = slot.parent;
    while (parent) {
      if (visited.has(parent)) {
        metadata.diagnostics.push(`${slot.name}: slot parent cycle at ${parent}`);
        break;
      }
      visited.add(parent);
      const declaration = byName.get(parent);
      if (!declaration) {
        metadata.diagnostics.push(
          `${slot.name}: parent ${parent} unavailable locally (may be supplied by host or another package)`,
        );
        break;
      }
      parent = declaration.parent;
    }
  }
  for (const entry of resolution.escapeHatches)
    metadata.diagnostics.push(`${entry.file}: opaque web metadata unavailable`);
  return metadata;
}
