import { defineRoute } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import sessionRoot from '../../root.server';

export default defineRoute(Effect.map(sessionRoot.tag, (root) => root.api[0]));
