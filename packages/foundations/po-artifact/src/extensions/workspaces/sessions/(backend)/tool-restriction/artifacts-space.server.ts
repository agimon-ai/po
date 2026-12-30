import { defineContribution } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import root from '../root.server';

/** Withdraws the move while po-space is not bound: there is no space to move to. */
export default defineContribution(Effect.map(root.tag, (runtime) => runtime.restriction));
