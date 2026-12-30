import { defineTool } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import sessionRoot from '../root.server';

// A portable Po tool built in the session, so the portable helper supplies its discriminant.
export default defineTool(
  Effect.map(sessionRoot.tag, (session) => {
    const { kind: _kind, ...tool } = session.tools[0]!;
    return tool;
  }),
);
