import { defineServerTool } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import { CODEMODE_SESSION } from '../_lib/codemodeSession';

// Local only: remote MCP keeps discover and exec, and has no writable saved-script store.
export default defineServerTool(Effect.map(CODEMODE_SESSION, (scope) => scope.runScript));
