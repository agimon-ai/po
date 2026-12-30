import { useRef } from 'react';

import type { SubagentRun, TaskRunTarget } from '../../../../../types/webSubagents';
import { agentRunLabel } from '../_lib/format';

export interface TaskRunProps {
  run: SubagentRun;
  task: NonNullable<TaskRunTarget['taskContext']>;
  onBack: () => void;
  onThread?: () => void;
  handoffComposerDraft?: (text: string) => void;
}

export function useTaskRun(
  { run, task, handoffComposerDraft }: TaskRunProps,
  t: (key: string, fallback: string, values?: Record<string, string>) => string,
) {
  const handedOff = useRef(false);
  const failed = run.state === 'failed';
  const status = {
    running: t('team.ui.taskRunBusy', 'In progress'),
    queued: t('team.ui.queued', 'Queued'),
    done: t('team.ui.done', 'Done'),
    failed: t('team.ui.failed', 'Failed'),
    stopped: t('team.ui.stopped', 'Stopped'),
  }[run.state];
  const draft =
    failed && task.followUpDraft.trim() && handoffComposerDraft
      ? () => {
          if (handedOff.current) return;
          handedOff.current = true;
          handoffComposerDraft(task.followUpDraft);
        }
      : undefined;
  // The run has no addressable events. Show only the actual current section.
  const lines = run.promptWithheld
    ? []
    : run.state === 'running'
      ? [...run.tail.slice(-4), ...(run.currentTool ? ['●　' + run.currentTool] : [])]
      : run.state === 'done' && run.summary
        ? [run.summary]
        : [];
  return {
    agent: agentRunLabel(run),
    status: t('team.ui.taskRunStatus', 'Task {ref} · {status}', { ref: task.taskRef, status }),
    failed,
    lines,
    draft,
  };
}
