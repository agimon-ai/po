import { defineRoute, PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { Path, Effect } from 'effect';

import { scaffoldSettingsApiFor } from '../../_lib/scaffoldMount';
import root from '../../root.server';

/** The General settings page: packaged and host sets, with changes landing in the host's scaffolds folder. */
export default defineRoute(
  Effect.gen(function* () {
    const plugin = yield* root.tag;
    const invocation = yield* PoInvocation;
    return scaffoldSettingsApiFor({ ...plugin, path: yield* Path.Path }, 'host', invocation);
  }),
);
