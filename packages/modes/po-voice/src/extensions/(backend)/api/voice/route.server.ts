import type { PoApi } from '@agimon-ai/po-core/packageApi';
import { defineContribution, defineRoutedContribution, type PoRootIdentity } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import root from '../../root.server';

/**
 * The global half of the `voice` mount: readiness, and nothing else.
 *
 * The folder is named for the base path the service registers, not for the one
 * route it serves. It was called `voice-readiness/` while `voiceReadinessApi`
 * mounted at `voice`, which cost nothing while every URL was hand-built and
 * became a wrong base path the moment the build started reading the mount off
 * the folder. `workspaces/sessions/(backend)/api/voice/` names the same mount
 * at session scope, and that is not a collision: the session's declaration
 * replaces this one where it cascades, and in a hub the workspace level leaves
 * it to the global level that serves it. The root builds readiness only at a
 * global level, so a root built anywhere else contributes nothing here.
 */
export default defineRoutedContribution(
  defineContribution<PoApi | undefined, never, PoRootIdentity<'@agimon-ai/po-voice/global'>>(
    Effect.map(root.tag, (voiceRoot) => voiceRoot.voiceApi),
  ),
  { cardinality: 'optional' },
);
