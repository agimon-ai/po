import { defineMcpWidget, useT, type PoMcpWidgetProps } from '@agimon-ai/po-core/web';
import { McpToolFrame, McpToolFields, McpToolOutput } from '@agimon-ai/po-web-components';

import { taskStatusLabel } from '../channel/_lib/tasksModel';
import { taskActionLabel, taskResultView } from './_lib/taskToolFormat';

function TaskMcpWidget(props: PoMcpWidgetProps) {
  const t = useT();
  const action = typeof props.args.action === 'string' ? taskActionLabel(props.args.action, t) : undefined;
  const view =
    props.phase === 'result' && props.result
      ? taskResultView(
          {
            details: props.result.structuredContent,
            output: '',
            expanded: false,
            isPartial: false,
            isError: props.result.isError === true,
          },
          t,
        )
      : undefined;
  const rows = view?.rows ?? [];
  return (
    <McpToolFrame {...props} title={t('task.ui.manageTasks', 'Manage tasks')}>
      <McpToolFields
        fields={[
          [t('task.ui.action', 'Action'), action],
          [t('task.ui.task', 'Task'), props.args.id],
          [t('task.ui.status', 'Status'), view?.status?.text],
          ...rows.map((row) => [`#${row.id} ${row.subject}`, taskStatusLabel(row.status, t)] as const),
        ]}
      />
      {rows.length === 0 ? <McpToolOutput result={props.result} /> : null}
    </McpToolFrame>
  );
}

export default defineMcpWidget(TaskMcpWidget);
