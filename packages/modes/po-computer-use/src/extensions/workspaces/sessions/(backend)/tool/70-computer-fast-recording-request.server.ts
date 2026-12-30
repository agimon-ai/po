import type { PoHeadlessTool } from '@agimon-ai/po-core/headless';
import { defineContribution } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import root from '../root.server';

// Optional: absent without an agent or a Desktop computer-use binding.
export default defineContribution(
  Effect.map(root.tag, (server): PoHeadlessTool | undefined =>
    server.tools.find((tool) => tool.name === 'computer_fast_recording_request'),
  ),
);
