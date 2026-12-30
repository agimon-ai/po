import { globalPoConfigDirectory } from '@agimon-ai/po-config/config';
import { readPresetsConfig, resolveLayers } from '@agimon-ai/po-config/presets';
import {
  canonicalContractJson,
  createApiDocuments,
  parseApiContract,
  parseCompiledContracts,
  type ApiContractSelection,
  type ApiDocuments,
  type PoCompiledContracts,
  type PoPackageContract,
} from '@agimon-ai/po-core/apiContracts';
import { BACKGROUND_CONTEXT, getOrThrow, withAbortSignal } from '@agimon-ai/po-core/platform';
import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';

import { cliHost, path, pathToFileURL } from '../../bin/hostBootstrap';
import { resolvePoConfigurationRoot } from '../../composition/repository';
import { rootCompositions } from '../cli/sessionComposition';
import { serverPackageCandidates, type ServerPackageCandidate } from '../server';

const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
/** Imports one built contract module and prints its default export as strict JSON. */
const CONTRACT_PRINTER =
  'try { const m = await import(process.argv[1]); process.stdout.write(JSON.stringify(m.default, (_key, value) => { if (typeof value === "function" || typeof value === "bigint" || typeof value === "undefined" || (typeof value === "number" && !Number.isFinite(value))) throw new Error("Contract contains non-JSON data"); return value; })); } catch (error) { process.stderr.write(error instanceof Error ? `${error.name}: ${error.message}` : String(error)); process.exitCode = 1; }';

async function printContract(built: string): Promise<string> {
  if (!cliHost.execPath) throw new Error('Host executable unavailable.');
  const controller = new AbortController();
  const encoder = new TextEncoder();
  const sizes = { stdout: 0, stderr: 0 };
  const output = { stdout: '', stderr: '' };
  const result = await cliHost.files().exec(
    [cliHost.execPath, '--input-type=module', '-e', CONTRACT_PRINTER, pathToFileURL(built).href],
    {
      timeout: 10,
      onOutput(text, _, { stream }) {
        if (controller.signal.aborted) return;
        sizes[stream] += encoder.encode(text).length;
        if (sizes[stream] > MAX_OUTPUT_BYTES) controller.abort(new Error(stream + ' maxBuffer length exceeded'));
        else output[stream] += text;
      },
    },
    withAbortSignal(controller.signal, BACKGROUND_CONTEXT),
  );
  controller.signal.throwIfAborted();
  if ((!result.ok || result.value.exitCode !== 0) && output.stderr.trim()) throw new Error(output.stderr.trim());
  const { exitCode } = getOrThrow(result);
  if (exitCode !== 0) throw new Error('Contract printer exited with code ' + exitCode);
  return output.stdout;
}

/**
 * Reads each server package's built `poServer.contracts.dist` straight from its installed package.
 *
 * Contracts have their own entry so exporting never imports a server plugin, and each one is
 * imported in a bounded child process so its module graph, timers and errors stay out of here.
 * A package without a readable contract is recorded as a gap rather than failing the export.
 */
async function collectApiContracts(candidates: readonly ServerPackageCandidate[]): Promise<PoCompiledContracts> {
  const fs = cliHost.files();
  const packages: PoPackageContract[] = [];
  for (const { declaration, owners } of candidates) {
    const root = declaration.packageDir;
    const manifest = JSON.parse(
      getOrThrow(await fs.readTextFile(path.join(root, 'package.json'), BACKGROUND_CONTEXT)),
    ) as {
      version?: string;
      poServer?: { contracts?: { entry?: string; dist?: string } };
    };
    const entry: PoPackageContract = {
      packageName: declaration.packageName,
      packageVersion: manifest.version ?? 'unknown',
      scopes: declaration.scopes,
      owners: [...owners],
    };
    packages.push(entry);
    try {
      const contracts = manifest.poServer?.contracts;
      if (!contracts) throw new Error('No poServer.contracts declaration');
      for (const value of [contracts.entry, contracts.dist]) {
        if (typeof value !== 'string' || !value.startsWith('./') || value.includes('..') || /[\\%?#]/u.test(value))
          throw new Error('Contract entry and dist must be contained package-relative files');
      }
      const built = getOrThrow(await fs.canonicalPath(path.join(root, contracts.dist!), BACKGROUND_CONTEXT));
      const relative = path.relative(getOrThrow(await fs.canonicalPath(root, BACKGROUND_CONTEXT)), built);
      if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('Contract entry escapes package');
      entry.contract = parseApiContract(JSON.parse(await printContract(built)));
    } catch (error) {
      entry.problem = (error instanceof Error ? error.message : String(error)).slice(0, 1000);
    }
  }
  const fingerprint = sha256(
    JSON.stringify(packages.map(({ packageName, packageVersion }) => [packageName, packageVersion])),
  );
  return parseCompiledContracts({ version: 1, generation: 'live', fingerprint, packages });
}

/** Reads the installed packages of the global root and the workspace. Export never builds or installs a package. */
export async function exportApiContracts(options: {
  cwd: string;
  homeDirectory: string;
  outputDirectory: string;
  preset?: string;
  environment?: Record<string, string | undefined>;
}): Promise<ApiDocuments['manifest']> {
  const environment = options.environment ?? cliHost.runtime.environment ?? {};
  const globalRoot = globalPoConfigDirectory(options.homeDirectory, undefined, path);
  const workspaceRoot = await resolvePoConfigurationRoot(options.cwd, options.homeDirectory);
  const read = async (root: string) => ({
    compiled: await collectApiContracts(
      await serverPackageCandidates(
        await rootCompositions({ root, homeDirectory: options.homeDirectory, environment }),
      ),
    ),
    config: await readPresetsConfig(cliHost.files(), root, BACKGROUND_CONTEXT, {
      path,
      homeDirectory: options.homeDirectory,
      environment,
    }),
  });
  const global = await read(globalRoot);
  const workspace = globalRoot === workspaceRoot ? global : await read(workspaceRoot);
  const sessionMode = options.preset ?? workspace.config.defaultPreset;
  const selection = (
    source: typeof global,
    scope: ApiContractSelection['scope'],
    preset: string,
  ): ApiContractSelection => ({
    scope,
    preset,
    activeLayers: resolveLayers(source.config, preset),
    compiled: source.compiled,
  });
  // A typo must not silently export an empty session surface.
  if (!Object.hasOwn(workspace.config.preset, sessionMode)) throw new Error(`Unknown preset '${sessionMode}'`);
  const documents = createApiDocuments([
    selection(global, 'host', global.config.defaultPreset),
    selection(workspace, 'workspace', workspace.config.defaultPreset),
    selection(workspace, 'session', sessionMode),
  ]);
  const files = {
    'openapi.json': canonicalContractJson(documents.openapi),
    'asyncapi.json': canonicalContractJson(documents.asyncapi),
  };
  const manifest = {
    ...documents.manifest,
    artifacts: Object.fromEntries(
      Object.entries(files).map(([name, bytes]) => [
        name,
        {
          sha256: sha256(bytes),
        },
      ]),
    ),
  };
  const fs = cliHost.files();
  if (!fs.writeFileWithOptions) throw new Error('Exclusive file creation unavailable.');
  getOrThrow(await fs.createDir(options.outputDirectory, { recursive: true }, BACKGROUND_CONTEXT));
  // Write the manifest last. Consumers verify both checksums before accepting the bundle.
  for (const [name, bytes] of Object.entries({ ...files, 'manifest.json': canonicalContractJson(manifest) })) {
    const target = path.join(options.outputDirectory, name);
    const temporary = `${target}.${crypto.randomUUID()}.tmp`;
    try {
      getOrThrow(await fs.writeFileWithOptions(temporary, bytes, { flag: 'wx' }, BACKGROUND_CONTEXT));
      getOrThrow(await fs.renameFile(temporary, target, BACKGROUND_CONTEXT));
    } finally {
      getOrThrow(await fs.remove(temporary, { force: true }, BACKGROUND_CONTEXT));
    }
  }
  return documents.manifest;
}
