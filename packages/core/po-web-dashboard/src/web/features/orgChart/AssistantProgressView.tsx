import type { AssistantActionRef, AssistantProgress } from '@agimon-ai/po-core/apiContracts';
import { useT } from '@agimon-ai/po-core/web';
import { Button } from '@agimon-ai/po-web-components';
import { useState } from 'react';

import type { OrgPositionResult } from '../../lib/orgChartGraph';

export function resultText(result: OrgPositionResult | undefined, t: ReturnType<typeof useT>): string | undefined {
  if (!result) return undefined;
  const { health, objective, more } = result;
  const healths = {
    blocked: t('webDashboard.orgChart.canvas.healthBlocked', 'Blocked'),
    falling: t('webDashboard.orgChart.canvas.healthFalling', 'Falling'),
    unknown: t('webDashboard.orgChart.canvas.healthUnknown', 'Needs a number'),
    steady: t('webDashboard.orgChart.canvas.healthSteady', 'On track'),
  };
  if (!objective) return healths[health];
  const { measure, unit, target, value } = objective;
  return [
    healths[health],
    value === undefined
      ? t('webDashboard.orgChart.canvas.numberUnknown', '{measure}: no proven number, target {target} {unit}', {
          measure,
          target,
          unit,
        })
      : t('webDashboard.orgChart.canvas.number', '{measure}: {value} of {target} {unit}', {
          measure,
          value,
          target,
          unit,
        }),
    more === undefined ? undefined : t('webDashboard.orgChart.canvas.moreObjectives', '+{count} more', { count: more }),
  ]
    .filter(Boolean)
    .join(' · ');
}

function coverage(progress: AssistantProgress, t: ReturnType<typeof useT>) {
  if (progress.coverage === 'partial') return t('webDashboard.orgChart.partialProgress', 'Partial progress');
  if (progress.coverage === 'unavailable') return t('webDashboard.orgChart.noProgress', 'Progress unavailable');
  return undefined;
}

export function ProgressLine({ progress }: { progress: AssistantProgress | undefined }) {
  const t = useT();
  if (!progress) return null;
  const count = progress.outstanding.actionRefs.filter(
    (ref) => ref.kind === 'approval' || ref.kind === 'user_feedback' || (ref.kind === 'blocker' && ref.canResolve),
  ).length;
  return (
    <span className="flex min-w-0 items-center gap-1 text-xs text-po-text">
      <span className="truncate">
        {coverage(progress, t) ??
          t('webDashboard.orgChart.progressLine', '{done} completed today · {waiting} waiting', {
            done: progress.today.completedTasks,
            waiting: progress.outstanding.awaitingReturn,
          })}
      </span>
      {count && progress.coverage !== 'unavailable' ? (
        <span className="shrink-0 rounded-md bg-po-panel px-2 py-1 font-medium">
          {count === 1
            ? t('webDashboard.orgChart.needsYou', '{count} needs you', { count })
            : t('webDashboard.orgChart.needYou', '{count} need you', { count })}
        </span>
      ) : null}
    </span>
  );
}

export function ProgressDetail({
  progress,
  result,
  open,
}: {
  progress: AssistantProgress;
  result: OrgPositionResult | undefined;
  open: ((ref: AssistantActionRef) => void) | undefined;
}) {
  const t = useT();
  const [weekly, setWeekly] = useState(false);
  const window = weekly ? progress.thisWeek : progress.today;
  const { actionRefs, inProgress, awaitingReturn, delegationSummaries } = progress.outstanding;
  const primary = actionRefs.find((ref) => 'expectedRevision' in ref);
  const refs = primary ? [primary, ...actionRefs.filter((ref) => ref !== primary)] : actionRefs;
  return (
    <section className="space-y-4 rounded-xl border border-po-border bg-po-panel p-4 text-sm text-po-text">
      {coverage(progress, t)}
      {refs.map((ref) => {
        if (ref.kind === 'measurement_unavailable') return null;
        const delegation = ref.kind === 'delegation';
        const id = delegation ? ref.taskId : ref.id;
        const label = delegation ? (delegationSummaries.find((task) => task.taskId === id)?.title ?? id) : ref.title;
        return (
          <div
            key={JSON.stringify([ref.kind, ref.sessionId, id])}
            className={ref === primary ? 'space-y-2 rounded-lg bg-po-tint-magenta p-3' : 'space-y-1'}
          >
            <h3 className="font-semibold text-po-hi">{label}</h3>
            {delegation ? null : (
              <p className="break-words">
                {[
                  ...(ref.details ?? []).map(({ label, value }) => `${label}: ${value}`),
                  t('webDashboard.orgChart.revision', 'Revision {revision}', { revision: ref.expectedRevision }),
                ].join(' · ')}
              </p>
            )}
            {open ? (
              <Button
                variant={ref === primary ? 'primary' : 'ghost'}
                className="min-h-11 w-full"
                onClick={() => open(ref)}
              >
                {delegation
                  ? t('webDashboard.orgChart.openSession', 'Open session')
                  : t('webDashboard.orgChart.reviewRequest', 'Review request')}
              </Button>
            ) : null}
          </div>
        );
      })}
      {progress.coverage !== 'unavailable' ? (
        <>
          <div role="group" aria-label={t('webDashboard.orgChart.period', 'Progress period')} className="flex gap-1">
            {[false, true].map((week) => (
              <Button
                key={String(week)}
                className="min-h-11 flex-1 aria-pressed:bg-po-tint-teal aria-pressed:underline"
                variant={weekly === week ? 'subtle' : 'ghost'}
                aria-pressed={weekly === week}
                onClick={() => setWeekly(week)}
              >
                {week ? t('webDashboard.orgChart.week', 'This week') : t('webDashboard.orgChart.today', 'Today')}
              </Button>
            ))}
          </div>
          <dl aria-live="polite" className="grid grid-cols-2 gap-3">
            <div>
              <dt>{t('webDashboard.orgChart.completed', 'Completed tasks')}</dt>
              <dd className="text-2xl font-semibold text-po-hi">{window.completedTasks}</dd>
            </div>
            <div>
              <dt>{t('webDashboard.orgChart.credits', 'Routine credits')}</dt>
              <dd className="text-2xl font-semibold text-po-hi">{window.verifiedRoutineCredits}</dd>
            </div>
          </dl>
          <p>
            {t('webDashboard.orgChart.outstanding', '{inProgress} in progress · {awaitingReturn} awaiting return', {
              inProgress,
              awaitingReturn,
            })}
          </p>
        </>
      ) : null}
      {result || actionRefs.some((ref) => ref.kind === 'measurement_unavailable') ? (
        <div className="space-y-1 border-t border-po-border pt-3">
          <h3 className="font-semibold text-po-hi">{t('webDashboard.orgChart.objective', 'Objective')}</h3>
          <p>{resultText(result, t) ?? t('webDashboard.orgChart.canvas.healthUnknown', 'Needs a number')}</p>
        </div>
      ) : null}
    </section>
  );
}
