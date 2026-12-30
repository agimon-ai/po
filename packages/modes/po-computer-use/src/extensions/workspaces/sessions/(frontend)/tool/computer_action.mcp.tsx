import { useT } from '@agimon-ai/po-core/web';
import { defineMcpWidget, type PoMcpWidgetProps } from '@agimon-ai/po-core/web';
import { McpToolFrame, McpToolFields, McpToolOutput } from '@agimon-ai/po-web-components';

function ComputerActionMcpWidget(props: PoMcpWidgetProps) {
  const t = useT();
  return (
    <McpToolFrame {...props} title={t('computerUse.ui.interactWithApplication', 'Interact with application')}>
      <McpToolFields
        fields={[
          [t('computerUse.ui.action', 'Action'), props.args.kind],
          [t('computerUse.ui.element', 'Element'), props.args.elementRef],
          [t('computerUse.ui.direction', 'Direction'), props.args.direction],
          [t('computerUse.ui.amount', 'Amount'), props.args.amount],
        ]}
      />
      <McpToolOutput result={props.result} />
    </McpToolFrame>
  );
}

export default defineMcpWidget(ComputerActionMcpWidget);
