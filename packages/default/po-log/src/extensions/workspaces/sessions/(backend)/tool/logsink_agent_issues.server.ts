import { defineServerTool } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import { createLogsinkTool } from '../../../../../services/logsink';
import logRoot from '../root.server';

export default defineServerTool(Effect.map(logRoot.tag, (root) => createLogsinkTool('agentIssues', root.logQueries)));
