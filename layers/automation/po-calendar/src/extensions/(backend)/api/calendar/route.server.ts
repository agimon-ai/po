import { defineRoute } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import calendarRoot from '../../root.server';

export default defineRoute(Effect.map(calendarRoot.tag, (root) => root.api));
