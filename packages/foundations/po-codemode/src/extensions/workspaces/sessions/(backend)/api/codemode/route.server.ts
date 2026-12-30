import { defineRoute } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import { createScriptInspectApi } from '../../../../../../services/scriptInspectApi';
import { CODEMODE_SESSION } from '../../_lib/codemodeSession';

/** Mounts the session-scoped script inspection API at `codemode`. */
export default defineRoute(Effect.map(CODEMODE_SESSION, (scope) => createScriptInspectApi(scope)));
