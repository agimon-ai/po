import { defineContribution } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import sessionRoot from '../root.server';

export default defineContribution(
  Effect.map(sessionRoot.tag, (session) =>
    session.resources.find((resource) => resource.name === 'help-how-to-chatgpt-instructions'),
  ),
);
