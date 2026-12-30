import { defineServerTool } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import sessionRoot from '../root.server';

export default defineServerTool(Effect.map(sessionRoot.tag, (root) => root.tools[1]!));
