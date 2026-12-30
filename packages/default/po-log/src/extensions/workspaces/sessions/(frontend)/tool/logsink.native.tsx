import { defineToolRenderer } from '@agimon-ai/po-core/native';

import { LogsinkToolCard } from './_components/LogsinkToolCard.native';
import { logsinkToolNames, matchesLogsinkTool } from './_lib/logsinkToolRender';

export default defineToolRenderer({
  tools: [...logsinkToolNames],
  matches: matchesLogsinkTool,
  message: LogsinkToolCard,
});
