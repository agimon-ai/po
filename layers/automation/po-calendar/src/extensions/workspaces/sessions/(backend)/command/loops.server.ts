import { defineCommand } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import sessionRoot from '../root.server';

export default defineCommand(Effect.map(sessionRoot.tag, (root) => ({ ...root.command, name: 'loops' })));
