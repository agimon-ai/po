import { getOrThrow, readTextIfExists, type FileSystem } from '@agimon-ai/po-core/platform';

import type { ConfigPath } from '../../types/configPath';
import { globalPoConfigDirectory } from '../config/core';
import {
  poConfigCandidates,
  retiredConfigError,
  retiredConfigSibling,
  sourceFromText,
  type PoConfigSource,
  type PoConfigProvenance,
} from './core';
import {
  ORG_ACTIVATION_FILE,
  orgPluginFileHash,
  parseOrgPluginMemberships,
  projectOrgPluginSources,
} from './orgActivation';

type IoContext = Parameters<FileSystem['readTextFile']>[1];

/** Keep at most the global and repository parses for one workspace consumer.
 * Every caller still reads through its own filesystem and gets its own document. */
export function createWorkspaceSourceReader(): typeof sourceFromText {
  const parsed = new Map<string, PoConfigSource<unknown>>();
  return <T>(candidate: PoConfigProvenance, text: string | undefined) => {
    const { filePath } = candidate;
    const last = parsed.get(filePath);
    if (last && last.text === text) {
      return { ...candidate, text, document: structuredClone(last.document) as T };
    }
    parsed.delete(filePath);
    const source = sourceFromText<T>(candidate, text);
    if (source && source.text.length <= 128 * 1024) {
      if (parsed.size === 2) parsed.clear();
      parsed.set(filePath, structuredClone(source));
    }
    return source;
  };
}

/**
 * Reads one named `.po` document from the global and repository config
 * directories over a FileSystem, lowest precedence first.
 *
 * A missing or empty file contributes nothing, so either location on its own is
 * a complete configuration, and a host with neither (a fresh edge filesystem)
 * reads no sources, as an empty Node home does. Documents are deliberately
 * returned unmerged: merging is by name, and only the caller knows what a name
 * means in its own document, so each one folds the sources itself with the
 * repository last.
 */
export async function readPoConfigSourcesAsync<TDocument>(
  fs: FileSystem,
  fileName: string,
  repoRoot: string,
  context: IoContext,
  homeDirectory: string,
  environment: Parameters<typeof poConfigCandidates>[3] = {},
  path: ConfigPath,
  workspaceSource?: typeof sourceFromText,
): Promise<Array<PoConfigSource<TDocument>>> {
  const sources: Array<PoConfigSource<TDocument>> = [];
  for (const candidate of poConfigCandidates(fileName, repoRoot, homeDirectory, environment, path)) {
    const retired = retiredConfigSibling(path, candidate.filePath);
    if (retired !== undefined && (await readTextIfExists(fs, retired, context)) !== undefined) {
      throw retiredConfigError(retired);
    }
    const parse = workspaceSource ?? sourceFromText;
    const source = parse<TDocument>(candidate, await readTextIfExists(fs, candidate.filePath, context));
    if (source) sources.push(source);
  }
  if (fileName !== 'domains.yaml' && fileName !== 'presets.yaml') return sources;
  const home = globalPoConfigDirectory(homeDirectory, environment, path);
  const file = path.join(home, ORG_ACTIVATION_FILE);
  const members = parseOrgPluginMemberships(await readTextIfExists(fs, file, context), home, path);
  for (const member of members) {
    const walk = async (directory: string): Promise<void> => {
      for (const item of getOrThrow(await fs.listDir(directory, context))) {
        if (item.name === '.po-snapshots' && item.kind === 'directory' && member.kind === 'runtime') continue;
        const target = path.join(directory, item.name);
        if (item.kind === 'directory') await walk(target);
        else if (
          item.kind !== 'file' ||
          member.files[path.relative(member.directory, target).split(path.sep).join('/')] === undefined
        )
          throw new Error('Unexpected organization plugin file.');
      }
    };
    await walk(member.directory);
    for (const [relative, digest] of Object.entries(member.files)) {
      const target = path.join(member.directory, relative);
      if (
        getOrThrow(await fs.canonicalPath(target, context)) !== target ||
        orgPluginFileHash(getOrThrow(await fs.readBinaryFile(target, context))) !== digest
      )
        throw new Error('Organization plugin cache integrity mismatch.');
    }
  }
  return projectOrgPluginSources(path, sources, fileName, file, members);
}

export { PO_DIR, poConfigCandidates, mergeNamedSources, retiredConfigError, retiredConfigSibling } from './core';
export type { PoConfigProvenance, PoConfigSource } from './core';
