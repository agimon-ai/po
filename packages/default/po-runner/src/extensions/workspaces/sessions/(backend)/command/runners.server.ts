import { defineServerCommand, type PoRootIdentity } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import root from '../root.server';

export default defineServerCommand<never, PoRootIdentity<'@agimon-ai/po-runner/session'>>(
  Effect.map(root.tag, (runner) => runner.value.command),
);
