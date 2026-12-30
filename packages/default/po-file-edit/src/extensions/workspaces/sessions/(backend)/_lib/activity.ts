import { defineActivity } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import { FileEditServerRuntime } from './serverRoot';

// Activities are built only for a session with an agent, which is when the runtime creates this one.
export default defineActivity(
  Effect.map(FileEditServerRuntime, (runtime) => {
    const activity = runtime.activities?.[0];
    if (activity === undefined) throw new Error('File-edit session has no activity without an agent.');
    return activity;
  }),
);
