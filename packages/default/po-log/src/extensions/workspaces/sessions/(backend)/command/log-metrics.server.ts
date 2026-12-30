import { defineServerCommand } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import logRoot from '../root.server';

export default defineServerCommand(Effect.map(logRoot.tag, (root) => root.commands[0]!));
