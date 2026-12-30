import { useT } from '@agimon-ai/po-core/web';
import {
  ChevronDownIcon,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  LoaderIcon,
} from '@agimon-ai/po-web-components';
import { useStore } from '@tanstack/react-store';

import type { ArtifactSourcePanelProps } from '../../../../../../types/artifactSource';
import {
  type ArtifactRun,
  type ArtifactRunFile,
  type ArtifactRunState,
  artifactFileLabel,
  artifactRunStatus,
  artifactRunSummary,
  isArtifactRunOpen,
  workflowArtifactRuns,
} from '../../_lib/workflowArtifactSource';
import { setArtifactRunOpen, workflows } from '../../_lib/workflowsStore';

const STATE_TONE: Record<ArtifactRunState, string> = {
  waiting: 'text-po-magenta',
  running: 'text-po-green',
  failed: 'text-po-red',
  stopped: 'text-po-dim',
  done: 'text-po-dim',
};
const TRIGGER =
  'group flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-md text-left hover:bg-po-rail focus-visible:ring-2 focus-visible:ring-po-green focus-visible:outline-none focus-visible:ring-inset';
const CHEVRON =
  'size-4 shrink-0 text-po-dim transition-transform group-data-[state=open]:rotate-180 motion-reduce:transition-none';

/** The Artifacts face's Workflows section: one row per run that opens to its files, then its logs and working files. */
export function WorkflowsBody({ sessionId, items, now, query, Row }: ArtifactSourcePanelProps) {
  const runs = useStore(workflows.store, (state) => workflows.select(state, sessionId).runs);
  const chosen = useStore(workflows.store, (state) => workflows.select(state, sessionId).artifactRunsOpen);
  const view = workflowArtifactRuns(runs, items, sessionId, query);
  if (view.length === 0) return null;
  return (
    <ul className="flex flex-col divide-y divide-po-border-soft">
      {view.map((run, index) => (
        <RunRow
          key={run.key}
          run={run}
          now={now}
          searching={query.trim() !== ''}
          open={isArtifactRunOpen(run.key, index, chosen, query)}
          onOpenChange={(open) => setArtifactRunOpen(sessionId, run.key, open)}
          Row={Row}
        />
      ))}
    </ul>
  );
}

function RunRow({
  run,
  now,
  searching,
  open,
  onOpenChange,
  Row,
}: {
  run: ArtifactRun;
  now: number;
  searching: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  Row: ArtifactSourcePanelProps['Row'];
}) {
  const t = useT();
  const status = artifactRunStatus(run, t);
  const heading = (
    <span className="flex min-w-0 flex-1 flex-col gap-0.5">
      <span className="flex min-w-0 flex-wrap items-baseline gap-x-2">
        <span title={run.name} className="min-w-0 text-base font-semibold break-words text-po-hi">
          {run.title}
        </span>
        {run.state && status ? (
          <span className={`text-sm font-semibold ${STATE_TONE[run.state]}`}>{status}</span>
        ) : null}
      </span>
      <span className="text-sm text-po-dim">{artifactRunSummary(run, now, t)}</span>
    </span>
  );
  const upcoming =
    run.upcoming === 0
      ? undefined
      : run.upcoming === 1
        ? t('workflow.artifacts.upcomingOne', '1 more file to come')
        : t('workflow.artifacts.upcomingMany', '{count} more files to come', { count: run.upcoming });
  if (run.results.length + run.other.length === 0 && upcoming === undefined)
    return (
      <li data-testid={`workflow-artifacts-${run.key}`} className="flex px-2 py-2.5">
        {heading}
      </li>
    );
  const rows = (files: readonly ArtifactRunFile[]) =>
    files.map((file) => <FileRow key={file.item.path} file={file} Row={Row} />);
  return (
    <li data-testid={`workflow-artifacts-${run.key}`}>
      <Collapsible open={open} onOpenChange={onOpenChange}>
        <CollapsibleTrigger className={`${TRIGGER} px-2 py-2.5`}>
          {heading}
          <ChevronDownIcon aria-hidden className={CHEVRON} />
        </CollapsibleTrigger>
        <CollapsibleContent>
          <div className="flex flex-col pb-2">
            {rows(run.results)}
            {upcoming ? <p className="px-3 py-2 text-sm text-po-dim">{upcoming}</p> : null}
            {run.other.length === 0 ? null : run.results.length === 0 || searching ? (
              // With no results, the log is what the person came for; a search shows every match.
              rows(run.other)
            ) : (
              <Collapsible>
                <CollapsibleTrigger className={`${TRIGGER} h-11 px-3`}>
                  <span className="min-w-0 flex-1 text-base text-po-dim">
                    {t('workflow.artifacts.logsAndWork', 'Logs and working files')}
                  </span>
                  <span className="text-sm text-po-dim">{run.other.length}</span>
                  <ChevronDownIcon aria-hidden className={CHEVRON} />
                </CollapsibleTrigger>
                <CollapsibleContent>{rows(run.other)}</CollapsibleContent>
              </Collapsible>
            )}
          </div>
        </CollapsibleContent>
      </Collapsible>
    </li>
  );
}

function FileRow({ file, Row }: { file: ArtifactRunFile; Row: ArtifactSourcePanelProps['Row'] }) {
  const t = useT();
  return (
    <Row
      item={file.item}
      label={artifactFileLabel(file, t)}
      icon={file.activity === 'writing' ? RunningIcon : undefined}
      badge={
        file.activity === 'writing' ? (
          <span className="text-sm text-po-green">{t('workflow.ui.writing', 'Writing')}</span>
        ) : file.activity === 'review' ? (
          <span className="rounded-md border border-po-edge-magenta bg-po-tint-magenta px-1.5 text-sm font-semibold text-po-magenta">
            {t('workflow.ui.review', 'Review')}
          </span>
        ) : undefined
      }
    />
  );
}

function RunningIcon({ className }: { className?: string }) {
  return (
    <LoaderIcon aria-hidden className={`${className ?? ''} animate-spin !text-po-green motion-reduce:animate-none`} />
  );
}
