import { useT } from '@agimon-ai/po-core/web';
import { defineMcpWidget, type PoMcpWidgetProps } from '@agimon-ai/po-core/web';
import { McpToolFrame, McpToolFields, McpToolOutput } from '@agimon-ai/po-web-components';

function BashMcpWidget(props: PoMcpWidgetProps) {
  const t = useT();
  return (
    <McpToolFrame {...props} title={t('runner.ui.runCommandLabel', 'Run command')}>
      <McpToolFields
        fields={[
          [t('runner.ui.nameLabel', 'Name'), props.args.name],
          [t('runner.ui.commandLabel', 'Command'), props.args.command],
          [t('runner.ui.backgroundLabel', 'Background'), props.args.background],
          [t('runner.ui.timeoutLabel', 'Timeout'), props.args.timeout],
        ]}
      />
      <McpToolOutput result={props.result} />
    </McpToolFrame>
  );
}

export default defineMcpWidget(BashMcpWidget);
