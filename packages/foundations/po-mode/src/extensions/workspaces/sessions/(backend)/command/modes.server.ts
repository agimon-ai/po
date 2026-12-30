import { defineServerCommand } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import { ModeServerRuntime } from '../_lib/serverScope';

export default defineServerCommand(Effect.map(ModeServerRuntime, (runtime) => runtime.command));
