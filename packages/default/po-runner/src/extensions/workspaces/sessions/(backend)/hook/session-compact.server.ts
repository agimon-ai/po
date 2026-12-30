import { defineHook, type PoRootIdentity } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import root from '../root.server';

export default defineHook<'session_compact', never, PoRootIdentity<'@agimon-ai/po-runner/session'>>(
  Effect.map(root.tag, (runner) => ({
    name: 'restore-runner-compaction-context',
    description:
      'For a new completed compaction in a live runner session, append recovery context for running processes and sequences when available.',
    event: 'session_compact' as const,
    handle: runner.value.recoverCompaction,
  })),
);
