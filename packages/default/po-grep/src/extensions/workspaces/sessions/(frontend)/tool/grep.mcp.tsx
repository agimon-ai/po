import { defineMcpWidget, useT, type PoMcpWidgetProps } from '@agimon-ai/po-core/web';
import { McpToolFrame, McpToolFields, McpToolOutput } from '@agimon-ai/po-web-components';

function GrepMcpWidget(props: PoMcpWidgetProps) {
  const t = useT();
  return (
    <McpToolFrame {...props} title={t('grep.ui.mcpTitle', 'Search file contents')}>
      <McpToolFields
        fields={[
          [t('grep.ui.mcpPattern', 'Pattern'), props.args.pattern],
          [t('grep.ui.mcpPath', 'Path'), props.args.path],
          [t('grep.ui.mcpGlob', 'Glob'), props.args.glob],
          [t('grep.ui.mcpIgnorecase', 'Ignore case'), props.args.ignoreCase],
          [t('grep.ui.mcpLimit', 'Limit'), props.args.limit],
        ]}
      />
      <McpToolOutput result={props.result} />
    </McpToolFrame>
  );
}

export default defineMcpWidget(GrepMcpWidget);
