import { defineHook } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import { FileEditServerRuntime, type FileEditServerRuntimeId, trackingHook } from '../_lib/serverRoot';

export default defineHook<'tool_execution_start', never, FileEditServerRuntimeId>(
  Effect.map(FileEditServerRuntime, (runtime) => ({
    ...trackingHook(runtime, 'tool_execution_start'),
    event: 'tool_execution_start',
    name: 'track-file-edit-start',
    description:
      'For valid tool calls in the active matching session while not closing or stopping, snapshot admitted edits and record start telemetry.',
  })),
);
