import type { PoHeadlessHook } from '@agimon-ai/po-core/headless';
import type { FileSystem } from '@agimon-ai/po-core/platform';
import { Effect } from 'effect';

import { applyModelGuidance, guidanceForModel } from '../../../../../../services/modelGuidance';
import { loadModelGuidance } from '../../../../../../services/modelGuidanceStore';
import type { ModelGuidanceTrust } from '../../../../../../services/modelGuidanceStore/type';

export function modelGuidanceHook(fs: FileSystem | undefined, homeDirectory?: string, trust?: ModelGuidanceTrust) {
  return Effect.map(
    loadModelGuidance(fs, trust),
    (load) =>
      ({
        async handle(event, execution) {
          const modelId = execution.model?.id;
          if (!modelId) return undefined;
          const guidance = guidanceForModel(
            await load({
              repositoryRoot: execution.cwd,
              homeDirectory: execution.configHomeDirectory ?? homeDirectory,
              environment: execution.configEnvironment ?? execution.environment,
              signal: execution.signal,
              warn: (body) => execution.client.notify({ body, level: 'warning' }),
            }),
            modelId,
          );
          const systemPrompt = applyModelGuidance(
            typeof event.systemPrompt === 'string' ? event.systemPrompt : '',
            guidance,
          );
          return systemPrompt ? { systemPrompt } : undefined;
        },
      }) satisfies Pick<PoHeadlessHook<'before_agent_start'>, 'handle'>,
  );
}
