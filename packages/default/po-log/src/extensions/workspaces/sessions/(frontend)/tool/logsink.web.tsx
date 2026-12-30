import { defineToolRenderer } from '@agimon-ai/po-core/web';

import { LogsinkToolCard } from './_components/LogsinkToolCard';
import { matchesLogsinkTool } from './_lib/logsinkToolRender';

export default defineToolRenderer({
  tools: [
    'logsink_status',
    'logsink_search',
    'logsink_agent_issues',
    'logsink_trace',
    'logsink_stats',
    'logsink_services',
    'logsink_metrics',
    'logsink_usage',
  ],
  matches: matchesLogsinkTool,
  message: LogsinkToolCard,
});
