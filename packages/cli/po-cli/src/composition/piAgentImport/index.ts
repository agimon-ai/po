import { createStandardFileSystem } from '@agimon-ai/po-agent/env';
import {
  globalPoConfigDirectory,
  globalPoConfigPath,
  MODEL_REFERENCE_PATTERN,
  PO_PLANNING_THINKING_LEVELS,
  readPoConfig,
} from '@agimon-ai/po-config/config';
import { writePoConfigValuesAsync } from '@agimon-ai/po-config/configWriter';
import { BACKGROUND_CONTEXT, getOrThrow, type FileSystem } from '@agimon-ai/po-core/platform';

import { cliHost, path } from '../../bin/hostBootstrap';

/**
 * One-time import of what Po used to read from Pi's `~/.pi/agent`.
 *
 * Po owns its default model, thinking level, pins and provider packages in the host
 * `config.yaml` now. This copies them over once, and copies sign-ins only when Po has
 * none. It never writes, renames or deletes anything under `~/.pi`.
 */

const MARKER_FILE = 'pi-import.json';
const MARKER_VERSION = 1;
const CREDENTIAL_FILES = ['auth.json', 'models.json'] as const;
const PACKAGE_FOLDERS = { npm: 'npm:', git: 'git:' } as const;
const PRIVATE_FILE_MODE = 0o600;
const THINKING_LEVELS: ReadonlySet<string> = new Set(PO_PLANNING_THINKING_LEVELS);

export interface PiAgentImportResult {
  readonly status: 'imported' | 'already-imported';
  readonly copied: readonly string[];
  readonly skipped: readonly string[];
}

type JsonRecord = Record<string, unknown>;

type StandardFs = ReturnType<typeof createStandardFileSystem>;

const exists = (fs: StandardFs, file: string) =>
  fs.access(file).then(
    () => true,
    (error: Error & { code?: string }) => {
      if (error.code === 'ENOENT') return false;
      throw error;
    },
  );

/** The parsed object, undefined when the file is missing; throws on malformed JSON so no marker is written. */
async function readJson(fs: StandardFs, file: string): Promise<JsonRecord | undefined> {
  const text = await fs.readFile(file, 'utf8').catch((error: Error & { code?: string }) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (text === undefined) return undefined;
  const value: unknown = JSON.parse(text as string);
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(`${file} is not an object.`);
  return value as JsonRecord;
}

const isEmptyObject = (value: JsonRecord | undefined) => value !== undefined && Object.keys(value).length === 0;
const text = (value: unknown) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined);

export async function importPiAgent(options: {
  files: FileSystem;
  homeDirectory: string;
  poHome: string;
  environment: Readonly<Record<string, string | undefined>>;
  onNotice: (message: string) => void;
}): Promise<PiAgentImportResult> {
  const { files, homeDirectory, poHome, environment, onNotice } = options;
  const fs = createStandardFileSystem(files, BACKGROUND_CONTEXT, {
    resolvePath: (base, target) => path.resolve(base, target),
  });
  const poAgent = path.join(poHome, 'agent');
  const piAgent = path.join(homeDirectory, '.pi', 'agent');
  const marker = path.join(poAgent, MARKER_FILE);
  if (await exists(fs, marker)) return { status: 'already-imported', copied: [], skipped: [] };

  const copied: string[] = [];
  const skipped: string[] = [];
  const [poSettings, piSettings] = await Promise.all([
    readJson(fs, path.join(poAgent, 'settings.json')),
    path.resolve(piAgent) === path.resolve(poAgent) ? undefined : readJson(fs, path.join(piAgent, 'settings.json')),
  ]);
  // Po's own old settings win over Pi's, key by key.
  const pick = (key: string) => poSettings?.[key] ?? piSettings?.[key];

  const { models, providers } = await readPoConfig(
    files,
    globalPoConfigDirectory(homeDirectory, environment, path),
    BACKGROUND_CONTEXT,
    { path, homeDirectory, environment },
  );
  const edits: { keyPath: string[]; value: string | string[] }[] = [];
  const provider = text(pick('defaultProvider'));
  const model = text(pick('defaultModel'));
  if (models?.default === undefined && provider && model) {
    const reference = `${provider}/${model}`;
    if (MODEL_REFERENCE_PATTERN.test(reference)) edits.push({ keyPath: ['models', 'default'], value: reference });
    else skipped.push(`default model ${reference}`);
  }
  const thinking = text(pick('defaultThinkingLevel'));
  if (models?.thinking === undefined && thinking) {
    if (THINKING_LEVELS.has(thinking)) edits.push({ keyPath: ['models', 'thinking'], value: thinking });
    else skipped.push(`thinking level ${thinking}`);
  }
  const enabled = pick('enabledModels');
  if (models?.pinned === undefined && Array.isArray(enabled)) {
    const pinned = enabled.map(text).filter((entry): entry is string => entry !== undefined);
    for (const entry of pinned) if (!MODEL_REFERENCE_PATTERN.test(entry)) skipped.push(`pinned model ${entry}`);
    const valid = pinned.filter((entry) => MODEL_REFERENCE_PATTERN.test(entry));
    if (valid.length > 0) edits.push({ keyPath: ['models', 'pinned'], value: valid });
  }
  const sources = pick('packages');
  const packages: string[] = [];
  if (providers?.packages === undefined && Array.isArray(sources)) {
    for (const entry of sources) {
      // Pi package entries are a string or `{ source }`.
      const source = text(typeof entry === 'object' && entry !== null ? (entry as JsonRecord).source : entry);
      if (source === undefined) continue;
      if (Object.values(PACKAGE_FOLDERS).some((prefix) => source.startsWith(prefix))) {
        packages.push(source);
        continue;
      }
      const local = await importLocalPackage(fs, source, { homeDirectory, poAgent, piAgent });
      if (local === undefined) skipped.push(`local package ${source} (not found)`);
      else {
        packages.push(local.path);
        if (local.copied) copied.push(local.copied);
      }
    }
    if (packages.length > 0) edits.push({ keyPath: ['providers', 'packages'], value: packages });
  }
  if (edits.length > 0) {
    await writePoConfigValuesAsync(
      files,
      globalPoConfigPath(homeDirectory, environment, path),
      edits,
      BACKGROUND_CONTEXT,
      { path, scope: 'host' },
    );
    copied.push(...edits.map((edit) => edit.keyPath.join('.')));
  }

  if (path.resolve(piAgent) !== path.resolve(poAgent) && (await exists(fs, piAgent))) {
    await fs.mkdir(poAgent, { recursive: true, mode: 0o700 });
    for (const name of CREDENTIAL_FILES) {
      const source = path.join(piAgent, name);
      const target = path.join(poAgent, name);
      if (!(await exists(fs, source))) continue;
      const current = await readJson(fs, target).catch(() => ({ unreadable: true }) as JsonRecord);
      if (current !== undefined && !isEmptyObject(current)) {
        skipped.push(name);
        continue;
      }
      if (current !== undefined) await fs.rm(target);
      await fs.copyFile(source, target, fs.constants.COPYFILE_EXCL);
      if (!files.setMode) {
        throw Object.assign(new Error('File mode changes are not supported on this filesystem.'), { code: 'ENOTSUP' });
      }
      getOrThrow(await files.setMode(target, PRIVATE_FILE_MODE, BACKGROUND_CONTEXT));
      copied.push(name);
    }
    for (const [folder, prefix] of Object.entries(PACKAGE_FOLDERS)) {
      const source = path.join(piAgent, folder);
      const target = path.join(poAgent, folder);
      if (
        !packages.some((entry) => entry.startsWith(prefix)) ||
        (await exists(fs, target)) ||
        !(await exists(fs, source))
      )
        continue;
      // ponytail: a local copy, not a reinstall; native modules built for another Node may break. Upgrade path: an Install action.
      await cliHost.compositionFiles.cp(source, target, {
        recursive: true,
        verbatimSymlinks: true,
        errorOnExist: true,
        force: false,
      });
      copied.push(folder);
    }
  }

  await fs.mkdir(poAgent, { recursive: true, mode: 0o700 });
  await fs.writeFile(
    marker,
    `${JSON.stringify({ version: MARKER_VERSION, at: new Date().toISOString(), copied, skipped }, null, 2)}\n`,
    { mode: PRIVATE_FILE_MODE },
  );
  if (copied.length > 0 || skipped.length > 0) {
    onNotice(
      [
        `Imported from ~/.pi/agent: ${copied.length > 0 ? copied.join(', ') : 'nothing'}.`,
        ...(skipped.length > 0 ? [`Skipped: ${skipped.join('; ')}.`] : []),
        'Po now owns these settings; changes in ~/.pi/agent are no longer read. Plain pi may need to sign in again if a provider rotates refresh tokens.',
      ].join(' '),
    );
  }
  return { status: 'imported', copied, skipped };
}

/**
 * A local provider package as an absolute path Po can load without `~/.pi`.
 * Pi resolves relative entries against the agent folder, so Po's folder is tried first, then Pi's.
 * Anything found under `~/.pi/agent` is copied once to the same place under `~/.po/agent`.
 */
async function importLocalPackage(
  fs: StandardFs,
  source: string,
  folders: { homeDirectory: string; poAgent: string; piAgent: string },
): Promise<{ path: string; copied?: string } | undefined> {
  const { homeDirectory, poAgent, piAgent } = folders;
  const expanded = source === '~' || source.startsWith('~/') ? path.join(homeDirectory, source.slice(1)) : source;
  const candidates = path.isAbsolute(expanded)
    ? [expanded]
    : [path.resolve(poAgent, expanded), path.resolve(piAgent, expanded)];
  let found: string | undefined;
  for (const candidate of candidates) {
    if (await exists(fs, candidate)) {
      found = candidate;
      break;
    }
  }
  if (found === undefined) return undefined;
  const relative = path.relative(piAgent, found);
  if (path.resolve(piAgent) === path.resolve(poAgent) || relative.startsWith('..') || path.isAbsolute(relative))
    return { path: found };
  // ponytail: copies the entry's folder (or the folder holding an entry file); imports reaching above it still point at ~/.pi.
  const isFile = (await fs.stat(found)).isFile();
  const folder = isFile ? path.dirname(relative) : relative;
  const target = path.join(poAgent, folder);
  if (!(await exists(fs, target))) {
    await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    await cliHost.compositionFiles.cp(path.join(piAgent, folder), target, {
      recursive: true,
      verbatimSymlinks: true,
      errorOnExist: true,
      force: false,
    });
  }
  return { path: path.join(poAgent, relative), copied: folder };
}
