import { defineChannel } from '@agimon-ai/po-core/pluginAbi';
import { Path } from 'effect';
import { Effect } from 'effect';

import { ARTIFACTS_CONTRACT } from '../../../schemas/artifactsContract';
import { createArtifactsChannel } from '../../../services/artifactChannel';

export default defineChannel(
  Effect.gen(function* () {
    const path = yield* Path.Path;
    return createArtifactsChannel(path, { root: yield* ARTIFACTS_CONTRACT });
  }),
);
