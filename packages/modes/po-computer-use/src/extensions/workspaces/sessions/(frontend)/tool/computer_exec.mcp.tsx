import { useT } from '@agimon-ai/po-core/web';
import { defineMcpWidget, type PoMcpWidgetProps } from '@agimon-ai/po-core/web';
import { McpToolFrame, McpToolFields, McpToolOutput } from '@agimon-ai/po-web-components';

function ComputerExecMcpWidget(props: PoMcpWidgetProps) {
  const t = useT();
  return (
    <McpToolFrame {...props} title={t('computerUse.ui.runApplicationScript', 'Run application script')}>
      <McpToolFields fields={[[t('computerUse.ui.script', 'Script'), props.args.scriptPath]]} />
      <McpToolOutput result={props.result} />
    </McpToolFrame>
  );
}

export default defineMcpWidget(ComputerExecMcpWidget);
