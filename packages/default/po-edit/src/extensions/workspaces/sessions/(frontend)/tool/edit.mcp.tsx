import { defineMcpWidget, useT, type PoMcpWidgetProps } from '@agimon-ai/po-core/web';
import { McpToolFrame, McpToolFields, McpToolOutput } from '@agimon-ai/po-web-components';

function EditMcpWidget(props: PoMcpWidgetProps) {
  const t = useT();
  return (
    <McpToolFrame {...props} title={t('edit.ui.mcpTitle', 'Edit file')}>
      <McpToolFields
        fields={[
          [t('edit.ui.mcpPath', 'Path'), props.args.path],
          [t('edit.ui.mcpFilerevision', 'File revision'), props.args.hash],
          [t('edit.ui.mcpChanges', 'Changes'), Array.isArray(props.args.edits) ? props.args.edits.length : undefined],
        ]}
      />
      <McpToolOutput result={props.result} />
    </McpToolFrame>
  );
}

export default defineMcpWidget(EditMcpWidget);
