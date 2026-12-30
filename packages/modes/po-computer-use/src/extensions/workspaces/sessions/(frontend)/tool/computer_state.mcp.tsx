import { useT } from '@agimon-ai/po-core/web';
import { defineMcpWidget, type PoMcpWidgetProps } from '@agimon-ai/po-core/web';
import { McpToolFrame, McpToolOutput } from '@agimon-ai/po-web-components';

function ComputerStateMcpWidget(props: PoMcpWidgetProps) {
  const t = useT();
  return (
    <McpToolFrame {...props} title={t('computerUse.ui.observeApplication', 'Observe application')}>
      <McpToolOutput result={props.result} />
    </McpToolFrame>
  );
}

export default defineMcpWidget(ComputerStateMcpWidget);
