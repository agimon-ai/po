import { PoHeadlessHost } from '@agimon-ai/po-core/headless';
import { defineRoute } from '@agimon-ai/po-core/pluginAbi';
import { PO_FS_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { Effect, Path } from 'effect';

import { WorkspaceEngine } from '../../../../../../services/workspaceEngine';
import { createDomainsApi } from '../../_lib/domainsApi';

export default defineRoute(
  Effect.gen(function* () {
    return createDomainsApi(
      yield* PoHeadlessHost,
      yield* PO_FS_CONTRACT,
      yield* Path.Path,
      (yield* WorkspaceEngine).names,
    );
  }),
);
