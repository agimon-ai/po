import { defineServerCommand } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import sessionRoot from '../root.server';

export default defineServerCommand(Effect.map(sessionRoot.tag, (session) => session.commands[0]!));
