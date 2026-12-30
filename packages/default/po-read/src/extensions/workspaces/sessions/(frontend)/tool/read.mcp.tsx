import { defineMcpWidget, useT, type PoMcpWidgetProps } from '@agimon-ai/po-core/web';
import { McpToolFrame, McpToolFields, McpToolOutput } from '@agimon-ai/po-web-components';

function ReadMcpWidget(props: PoMcpWidgetProps) {
  const t = useT();
  return (
    <McpToolFrame {...props} title={t('read.ui.mcpTitle', 'Read file')}>
      <McpToolFields
        fields={[
          [t('read.ui.mcpPath', 'Path'), props.args.path],
          [t('read.ui.mcpOffset', 'Offset'), props.args.offset],
          [t('read.ui.mcpLimit', 'Limit'), props.args.limit],
        ]}
      />
      <McpToolOutput result={props.result} />
    </McpToolFrame>
  );
}

export default defineMcpWidget(ReadMcpWidget);
