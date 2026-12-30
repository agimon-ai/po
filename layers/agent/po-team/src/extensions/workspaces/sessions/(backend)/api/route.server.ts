import { defineRoute } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import root from '../root.server';
import { createTeamSessionApi } from './_lib/sessionApi';

export default defineRoute(
  Effect.map(root.tag, (team) =>
    createTeamSessionApi(
      team.runtime,
      team.execution,
      team.sessionConfig,
      team.readRuns,
      team.modelTiers,
      team.readPreview,
    ),
  ),
);
