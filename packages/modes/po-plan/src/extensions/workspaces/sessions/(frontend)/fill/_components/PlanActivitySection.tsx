import { watchPanelReads, useT } from '@agimon-ai/po-core/web';
import type { WebPluginSlotProps } from '@agimon-ai/po-core/web';
import { Button, EmptyState } from '@agimon-ai/po-web-components';
import { useEffect, useState } from 'react';

import { plans } from '../../../../../../../generated/client';
import {
  formatPlanStatus,
  parsePlanStatus,
  planStampOf,
  PLAN_SAVE_STATUS_KEY,
  PLAN_STATUS_KEY,
  PLAN_STATUS_UNAVAILABLE,
} from '../../../../../../types/planApi';
import { planTab } from './PlanPanel';

/**
 * The plan group's body in the activity dock: the plan this session wrote, and
 * the way in.
 *
 * A plan is one document, so the group is one row rather than a list. The row
 * is the whole point of the group: a written plan the reader cannot open is a
 * path in a tool card, which is what this replaces.
 *
 * The session's status line carries the title and the time it was last
 * written, so the row says what the plan is and whether the agent has revised
 * it since the reader last looked. Without a live status, read only on display.
 */
export function PlanActivitySection(props: WebPluginSlotProps) {
  const { sessionId, statuses, openTransientTab, canInteract, surfaceVisible, authGeneration } = props;
  const { workspaceId, holdSessionChannels } = props;
  const denied = props.ownerLiveStatus?.authorization === 'denied';
  const key = JSON.stringify([workspaceId, sessionId, authGeneration]);
  const [saved, setSaved] = useState<{ key: string; status?: string; revoked?: boolean }>();
  const published = statuses[PLAN_STATUS_KEY];
  const needsRead = canInteract === false && published === undefined;
  useEffect(() => {
    if (denied || !sessionId || surfaceVisible === false) return;
    return watchPanelReads(
      sessionId,
      () => holdSessionChannels?.(sessionId),
      (signal, live) => {
        if (!live && !needsRead) return;
        void plans
          .session(sessionId)
          .current({ signal })
          .then((result) => {
            if (signal.aborted) return;
            if (result.status === 401 || result.status === 403) {
              setSaved({ key, revoked: true });
              return;
            }
            if (result.ok && typeof result.data?.title === 'string' && typeof result.data.writtenAt === 'string') {
              setSaved({ key, status: formatPlanStatus(result.data.title, planStampOf(result.data.writtenAt)) });
            } else if (result.status === 404) setSaved({ key });
            else setSaved((previous) => (previous?.key === key ? previous : { key, status: PLAN_STATUS_UNAVAILABLE }));
          });
      },
    );
  }, [denied, key, needsRead, sessionId, surfaceVisible, holdSessionChannels, published]);
  const t = useT();
  const current = saved?.key === key ? saved : undefined;
  if (denied || current?.revoked || (needsRead && sessionId && !current)) return null;
  const raw = published ?? current?.status;
  const view = parsePlanStatus(raw);
  const saveFailed = statuses[PLAN_SAVE_STATUS_KEY] === 'failed';
  const failedCopy = t('plan.ui.latestPlanUnavailable', 'The latest plan is unavailable.');

  if (view === undefined) {
    return (
      <EmptyState
        data-testid="activity-summary-plan"
        size="inline"
        title={
          raw === undefined ? t('plan.ui.noPlanYet', 'No plan yet') : t('plan.ui.planUnavailable', 'Plan unavailable')
        }
        description={
          raw !== undefined
            ? saveFailed
              ? failedCopy
              : undefined
            : t(
                'plan.ui.poWritesAPlanHereInPlanModeAndYouCanReadOrEditItBeforeWorkStarts',
                'Po writes a plan here in Plan mode, and you can read or edit it before work starts.',
              )
        }
      />
    );
  }

  return (
    <div data-testid="activity-plan" className="flex flex-col gap-0.5">
      <Button
        variant="ghost"
        size="card"
        data-testid="activity-plan-open"
        title={t('plan.ui.openPlan', 'open {title}', { title: view.title })}
        disabled={sessionId === null}
        onClick={() => {
          if (sessionId === null) return;
          openTransientTab(planTab());
        }}
        className="min-w-0 gap-0.5 rounded-md px-1 py-1 hover:bg-po-panel"
      >
        <span className="flex w-full min-w-0 items-center gap-1.5">
          <span
            data-testid="activity-plan-title"
            className="min-w-0 flex-1 truncate text-left text-base font-semibold text-po-hi"
          >
            {view.title}
          </span>
          {view.stamp === '' ? null : (
            <span data-testid="activity-plan-stamp" className="shrink-0 text-sm tabular-nums text-po-dim">
              {view.stamp}
            </span>
          )}
        </span>
      </Button>
      {saveFailed ? <p className="px-1 text-sm text-po-dim">{failedCopy}</p> : null}
      {sessionId !== null && canInteract !== false ? (
        <p className="px-1 text-sm leading-relaxed text-po-dim">
          {t(
            'plan.ui.openToReadOrEditTheAgentReadsWhatYouSave',
            'open to read or edit; the agent reads what you save.',
          )}
        </p>
      ) : null}
    </div>
  );
}
