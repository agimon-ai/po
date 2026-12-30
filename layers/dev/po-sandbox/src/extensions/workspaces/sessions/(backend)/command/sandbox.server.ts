import { defineContribution } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import { createSandboxServerCommand } from '../_lib/sandboxCommands';
import sandboxSessionRoot from '../root.server';

/** Optional: no command when the root has no sandbox service. */
export default defineContribution(Effect.map(sandboxSessionRoot.tag, (root) => createSandboxServerCommand(root)));
