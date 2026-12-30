import { defineRoute } from '@agimon-ai/po-core/pluginAbi';

import { makeGitApi } from '../../../../../(backend)/api/git/_lib/route.server';

export default defineRoute(makeGitApi());
