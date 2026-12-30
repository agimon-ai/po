import { defineContribution, PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { PO_SERVER_HOST_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { Effect, Path } from 'effect';

import { createIosSettingsMethod } from '../_lib/settingsMethod.server';
import iosHostRoot from '../root.server';

/**
 * Optional: a workspace-only installation cascades the host level's surfaces into the workspace scope, where
 * the host-scoped settings method cannot mount, so it declares nothing there.
 */
export default defineContribution(
  Effect.gen(function* () {
    const host = yield* PO_SERVER_HOST_CONTRACT;
    const root = yield* iosHostRoot.tag;
    return host.scope === 'host'
      ? createIosSettingsMethod(host, root, yield* PoInvocation, yield* Path.Path)
      : undefined;
  }),
);
