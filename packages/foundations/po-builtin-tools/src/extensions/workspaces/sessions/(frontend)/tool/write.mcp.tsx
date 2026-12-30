import { useT } from '@agimon-ai/po-core/web';
import { defineMcpWidget, type PoMcpWidgetProps } from '@agimon-ai/po-core/web';
import { McpToolFrame, McpToolFields, McpToolOutput } from '@agimon-ai/po-web-components';

function WriteMcpWidget(props: PoMcpWidgetProps) {
  const t = useT();
  return (
    <McpToolFrame {...props} title={t('builtin.ui.writeFileLabel', 'Write file')}>
      <McpToolFields
        fields={[
          [t('builtin.ui.pathLabel', 'Path'), props.args.path],
          [
            t('builtin.ui.charactersLabel', 'Characters'),
            typeof props.args.content === 'string' ? props.args.content.length : undefined,
          ],
        ]}
      />
      <McpToolOutput result={props.result} />
    </McpToolFrame>
  );
}

export default defineMcpWidget(WriteMcpWidget);
