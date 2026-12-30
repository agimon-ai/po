import { useT } from '@agimon-ai/po-core/web';
import type { ToolMessageRenderProps } from '@agimon-ai/po-core/web';

import { logsinkCardSummary } from '../_lib/logsinkToolRender';
import { LogsinkToolCardView } from './LogsinkToolCardView';

export function LogsinkToolCard(props: ToolMessageRenderProps) {
  const t = useT();
  return <LogsinkToolCardView {...props} fixture={logsinkCardSummary(t, props)} />;
}
