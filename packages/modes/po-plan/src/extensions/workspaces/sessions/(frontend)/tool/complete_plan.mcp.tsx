import { defineMcpWidget, useT, type PoMcpWidgetProps } from '@agimon-ai/po-core/web';
import { McpToolFrame, McpToolOutput } from '@agimon-ai/po-web-components';

function CompletePlanMcpWidget(props: PoMcpWidgetProps) {
  const t = useT();
  return (
    <McpToolFrame {...props} title={t('plan.tool.requestPlanApproval', 'Request plan approval')}>
      <McpToolOutput result={props.result} />
    </McpToolFrame>
  );
}

export default defineMcpWidget(CompletePlanMcpWidget);
