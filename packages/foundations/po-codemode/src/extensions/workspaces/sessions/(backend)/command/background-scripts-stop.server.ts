import { defineServerCommand } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import { CODEMODE_SESSION } from '../_lib/codemodeSession';

export default defineServerCommand(Effect.map(CODEMODE_SESSION, (scope) => scope.stopCommand));
