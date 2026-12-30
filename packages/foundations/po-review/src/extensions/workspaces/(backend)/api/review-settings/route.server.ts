import { PO_HOST_CONFIG_CONTRACT, PO_WORKSPACE_CONFIG_CONTRACT } from '@agimon-ai/po-config';
import { defineRoute } from '@agimon-ai/po-core/pluginAbi';
import { PO_FS_CONTRACT, PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { Effect, Path } from 'effect';

import { PO_REVIEW_SETTINGS_REGISTRY_CONTRACT } from '../../../../../schemas/reviewSettings';
import { createReviewSettingsApi } from '../../../../../services/reviewSettingsApi';
import { REVIEW_SETTINGS_API_BASE_PATH } from '../../../../../types/reviewSettings';

export default defineRoute(
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    return {
      basePath: REVIEW_SETTINGS_API_BASE_PATH,
      start(context) {
        // A host that mounts workspace APIs on a session scope (the Cloudflare session object) gets an inert
        // handler: refusing here would fail the whole kernel apply for a settings page that cannot apply.
        if (context.scope !== 'workspace' || !context.workspaceRoot || !context.workspaceId)
          return {
            fetch: async () =>
              Response.json({ error: 'Review settings need an admitted workspace mount.' }, { status: 404 }),
            close: () => undefined,
          };
        return createReviewSettingsApi({
          scope: 'workspace',
          context,
          path,
          fs: () => scope.resolve(PO_FS_CONTRACT),
          host: () => scope.resolve(PO_HOST_CONFIG_CONTRACT),
          workspace: () => scope.resolve(PO_WORKSPACE_CONFIG_CONTRACT),
          registry: () => scope.resolve(PO_REVIEW_SETTINGS_REGISTRY_CONTRACT),
        });
      },
    };
  }),
);
