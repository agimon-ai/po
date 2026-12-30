import { defineServerCommand } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import root from '../root.server';

export default defineServerCommand(Effect.map(root.tag, (server) => server.commands[0]!));
