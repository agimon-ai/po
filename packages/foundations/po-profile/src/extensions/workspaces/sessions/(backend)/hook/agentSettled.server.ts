import type { IPoConfigService } from '@agimon-ai/po-config';
import type { PoHeadlessExecutionContext } from '@agimon-ai/po-core/headless';
import { defineHook } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import { EXTRACTION_STATUS_SOURCE } from '../../../../../constants/profileMemory';
import { PROFILE_CONFIG_CONTRACT } from '../../../../../services/externalContracts';
import { createProfileMemoryExtraction } from '../../../../../services/profileMemoryExtraction';
import type { ProfileMemoryExtraction } from '../../../../../services/profileMemoryExtraction/type';
import { PROFILE_MEMORY_STORE_CONTRACT, profileMemoryEnabled } from '../../../../../services/profileMemoryStore';
import type { ProfileSessionRootId } from '../_lib/profileSessionRoot';
import sessionRoot from '../root.server';

export default defineHook<'agent_settled', never, ProfileSessionRootId>(
  Effect.gen(function* () {
    const { runtime, scope } = yield* sessionRoot.tag;
    let extraction: ProfileMemoryExtraction | undefined;
    // A rebound store starts a fresh extraction.
    let extractionStore: unknown;
    let config: IPoConfigService | undefined;
    // The scope owns this follow for the plugin generation. Losing the config withdraws the running extraction.
    const stopConfig = scope.follow(PROFILE_CONFIG_CONTRACT, (binding) => {
      config = binding;
      return () => {
        if (config !== binding) return;
        config = undefined;
        extraction?.dispose();
        extraction = undefined;
      };
    });
    scope.own(stopConfig);
    return {
      event: 'agent_settled' as const,
      name: 'profile-extract-settled-memory',
      description: 'Extract profile memory after a settled run when profile memory is enabled.',
      handle(_event: Readonly<Record<string, unknown>>, execution: PoHeadlessExecutionContext) {
        if (!profileMemoryEnabled(scope)) return;
        const store = scope.resolve(PROFILE_MEMORY_STORE_CONTRACT);
        if (!store) return;
        if (store.hosted) {
          const profile = runtime.readSelection().profileName;
          if (!profile || store.hosted.grant(profile)?.aborted !== false) return;
        }
        if (extraction && extractionStore !== store) {
          extraction.dispose();
          extraction = undefined;
        }
        extractionStore = store;
        extraction ??= createProfileMemoryExtraction({
          store,
          runtime,
          automatic: () => config?.getSnapshot().settings.profileMemory?.automatic === true,
          onError: (error, failed) =>
            failed.client.setStatus(
              EXTRACTION_STATUS_SOURCE,
              `Memory extraction failed: ${error instanceof Error ? error.message : String(error)}`,
            ),
        });
        extraction.settle(execution);
      },
    };
  }),
);
