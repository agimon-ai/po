import { defineContribution } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import sessionRoot from '../root.server';

export default defineContribution(Effect.map(sessionRoot.tag, (root) => root.toolRestrictions?.[0]));
