import { defineTool } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import root from '../root.server';

export default defineTool(Effect.map(root.tag, (runtime) => runtime.tool));
