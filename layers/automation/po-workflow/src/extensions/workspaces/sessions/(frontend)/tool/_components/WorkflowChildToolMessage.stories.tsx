/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * looking for a bare `const meta`, so the export is not named at the point of
 * definition. The props come from the contracts package's own testing fixture.
 */
import { toolMessagePropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import type { ReactNode } from 'react';

import {
  ARTIFACTS,
  CHILDREN,
  childJson,
  FAILED_CHILD,
  REPORT_ARGS,
  RUNNING_CHILD,
  SPAWN_ARGS,
} from './workflowChildTool.fixtures';
import { WorkflowChildToolMessage } from './WorkflowChildToolMessage';

const props = (overrides: Parameters<typeof toolMessagePropsFixture>[0]) => toolMessagePropsFixture(overrides).props;

function State({ caption, children }: { caption: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-2">
      <span className="text-2xs text-po-dim uppercase tracking-widest">{caption}</span>
      {children}
    </div>
  );
}

const meta = {
  title: 'Workflow/WorkflowChildToolMessage',
  component: WorkflowChildToolMessage,
  tags: ['style-system'],
};

export default meta;

export const Playground = {
  render: () => (
    <div className="flex flex-col gap-6 bg-po-bg p-6">
      <State caption="workflow_spawn_child · started">
        <WorkflowChildToolMessage
          {...props({ toolName: 'workflow_spawn_child', args: SPAWN_ARGS, result: childJson(RUNNING_CHILD) })}
        />
      </State>
      <State caption="workflow_spawn_child · running">
        <WorkflowChildToolMessage {...props({ toolName: 'workflow_spawn_child', args: SPAWN_ARGS, running: true })} />
      </State>
      <State caption="workflow_child_status · a failed child">
        <WorkflowChildToolMessage
          {...props({
            toolName: 'workflow_child_status',
            args: { invocationId: FAILED_CHILD.invocationId },
            result: childJson(FAILED_CHILD),
          })}
        />
      </State>
      <State caption="workflow_children · criteria and invocations">
        <WorkflowChildToolMessage
          {...props({ toolName: 'workflow_children', args: {}, result: childJson(CHILDREN) })}
        />
      </State>
      <State caption="workflow_report_criteria · reported">
        <WorkflowChildToolMessage
          {...props({ toolName: 'workflow_report_criteria', args: REPORT_ARGS, result: childJson(null) })}
        />
      </State>
      <State caption="workflow_review_artifacts · the snapshot">
        <WorkflowChildToolMessage
          {...props({ toolName: 'workflow_review_artifacts', args: {}, result: childJson(ARTIFACTS) })}
        />
      </State>
      <State caption="failed · spawn refused">
        <WorkflowChildToolMessage
          {...props({
            toolName: 'workflow_spawn_child',
            args: { job: 'deploy', prompt: 'Deploy it.' },
            result: childJson({ error: 'Job deploy is not a child job of this workflow.' }),
            isError: true,
          })}
        />
      </State>
    </div>
  ),
};
