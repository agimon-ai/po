import { defineMcpWidget, type PoMcpWidgetProps } from '@agimon-ai/po-core/web';
import { McpToolFrame, McpToolOutput } from '@agimon-ai/po-web-components';

function SessionMcpMcpWidget(props: PoMcpWidgetProps) {
  return (
    <McpToolFrame {...props} title={props.toolName}>
      <McpToolOutput result={props.result} />
    </McpToolFrame>
  );
}

export default defineMcpWidget(SessionMcpMcpWidget);
