import type { Path } from 'effect';
import { minimatch } from 'minimatch';

import type { ResolvedConfig } from '../../types/vibeLint';
import { normalizePath } from '../boundaryResolver';
import type { PatternMatch } from './type';

/** Includes both config-defined and plugin-defined patterns, matching upstream PatternService. */
export function getDesignPatterns(path: Path.Path, filePath: string, config: ResolvedConfig): PatternMatch[] {
  const normalized = normalizePath(path, filePath, config.configRoot);
  const matches: PatternMatch[] = [];
  for (const [name, pattern] of Object.entries(config.patterns ?? {})) {
    if (pattern.includes.some((glob) => minimatch(normalized, glob)))
      matches.push({ ...pattern, name, plugin: 'config' });
  }
  for (const plugin of config.plugins) {
    for (const [name, pattern] of Object.entries(plugin.patterns ?? {})) {
      if (pattern.includes.some((glob) => minimatch(normalized, glob)))
        matches.push({ ...pattern, name, plugin: plugin.name });
    }
  }
  return matches;
}
