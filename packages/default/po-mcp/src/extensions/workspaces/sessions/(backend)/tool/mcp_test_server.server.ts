import { defineServerTool } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import root from '../root.server';

export default defineServerTool(Effect.map(root.tag, (value) => value.testServerTool));
