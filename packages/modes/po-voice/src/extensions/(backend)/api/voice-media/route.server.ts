import type { PoApi } from '@agimon-ai/po-core/packageApi';
import { defineContribution, defineRoutedContribution, type PoRootIdentity } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import root from '../../root.server';

// Like readiness, only a root built at the global level has a media API to offer.
export default defineRoutedContribution(
  defineContribution<PoApi | undefined, never, PoRootIdentity<'@agimon-ai/po-voice/global'>>(
    Effect.map(root.tag, (voiceRoot) => voiceRoot.mediaApi),
  ),
  { cardinality: 'optional' },
);
