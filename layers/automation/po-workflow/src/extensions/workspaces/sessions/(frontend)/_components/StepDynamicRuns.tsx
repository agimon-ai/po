import { useT } from '@agimon-ai/po-core/web';
import type { WebPluginSlotProps } from '@agimon-ai/po-core/web';
import { ChevronDownIcon, ChevronRightIcon } from '@agimon-ai/po-web-components';
import { useStore } from '@tanstack/react-store';
import { useState } from 'react';

import { childRequest } from '../_lib/dynamicChild';
import { dynamicWorkflowRunsChannel, dynamicWorkflows } from '../_lib/dynamicWorkflowStore';
import { useDynamicChannel } from '../_lib/useDynamicChannel';
import { stepRunsSummary } from './dynamicWorkflowPresentation';
import { DynamicWorkflowView } from './DynamicWorkflowView';

export function useHeldDynamicRuns(hold: WebPluginSlotProps['holdSessionChannels'], ids: readonly string[]) {
  useDynamicChannel(dynamicWorkflowRunsChannel, hold, ids);
}
function useStepRuns(stepSessionId: string) {
  return useStore(dynamicWorkflows.store, (state) => dynamicWorkflows.select(state, stepSessionId));
}

/** The step row's second line in the Workflows tree; nothing when the step's agent never fanned out. */
export function StepDynamicRunsNote({ stepSessionId }: { stepSessionId: string }) {
  const t = useT();
  const snapshot = useStepRuns(stepSessionId);
  const runs = snapshot?.runs ?? [];
  const others = snapshot?.unlinkedAgents;
  if (!runs.length && !others?.length) return null;
  const summary = stepRunsSummary(runs, t);
  return (
    <span data-testid={`step-dynamic-note-${stepSessionId}`} className="truncate pl-5 text-sm text-po-dim">
      {runs.length
        ? summary.text
        : t('workflow.ui.otherAgents', 'Other agents in this session ({count})', { count: others?.length ?? 0 })}
      {summary.failed > 0 && (
        <span className="text-po-red">
          {' '}
          · {summary.failed} {t('workflow.ui.failed.lowercase', 'failed')}
        </span>
      )}
    </span>
  );
}

/**
 * The dynamic workflows a customRun step's agent started, under that step's transcript. It folds
 * to one summary row so the conversation keeps the room; open, the runs share the panel with it.
 */
export function StepDynamicRuns({
  stepSessionId,
  holdSessionChannels,
  openSession,
  surfaceVisible,
}: Pick<WebPluginSlotProps, 'holdSessionChannels' | 'openSession' | 'surfaceVisible'> & { stepSessionId: string }) {
  const t = useT();
  const snapshot = useStepRuns(stepSessionId);
  const runs = snapshot?.runs ?? [];
  const others = snapshot?.unlinkedAgents;
  const [open, setOpen] = useState(false);
  useHeldDynamicRuns(surfaceVisible === false ? undefined : holdSessionChannels, [stepSessionId]);
  if (!snapshot)
    return (
      <output className="text-sm text-po-dim">
        {holdSessionChannels
          ? t('workflow.ui.loadingAgents', 'Loading agent activity…')
          : t('workflow.ui.unsupportedAgents', 'Agent activity unavailable on this host.')}
      </output>
    );
  if (!runs.length && !others?.length) return null;
  const summary = stepRunsSummary(runs, t);
  return (
    <section
      data-testid="step-dynamic-runs"
      aria-label={t('workflow.ui.dynamicWorkflows.lowercase', 'dynamic workflows')}
      className={`flex flex-col border-t border-po-border ${open ? 'min-h-0 flex-1' : 'shrink-0'}`}
    >
      <button
        type="button"
        data-testid="step-dynamic-runs-toggle"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="flex w-full shrink-0 cursor-pointer items-center gap-2 rounded px-2 py-2 text-left hover:bg-po-panel"
      >
        {open ? (
          <ChevronDownIcon className="h-2.5 w-2.5 shrink-0 text-po-faint" />
        ) : (
          <ChevronRightIcon className="h-2.5 w-2.5 shrink-0 text-po-faint" />
        )}
        {runs.length > 0 && (
          <span className="text-base font-semibold text-po-hi">
            {t('workflow.ui.dynamicWorkflows', 'Dynamic workflows')}
          </span>
        )}
        <span className="min-w-0 flex-1 truncate text-sm text-po-dim">
          {runs.length
            ? summary.text
            : t('workflow.ui.otherAgents', 'Other agents in this session ({count})', { count: others?.length ?? 0 })}
          {summary.failed > 0 && (
            <span className="text-po-red">
              {' '}
              · {summary.failed} {t('workflow.ui.failed.lowercase', 'failed')}
            </span>
          )}
        </span>
      </button>
      {open && (
        <div className="min-h-0 flex-1 overflow-y-auto">
          <DynamicWorkflowView
            runs={runs}
            unlinkedAgents={others}
            onOpenAgent={(id, session) => openSession?.(stepSessionId, { transientTab: childRequest(id, session) })}
          />
        </div>
      )}
    </section>
  );
}
