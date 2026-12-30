import { defineRoute } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import root from '../../root.server';

/** Mounts the session's `mcp-session` API: the reachable tool detail the context panel opens. */
export default defineRoute(Effect.map(root.tag, (value) => value.api[0]!));
