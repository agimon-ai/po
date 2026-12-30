import { defineMcpWidget, useT, type PoMcpWidgetProps } from '@agimon-ai/po-core/web';
import { McpToolFields, McpToolFrame, McpToolOutput } from '@agimon-ai/po-web-components';

function RenameThreadMcpWidget(props: PoMcpWidgetProps) {
  const t = useT();
  return (
    <McpToolFrame {...props} title={t('config.mcp.renameThread', 'Rename thread')}>
      <McpToolFields fields={[[t('config.mcp.title', 'Title'), props.args.title]]} />
      <McpToolOutput result={props.result} />
    </McpToolFrame>
  );
}

export default defineMcpWidget(RenameThreadMcpWidget);
