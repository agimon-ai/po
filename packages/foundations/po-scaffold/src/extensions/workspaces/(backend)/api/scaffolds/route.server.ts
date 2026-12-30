import { defineRoute, PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { PO_SERVER_HOST_CONTRACT, PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { Path, Effect } from 'effect';

import { scaffoldSettingsApiFor } from '../../../../(backend)/_lib/scaffoldMount';

/** A repository's settings panel: every set its sessions see, with changes landing in its .po/scaffolds. */
export default defineRoute(
  Effect.gen(function* () {
    const host = yield* PO_SERVER_HOST_CONTRACT;
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    const invocation = yield* PoInvocation;
    return scaffoldSettingsApiFor({ path: yield* Path.Path, host, scope }, 'workspace', invocation);
  }),
);
