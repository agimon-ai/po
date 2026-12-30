import { PoHeadlessPromptAdmissionError } from '@agimon-ai/po-core/headless';
import { defineHook } from '@agimon-ai/po-core/pluginAbi';
import { PO_WORKFLOW_CONTEXT_CONTRACT } from '@agimon-ai/po-core/workflow';
import { Effect } from 'effect';

import { assertProfileReady } from '../_lib/profileServer';
import type { ProfileSessionRootId } from '../_lib/profileSessionRoot';
import sessionRoot from '../root.server';

export default defineHook<'before_agent_start', never, ProfileSessionRootId>(
  Effect.map(sessionRoot.tag, ({ runtime, scope, engine }) => ({
    name: 'profile-verify-run-readiness',
    description:
      'Verify that the active profile is ready and matches any trusted workflow identity before an agent run.',
    stage: 'guard',
    async handle(_event, context) {
      // Expected identity comes only from the trusted workflow bootstrap; ordinary sessions have none.
      await assertProfileReady(
        runtime,
        scope.resolve(PO_WORKFLOW_CONTEXT_CONTRACT)?.identity,
        engine.matchesExpectedIdentity,
      );
      const admitted = runtime.readSelection();
      context.signal?.throwIfAborted();
      await runtime.ensureEnriched?.({ reason: 'before-agent-start', signal: context.signal });
      context.signal?.throwIfAborted();
      const after = runtime.readSelection();
      if (admitted.signal.aborted || admitted.signal !== after.signal || admitted.generation !== after.generation) {
        throw new PoHeadlessPromptAdmissionError({ cause: new Error('Profile selection changed during admission') });
      }
    },
  })),
);
