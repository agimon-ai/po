import { defineContribution } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import sessionRoot from '../root.server';

// Present only where the host binds package reload; see createHelpServerSession. Absent elsewhere, so it builds undefined.
export default defineContribution(
  Effect.map(sessionRoot.tag, (session) =>
    session.resources.find((resource) => resource.name === 'codemode-how-to-self-improve'),
  ),
);
