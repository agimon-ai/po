import { defineServerTool } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import builtinRoot from '../root.server';

export default defineServerTool(Effect.map(builtinRoot.tag, (tools) => tools.write));
