import { defineRoute } from '@agimon-ai/po-core/pluginAbi';

import { makeGitApi } from '../../../../(backend)/api/git/_lib/route.server';

// Branch discovery and session creation need the workspace root, even when the host serves Git.
export default defineRoute(makeGitApi());
