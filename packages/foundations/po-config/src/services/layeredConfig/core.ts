import { parse as parseYaml } from 'yaml';

import type { ConfigPath } from '../../types/configPath';
import { globalPoConfigDirectory, isGlobalPoConfigRoot } from '../config/core';

/** Repository-local po configuration directory, committed to git. */
export const PO_DIR = '.po';

/** Source identity retained for diagnostics and composition fingerprints. */
export interface PoConfigProvenance {
  /** Absolute path of the declaring configuration file. */
  filePath: string;
  /** Directory used to resolve paths authored by that file. */
  baseDirectory: string;
}

/** One `.po` document plus the root its relative paths resolve against. */
export interface PoConfigSource<TDocument> extends PoConfigProvenance {
  /** Absolute path of the file the document was read from. */
  filePath: string;
  /**
   * Where relative paths inside this document point.
   *
   * A repository document resolves against the repository root, so `plugins/x`
   * keeps meaning the same thing it always has. A global document resolves
   * against the global `.po` directory, so it can name plugins and extensions
   * that live beside it in `~/.po` rather than inside whichever
   * repository happens to be open.
   */
  baseDirectory: string;
  /** Raw file contents, for callers that cache parsed results by source text. */
  text: string;
  document: TDocument;
}

/**
 * The global and repository locations of one named `.po` document, lowest
 * precedence first.
 */
export function poConfigCandidates(
  fileName: string,
  repoRoot: string,
  homeDirectory: string,
  environment: Parameters<typeof globalPoConfigDirectory>[1] | undefined,
  path: ConfigPath,
): Array<{ filePath: string; baseDirectory: string }> {
  const globalDirectory = globalPoConfigDirectory(homeDirectory, environment, path);
  const globalCandidate = { filePath: path.join(globalDirectory, fileName), baseDirectory: globalDirectory };
  if (isGlobalPoConfigRoot(path, repoRoot, homeDirectory, environment)) return [globalCandidate];
  return [globalCandidate, { filePath: path.join(repoRoot, PO_DIR, fileName), baseDirectory: repoRoot }];
}

/** Retired file names, keyed by the file that replaced them in the same directory. */
const RETIRED_CONFIG_SIBLING: Readonly<Record<string, string>> = {
  'presets.yaml': 'modes.yaml', // retired-name
};

/** The retired file that would sit beside `filePath`, for a name that replaced one. */
export function retiredConfigSibling(path: ConfigPath, filePath: string): string | undefined {
  const retired = RETIRED_CONFIG_SIBLING[path.basename(filePath)];
  return retired === undefined ? undefined : path.join(path.dirname(filePath), retired);
}

/** The error for a retired file found beside its replacement's location. */
export function retiredConfigError(retiredPath: string): Error {
  return new Error(
    `${retiredPath} was renamed to presets.yaml. Rename the file and its keys ` +
      '(majorMode to preset, defaultMajorMode to defaultPreset). ' + // retired-name
      'If Po already created a presets.yaml next to it, replace that file.',
  );
}

/**
 * Parses one candidate's text into a source, or undefined when the file is
 * absent (`undefined` text) or empty. An empty file parses to null and is
 * treated as an absent one, so a seeded placeholder never has to be deleted to
 * get out of the way.
 */
export function sourceFromText<TDocument>(
  candidate: { filePath: string; baseDirectory: string },
  text: string | undefined,
): PoConfigSource<TDocument> | undefined {
  if (text === undefined) return undefined;
  const document = parseYaml(text) as TDocument | null | undefined;
  if (document === null || document === undefined) return undefined;
  return { ...candidate, text, document };
}

/**
 * Merges same-named records across sources, tagging each entry with the base
 * directory of the document that supplied it.
 *
 * Later sources win outright rather than being deep-merged: a repository that
 * redefines a name is replacing it, and a half-inherited definition whose paths
 * straddle two roots would be impossible to resolve.
 */
export function mergeNamedSources<TDocument, TEntry extends object>(
  sources: ReadonlyArray<PoConfigSource<TDocument>>,
  select: (document: TDocument) => Record<string, TEntry> | undefined,
): Record<string, TEntry & PoConfigProvenance> {
  const merged: Record<string, TEntry & PoConfigProvenance> = {};
  for (const source of sources) {
    for (const [name, entry] of Object.entries(select(source.document) ?? {})) {
      merged[name] = {
        ...entry,
        baseDirectory: source.baseDirectory,
        filePath: source.filePath,
      };
    }
  }
  return merged;
}
