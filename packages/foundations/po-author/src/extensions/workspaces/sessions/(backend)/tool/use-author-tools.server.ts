import { defineTool } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import { createAuthorTools } from '../../../../../services/authorTools';
import { AuthorServerRuntime } from '../_lib/serverRuntime';

export default defineTool(
  Effect.map(AuthorServerRuntime, (runtime) => createAuthorTools(runtime.catalog, runtime.assertAlive)[2]!),
);
