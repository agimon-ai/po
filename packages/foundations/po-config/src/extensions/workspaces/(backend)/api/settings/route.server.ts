import { defineContribution, PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { PO_FS_CONTRACT, PO_SERVER_HOST_CONTRACT, PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { Effect, Path } from 'effect';

import { createSettingsApi } from '../../../../../services/settingsApi';

/** Mount locally so workspace reads and writes never inherit the host-bound handler. */
export default defineContribution(
  Effect.gen(function* () {
    const host = yield* PO_SERVER_HOST_CONTRACT;
    if (host.scope !== 'workspace') return undefined;
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    const fs = scope.resolve(PO_FS_CONTRACT);
    if (!fs) return yield* Effect.die(new Error('po-config needs po/fs.'));
    return createSettingsApi(fs, yield* PoInvocation, yield* Path.Path);
  }),
);
