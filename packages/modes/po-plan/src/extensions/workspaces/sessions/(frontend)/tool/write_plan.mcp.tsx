import { defineMcpWidget, useT, type PoMcpWidgetProps } from '@agimon-ai/po-core/web';
import { McpToolFrame, McpToolFields, McpToolOutput } from '@agimon-ai/po-web-components';

function WritePlanMcpWidget(props: PoMcpWidgetProps) {
  const t = useT();
  return (
    <McpToolFrame {...props} title={t('plan.tool.savePlan', 'Save plan')}>
      <McpToolFields
        fields={[
          [
            t('plan.tool.characters', 'Characters'),
            typeof props.args.markdown === 'string' ? props.args.markdown.length : undefined,
          ],
        ]}
      />
      <McpToolOutput result={props.result} />
    </McpToolFrame>
  );
}

export default defineMcpWidget(WritePlanMcpWidget);
