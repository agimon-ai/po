import { defineHook } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import { FileEditServerRuntime, type FileEditServerRuntimeId, trackingHook } from '../_lib/serverRoot';

export default defineHook<'tool_execution_end', never, FileEditServerRuntimeId>(
  Effect.map(FileEditServerRuntime, (runtime) => ({
    ...trackingHook(runtime, 'tool_execution_end'),
    event: 'tool_execution_end',
    name: 'track-file-edit-result',
    description:
      'For tracked tool calls in the active matching session while not closing or stopping, finalize edits, publish changes, and record outcome telemetry.',
  })),
);
