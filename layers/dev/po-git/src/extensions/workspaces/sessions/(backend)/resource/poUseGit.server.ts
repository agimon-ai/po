import { defineContribution } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import root from '../root.server';

export default defineContribution(Effect.map(root.tag, (session) => session.resources[0]!));
