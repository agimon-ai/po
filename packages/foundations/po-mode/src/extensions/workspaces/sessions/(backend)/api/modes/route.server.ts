import { defineRoute } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import { ModeServerRuntime } from '../../_lib/serverScope';

export default defineRoute(Effect.map(ModeServerRuntime, (runtime) => runtime.api));
