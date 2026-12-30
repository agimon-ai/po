import type { PoHeadlessExecutionContext } from '@agimon-ai/po-core/headless';
import { defineHook } from '@agimon-ai/po-core/pluginAbi';
import { PO_SESSION_LIFECYCLE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { Effect } from 'effect';

import { readInitialProfileOutcome } from '../../../../../services/profileResolution';
import { assertProfileReady, assertRequiredProfileReady, createProfileIdentityHook } from '../_lib/profileServer';
import type { ProfileSessionRootId } from '../_lib/profileSessionRoot';
import sessionRoot from '../root.server';

export default defineHook<'session_start', never, ProfileSessionRootId>(
  Effect.map(
    sessionRoot.tag,
    ({ runtime, scope, state, path, fs, hostHomeDirectory, sources, invocation, replaceReadinessGate }) => {
      const identityHook = createProfileIdentityHook(state, { path, fs, homeDirectory: hostHomeDirectory }, sources);
      return {
        ...identityHook,
        name: 'profile-initialize-session-identity',
        description:
          'Verify profile readiness and initialize the session identity, registering a startup gate when required.',
        stage: 'prepare',
        async handle(event: Readonly<Record<string, unknown>>, execution: PoHeadlessExecutionContext) {
          const outcome = readInitialProfileOutcome(scope);
          if (outcome?.required) {
            const lifecycle = scope.resolve(PO_SESSION_LIFECYCLE_CONTRACT);
            if (lifecycle !== undefined) {
              // Dispose any prior registration owned by this session root (e.g. from root follow or a retry)
              // before registering the replacement gate, without weakening duplicate rejection for other owners.
              replaceReadinessGate?.(undefined);
              const disposeGate = lifecycle.registerGate('po/profile-readiness', async (signal) => {
                await assertRequiredProfileReady(
                  runtime,
                  outcome.resolvedProfile,
                  execution.selection.profile,
                  signal,
                  invocation,
                );
                signal.throwIfAborted();
                await identityHook.handle(event, { ...execution, signal });
              });
              replaceReadinessGate?.(disposeGate);
              return;
            }
            // Older or standalone hosts still run the required check in the startup hook.
            await assertRequiredProfileReady(
              runtime,
              outcome.resolvedProfile,
              execution.selection.profile,
              execution.signal,
              invocation,
            );
          } else await assertProfileReady(runtime);
          await identityHook.handle(event, execution);
        },
      };
    },
  ),
);
