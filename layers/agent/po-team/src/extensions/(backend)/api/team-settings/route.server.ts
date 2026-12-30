import { PO_HOST_CONFIG_CONTRACT } from '@agimon-ai/po-config';
import { defineRoute } from '@agimon-ai/po-core/pluginAbi';
import { PO_FS_CONTRACT, PO_SERVER_HOST_CONTRACT, PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { Effect, Path } from 'effect';

import { createTeamSettingsApiHandler, openTeamSettings } from '../../../../services/teamSettingsApi';
import { TEAM_SETTINGS_API_BASE_PATH } from '../../../../types/teamSettings';

/** The agents the host's Plugins > Team page can pick models for: user agents and names config.yaml sets. */
export default defineRoute(
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    const host = yield* PO_SERVER_HOST_CONTRACT;
    const requireFs = () => {
      const fs = scope.resolve(PO_FS_CONTRACT);
      if (fs === undefined) throw new Error('Team settings require the host file system.');
      return fs;
    };
    return {
      basePath: TEAM_SETTINGS_API_BASE_PATH,
      start: (api) => {
        const environment = api.environment ?? host.context.environment ?? {};
        const homeDirectory = api.homeDirectory ?? host.context.homeDirectory ?? environment.HOME;
        if (!homeDirectory) throw new Error('Team settings require an admitted home directory.');
        return createTeamSettingsApiHandler(
          () =>
            openTeamSettings({
              path,
              hostConfig: () => scope.resolve(PO_HOST_CONFIG_CONTRACT),
              workspaceConfig: () => undefined,
              fs: requireFs(),
              environment,
              homeDirectory,
            }),
          (message) => api.onNotice(message),
        );
      },
    };
  }),
);
