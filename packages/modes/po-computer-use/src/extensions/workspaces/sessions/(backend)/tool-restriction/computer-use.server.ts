import { defineContribution } from '@agimon-ai/po-core/pluginAbi';
import type { PoServerSurfaces } from '@agimon-ai/po-core/serverPlugin';
import { Effect } from 'effect';

import root from '../root.server';

// Optional: absent without an agent or a Desktop computer-use binding.
export default defineContribution(
  Effect.map(
    root.tag,
    (server): NonNullable<PoServerSurfaces['toolRestrictions']>[number] | undefined => server.toolRestrictions?.[0],
  ),
);
