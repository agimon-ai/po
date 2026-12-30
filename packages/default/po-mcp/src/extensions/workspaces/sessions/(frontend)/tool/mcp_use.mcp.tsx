import { useT } from '@agimon-ai/po-core/web';
import { defineMcpWidget, type PoMcpWidgetProps } from '@agimon-ai/po-core/web';
import { McpToolFrame, McpToolFields, McpToolOutput } from '@agimon-ai/po-web-components';

function McpUseMcpWidget(props: PoMcpWidgetProps) {
  const t = useT();
  return (
    <McpToolFrame {...props} title={t('mcp.ui.callMcpTool', 'Call MCP tool')}>
      <McpToolFields
        fields={[
          [t('mcp.ui.server', 'Server'), props.args.server],
          [t('mcp.ui.toolLabel', 'Tool'), props.args.tool],
        ]}
      />
      <McpToolOutput result={props.result} />
    </McpToolFrame>
  );
}

export default defineMcpWidget(McpUseMcpWidget);
