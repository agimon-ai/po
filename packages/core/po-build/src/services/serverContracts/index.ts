import { execFile } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import type { GeneratedModels } from '../modelCodegen';
import { migrationsManifest } from '../modelCodegen/manifest';
import { dialectDist } from '../modelCodegen/routes';
import type { ServerContractNames } from './type';

const execute = promisify(execFile);

/** How long importing a built server entry may take before the build gives up on it. */
const READ_TIMEOUT_MS = 10_000;
const READ_MAX_BUFFER = 16 * 1024 * 1024;

/** Precedes the JSON, so anything a module prints while it loads cannot be read as the answer. */
const RESULT_MARKER = '\u0000po-server-contracts\u0000';

/**
 * Imports one built server entry and prints the names of the contracts its plugin provides (eagerly
 * or lazily through a root's `publishes`) and injects at each level. It exits once the result is
 * flushed, because a module that leaves a handle
 * open would otherwise keep the child alive until the timeout. A plain contract carries `name` and
 * `description`; an Effect `PoServiceTag` carries them as `po.id` and `po.description`, read first
 * because an Effect tag may itself be a function whose `name` is not the contract id.
 */
const CONTRACTS_PRINTER = [
  'const nameOf = (contract) => contract?.po?.id ?? contract?.name;',
  'const describe = (contract) => contract?.po?.description ?? contract?.description;',
  'const names = (table) => Object.fromEntries(Object.entries(table ?? {})',
  '  .map(([level, contracts]) => [level, contracts.map(nameOf)])',
  '  .filter(([, list]) => list.length > 0));',
  'try {',
  '  const plugin = (await import(process.argv[1])).default ?? {};',
  '  const listed = {};',
  '  for (const table of [plugin.provides, plugin.publishes]) for (const [scope, contracts] of Object.entries(table ?? {})) listed[scope] = [...(listed[scope] ?? []), ...contracts];',
  '  const provides = Object.fromEntries(Object.entries(listed).map(([scope, contracts]) => [scope, contracts.map((contract) => {',
  '    const name = nameOf(contract);',
  '    const description = describe(contract);',
  '    if (typeof description !== "string" || !description.trim()) throw new Error(`${plugin.name ?? process.argv[1]}: provides ${name} (${scope}) requires a nonblank description`);',
  '    return {name, description};',
  '  })]).filter(([, list]) => list.length));',
  '  const { packageName, dialects, manifest } = JSON.parse(process.argv[2]);',
  '  let migrations, migrationData;',
  '  const contributionOf = async (url, expected) => {',
  '    const contributions = (await import(url)).default;',
  '    if (!Array.isArray(contributions) || contributions.length !== 1 || contributions[0].ownerPackage !== packageName) throw new Error("Expected one model owner");',
  '    const [{ prefix, migrations: histories }] = contributions;',
  '    if (typeof prefix !== "string" || !prefix) throw new Error(`Invalid migration prefix: ${prefix}`);',
  '    if (Object.keys(histories).join() !== expected.join() || expected.some((key) => !Array.isArray(histories[key]) || !histories[key].length)) throw new Error(`Invalid migration bundle for ${prefix}`);',
  '    return contributions;',
  '  };',
  '  if (dialects) {',
  '    migrationData = {};',
  '    for (const { dialect, migrations: history, models: declared } of dialects) {',
  '      migrationData[dialect] = await contributionOf(history.url, [dialect]);',
  '      const loaded = (await import(declared.url)).default;',
  '      if (Object.keys(loaded).sort().join() !== manifest.models.map(({ name }) => name).sort().join() || Object.values(loaded).some((model) => model.dialect !== dialect || typeof model.tables !== "function")) throw new Error(`Invalid ${dialect} models`);',
  '      if (migrationData[dialect][0].migrations[dialect].some(({ checksum }, index) => checksum !== manifest.dialects[dialect].checksums[index])) throw new Error(`Built ${dialect} migrations differ from the generated history`);',
  '    }',
  '    migrations = manifest;',
  '  }',
  '  const result = JSON.stringify({ name: plugin.name, published: names(plugin.publishes), contracts: { migrations, migrationData, provides: names(listed), injects: names(plugin.injects), brain: {version: 1, provides} } });',
  `  process.stdout.write(${JSON.stringify(RESULT_MARKER)} + result, () => process.exit(0));`,
  '} catch (error) {',
  '  process.stderr.write(error instanceof Error ? `${error.name}: ${error.message}` : String(error));',
  '  process.exit(1);',
  '}',
].join('\n');

/** The built modules the child imports, each once, to check them and describe them in the manifest. */
function databaseArtifacts(packageDir: string, database: GeneratedModels | undefined) {
  if (!database) return {};
  const built = (dist: string) => ({ dist, url: pathToFileURL(path.join(packageDir, dist)).href });
  const { ownerPackage: packageName } = database.contribution;
  return {
    packageName,
    manifest: migrationsManifest(database),
    dialects: database.dialects.map((dialect) => ({
      dialect,
      models: built(dialectDist('models', dialect)),
      migrations: built(dialectDist('migrations', dialect)),
    })),
  };
}

function problemOf(error: unknown): string {
  const stderr =
    error !== null && typeof error === 'object' && 'stderr' in error && typeof error.stderr === 'string'
      ? error.stderr.trim()
      : '';
  return (stderr || (error instanceof Error ? error.message : String(error))).slice(0, 1000);
}

/**
 * The contract names a built server entry declares, read by importing it in a bounded child process.
 *
 * The plugin is the one source of truth: a contract a root injects may come from another package,
 * and only the loaded value names it exactly. The child keeps the entry's module graph, its timers
 * and its failures out of the build. A failure throws, so a manifest never claims less than the
 * code it describes.
 */
export async function readServerContracts(
  packageDir: string,
  dist: string,
  database?: GeneratedModels,
  cwd = packageDir,
): Promise<ServerContractNames> {
  const built = path.join(packageDir, dist);
  let stdout: string;
  try {
    ({ stdout } = await execute(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        CONTRACTS_PRINTER,
        pathToFileURL(built).href,
        JSON.stringify(databaseArtifacts(packageDir, database)),
      ],
      { cwd, timeout: READ_TIMEOUT_MS, maxBuffer: READ_MAX_BUFFER },
    ));
  } catch (error) {
    throw new Error(`Could not read the service contracts of ${built}: ${problemOf(error)}`, { cause: error });
  }
  const marker = stdout.lastIndexOf(RESULT_MARKER);
  if (marker < 0) throw new Error(`Reading the service contracts of ${built} printed no result.`);
  const { name, published, contracts } = JSON.parse(stdout.slice(marker + RESULT_MARKER.length)) as {
    name?: string;
    published: ServerContractNames['provides'];
    contracts: ServerContractNames;
  };
  // Check actual IDs, including lazy publishes, not filenames. Private services
  // (e.g. help/brain-simulation) are not part of this public namespace.
  const workspace = new Set(contracts.provides.workspace);
  for (const id of contracts.provides.session ?? []) {
    if (!workspace.has(id)) continue;
    // Before migration, workflow published separate workspace and session source views.
    // Only the original pair of lazy publications qualifies, never eager or extra declarations.
    if (
      name === '@agimon-ai/po-workflow' &&
      id === 'po/workflow-definition-sources' &&
      (['workspace', 'session'] as const).every(
        (scope) =>
          published[scope]?.includes(id) && contracts.provides[scope]?.filter((value) => value === id).length === 1,
      )
    )
      continue;
    throw new Error(`${built}: session contract ${id} shadows a public workspace contract`);
  }
  return contracts;
}
