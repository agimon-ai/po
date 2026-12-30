import { useT } from '@agimon-ai/po-core/web';
import { defineMcpWidget, type PoMcpWidgetProps } from '@agimon-ai/po-core/web';
import { McpToolFrame, McpToolFields, McpToolOutput } from '@agimon-ai/po-web-components';

function LsMcpWidget(props: PoMcpWidgetProps) {
  const t = useT();
  return (
    <McpToolFrame {...props} title={t('builtin.ui.listDirectoryLabel', 'List directory')}>
      <McpToolFields
        fields={[
          [t('builtin.ui.pathLabel', 'Path'), props.args.path],
          [t('builtin.ui.limitLabel', 'Limit'), props.args.limit],
        ]}
      />
      <McpToolOutput result={props.result} />
    </McpToolFrame>
  );
}

export default defineMcpWidget(LsMcpWidget);
