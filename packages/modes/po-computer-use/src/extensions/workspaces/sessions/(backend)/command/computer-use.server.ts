import type { PoHeadlessCommand } from '@agimon-ai/po-core/headless';
import { defineContribution } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import root from '../root.server';

// Optional: absent without an agent or a Desktop computer-use binding.
export default defineContribution(
  Effect.map(root.tag, (server): PoHeadlessCommand | undefined =>
    server.commands.find((command) => command.name === 'computer-use'),
  ),
);
