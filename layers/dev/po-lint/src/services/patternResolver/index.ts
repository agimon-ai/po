import { minimatch } from 'minimatch';

import type { IPatternResolver, PatternDefinition, VibeLintPlugin } from '../../types/vibeLint';

export class PatternResolver implements IPatternResolver {
  resolve(filePath: string, plugins: VibeLintPlugin[]): PatternDefinition[] {
    const matched: PatternDefinition[] = [];

    for (const plugin of plugins) {
      if (!plugin.patterns) continue;

      for (const pattern of Object.values(plugin.patterns)) {
        const matches = pattern.includes.some((glob) => minimatch(filePath, glob));
        if (matches) {
          matched.push(pattern);
        }
      }
    }

    return matched;
  }
}
