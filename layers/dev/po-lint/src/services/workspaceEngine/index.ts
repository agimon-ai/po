import { createWorkspaceSourceReader } from '@agimon-ai/po-config/layeredConfig';
import { Schema } from 'effect';

import { vibeLintConfigSchema } from '../../schemas/vibeLint';
import type { VibeLintConfig } from '../../types/vibeLint';
import { ConfigMerger } from '../configMerger';
import { parseYaml } from '../parseYaml';
import type { BoundaryPlan, WorkspaceEngine } from './type';

function compile(pattern: string): BoundaryPlan {
  const parts = pattern.split(/\{\w+\}/);
  if (parts.length === 1) return Object.freeze({ glob: pattern });
  return Object.freeze({
    glob: pattern.replace(/\{\w+\}/, '*'),
    segment: parts.length === 2 ? parts[0].split('/').filter(Boolean).length : -1,
  });
}

/** Only pattern syntax affects compilation. Paths, plugin definitions and effective rules stay with the caller. */
export function createWorkspaceEngine(): WorkspaceEngine {
  const documents = new Map<string, VibeLintConfig>();
  const plans = new Map<string, BoundaryPlan>();
  return Object.freeze({
    merger: Object.freeze(new ConfigMerger()),
    presets: createWorkspaceSourceReader(),
    prepareDocument(text: string) {
      const cached = documents.get(text);
      if (cached) return structuredClone(cached);
      const parsed = Schema.decodeUnknownSync(vibeLintConfigSchema)(parseYaml(text));
      if (text.length <= 131072) {
        if (documents.size >= 64) documents.clear();
        documents.set(text, structuredClone(parsed));
      }
      return parsed;
    },
    boundary(pattern: string) {
      const existing = plans.get(pattern);
      if (existing) return existing;
      const plan = compile(pattern);
      if (pattern.length <= 4096) {
        if (plans.size >= 512) plans.clear();
        plans.set(pattern, plan);
      }
      return plan;
    },
  });
}
