import { defineMcpWidget, useT, type PoMcpWidgetProps } from '@agimon-ai/po-core/web';
import { McpToolFrame, McpToolFields, McpToolOutput } from '@agimon-ai/po-web-components';

function LoadSkillMcpWidget(props: PoMcpWidgetProps) {
  const t = useT();
  return (
    <McpToolFrame {...props} title={t('skill.mcp.loadSkill', 'Load skill')}>
      <McpToolFields fields={[[t('skill.mcp.skill', 'Skill'), props.args.name]]} />
      <McpToolOutput result={props.result} />
    </McpToolFrame>
  );
}

export default defineMcpWidget(LoadSkillMcpWidget);
