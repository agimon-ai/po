import { compileGlobRule, type GlobRule } from '../globMatcher';
import type { IgnoreFiles, IgnoreLayer, IgnoreState } from './type';

export type { IgnoreFiles, IgnoreLayer, IgnoreState } from './type';

export const EMPTY_IGNORE: IgnoreState = { layers: [], insideGit: false };

function parseRules(text: string | undefined): GlobRule[] {
  if (text === undefined) return [];
  return text.split(/\r?\n/u).flatMap((line) => compileGlobRule(line) ?? []);
}

/**
 * Add the ignore files of one directory, as ripgrep reads them. Later layers win, so within a directory
 * `.rgignore` beats `.ignore` beats `.gitignore`, and a deeper directory beats a shallower one.
 */
export function addIgnoreDirectory(
  state: IgnoreState,
  directory: string,
  files: IgnoreFiles,
  hasGit: boolean,
): IgnoreState {
  const layers: IgnoreLayer[] = [
    { base: directory, git: true, rules: parseRules(files.gitignore) },
    { base: directory, git: false, rules: parseRules(files.ignore) },
    { base: directory, git: false, rules: parseRules(files.rgignore) },
  ].filter((layer) => layer.rules.length > 0);
  return { layers: [...state.layers, ...layers], insideGit: state.insideGit || hasGit };
}

/** Whether the rules in force at `path` ignore it. A rule only applies below its own directory. */
export function isIgnored(state: IgnoreState, path: string, isDirectory: boolean): boolean {
  let ignored = false;
  for (const layer of state.layers) {
    if (layer.git && !state.insideGit) continue;
    const prefix = layer.base.endsWith('/') ? layer.base : `${layer.base}/`;
    if (!path.startsWith(prefix)) continue;
    const relative = path.slice(prefix.length);
    for (const rule of layer.rules) {
      if (rule.directoryOnly && !isDirectory) continue;
      if (rule.matches(relative)) ignored = !rule.negated;
    }
  }
  return ignored;
}
