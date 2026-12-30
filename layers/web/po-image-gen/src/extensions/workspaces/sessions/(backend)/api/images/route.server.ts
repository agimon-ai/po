import { defineRoute } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import root from '../../root.server';

export default defineRoute(Effect.map(root.tag, (value) => value.api));
