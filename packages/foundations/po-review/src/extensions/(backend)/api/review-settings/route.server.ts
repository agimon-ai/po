import { PO_HOST_CONFIG_CONTRACT } from '@agimon-ai/po-config';
import { defineRoute } from '@agimon-ai/po-core/pluginAbi';
import { PO_FS_CONTRACT, PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { Effect, Path } from 'effect';

import { PO_REVIEW_SETTINGS_REGISTRY_CONTRACT } from '../../../../schemas/reviewSettings';
import { createReviewSettingsApi } from '../../../../services/reviewSettingsApi';
import { REVIEW_SETTINGS_API_BASE_PATH } from '../../../../types/reviewSettings';

export default defineRoute(
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    return {
      basePath: REVIEW_SETTINGS_API_BASE_PATH,
      start(context) {
        if (context.scope !== 'host') throw new Error('Expected an admitted host mount.');
        return createReviewSettingsApi({
          scope: 'host',
          context,
          path,
          fs: () => scope.resolve(PO_FS_CONTRACT),
          host: () => scope.resolve(PO_HOST_CONFIG_CONTRACT),
          registry: () => scope.resolve(PO_REVIEW_SETTINGS_REGISTRY_CONTRACT),
        });
      },
    };
  }),
);
