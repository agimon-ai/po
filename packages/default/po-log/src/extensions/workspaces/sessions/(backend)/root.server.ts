import { PoHeadlessHost, type PoHeadlessActivity } from '@agimon-ai/po-core/headless';
import { defineActivity, defineRoot, type PoRootIdentity } from '@agimon-ai/po-core/pluginAbi';
import { PO_SERVER_HOST_CONTRACT, PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { Effect } from 'effect';

import { createLogServerRoot } from './_lib/serverRoot';

const ROOT_ID = '@agimon-ai/po-log/session';

// Lazy: the activity reads the root this file defines, so it suspends until the root is built.
const telemetryActivity = defineActivity(
  Effect.suspend((): Effect.Effect<PoHeadlessActivity, never, PoRootIdentity<typeof ROOT_ID>> =>
    Effect.map(logRoot.tag, (root) => root.activities[0]!),
  ),
);

const logRoot = defineRoot(createLogServerRoot, {
  id: ROOT_ID,
  exclusive: true,
  inject: [PoHeadlessHost, PO_SERVER_HOST_CONTRACT, PO_SERVER_SCOPE_CONTRACT],
  activities: [telemetryActivity],
});

export default logRoot;
