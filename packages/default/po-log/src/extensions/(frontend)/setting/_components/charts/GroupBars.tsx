import { useLocale, useT } from '@agimon-ai/po-core/web';
import { ActivityIcon, Badge, Button, EmptyState } from '@agimon-ai/po-web-components';
import { useState } from 'react';

import { resolveSessionKey, type SessionKeyResolution } from '../../../../../types/sessionKey';
import type { MetricsDimension, MetricsGroup } from '../../../../../types/webMetrics';
import { barFraction, formatTokens, seriesMax } from '../../_lib/chartScale';

const PREVIEW_GROUPS = 5;

export interface GroupBarsProps {
  groups: readonly MetricsGroup[];
  totalTokens?: number;
  totalCount?: number;
  dimension?: MetricsDimension;
  sessionKeyIndex?: ReadonlyMap<string, SessionKeyResolution>;
  focus?: string;
  onFocus?: (key: string) => void;
}

/** Rank recorded consumers; an unknown attribution is not a selectable model. */
export function GroupBars({
  groups,
  totalTokens,
  totalCount,
  dimension,
  sessionKeyIndex,
  focus,
  onFocus,
}: GroupBarsProps) {
  const translate = useT();
  const locale = useLocale();
  const [expanded, setExpanded] = useState(false);
  const sorted = [...groups].sort((a, b) => b.totalTokens - a.totalTokens || a.key.localeCompare(b.key));
  const rows = expanded ? sorted : sorted.slice(0, PREVIEW_GROUPS);
  const max = totalTokens ?? seriesMax(groups.map((group) => group.totalTokens));
  const remaining = sorted.length - rows.length;

  return (
    <div className="flex flex-col gap-3">
      {groups.length === 0 ? (
        <EmptyState
          size="compact"
          icon={<ActivityIcon />}
          title={translate('log.ui.noGroupedUsage', 'No grouped usage')}
          description={translate(
            'log.ui.nothingWasRecordedForThisSelection',
            'Nothing was recorded for this selection.',
          )}
        />
      ) : null}
      <ul id="group-list" className="flex flex-col gap-1" data-testid="metrics-group-bars">
        {rows.map((group) => {
          const selected = focus === group.key;
          const unknown = group.key === 'unknown' || group.key === '';
          const canFocus = onFocus !== undefined && !unknown;
          const percentage = barFraction(group.totalTokens, max) * 100;
          const sessionMatch =
            !unknown && dimension === 'session' && sessionKeyIndex !== undefined
              ? resolveSessionKey(group.key, sessionKeyIndex)
              : undefined;
          const primaryLabel = unknown
            ? translate('log.ui.unattributed', 'Unattributed')
            : sessionMatch?.kind === 'match'
              ? sessionMatch.session.name
              : group.key;
          const sessionSubline =
            sessionMatch?.kind === 'match'
              ? translate('log.ui.liveNameMatchesKey', 'Live name matches this key · {detail}', {
                  detail: [sessionMatch.key, sessionMatch.session.workspace, sessionMatch.session.status]
                    .filter((part): part is string => part !== undefined && part !== '')
                    .join(' · '),
                })
              : sessionMatch?.kind === 'collision'
                ? translate(
                    'log.ui.multipleLiveSessionsMatchKey',
                    'Multiple live sessions match this key (name omitted)',
                  )
                : sessionMatch?.kind === 'unmatched'
                  ? translate('log.ui.endedOrOtherSession', 'Ended or other session')
                  : undefined;

          const row = (
            <>
              <span className="flex items-start justify-between gap-3">
                <span className="flex min-w-0 flex-wrap items-center gap-2 text-left">
                  <span className="min-w-0 break-all font-medium text-po-hi" title={group.key}>
                    {primaryLabel}
                  </span>
                  {sessionMatch?.kind === 'match' ? (
                    <Badge tone="green">{translate('log.ui.keyMatch', 'Key match')}</Badge>
                  ) : null}
                  {selected ? (
                    <Badge tone="blue">{translate('log.ui.filtered', 'Filtered')}</Badge>
                  ) : canFocus ? (
                    <span className="text-xs font-medium text-po-dim opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100">
                      {translate('log.ui.filter', 'Filter')}
                    </span>
                  ) : null}
                </span>
                <span
                  className="shrink-0 text-right font-semibold tabular-nums text-po-hi"
                  title={String(group.totalTokens)}
                >
                  {formatTokens(group.totalTokens, { locale, translate })}
                </span>
              </span>
              {sessionSubline === undefined ? null : (
                <span className="mt-1 block text-left text-xs text-po-dim">{sessionSubline}</span>
              )}
              <span aria-hidden="true" className="mt-2 block h-1.5 overflow-hidden rounded-full bg-po-border">
                <span
                  className={`block h-full rounded-full ${unknown ? 'bg-po-yellow' : 'bg-po-blue'}`}
                  style={{ width: `${percentage}%` }}
                />
              </span>
              <span className="mt-2 flex flex-wrap items-center justify-between gap-2 text-sm text-po-dim">
                <span>
                  {totalTokens !== undefined && max > 0
                    ? translate('log.ui.percentOfTotal', '{percentage}% of total', {
                        percentage: percentage.toFixed(1),
                      })
                    : translate('log.ui.relativeTokenVolume', 'Relative token volume')}
                </span>
                <span className={group.issueCount > 0 || group.failed ? 'text-po-yellow' : 'text-po-dim'}>
                  {group.failed ? translate('log.ui.failed', 'Failed · ') : ''}
                  {group.issueCount === 1
                    ? translate('log.ui.issueCountOne', '{count} issue', {
                        count: formatTokens(group.issueCount, { locale, translate }),
                      })
                    : translate('log.ui.issueCount', '{count} issues', {
                        count: formatTokens(group.issueCount, { locale, translate }),
                      })}
                </span>
              </span>
            </>
          );
          return (
            <li key={group.key}>
              {canFocus ? (
                <button
                  type="button"
                  onClick={() => onFocus?.(selected ? '' : group.key)}
                  aria-pressed={selected}
                  aria-label={translate('log.ui.filterTo', 'Filter to {name}', { name: primaryLabel })}
                  data-testid={`metrics-group-${group.key}`}
                  className={`group block w-full rounded-md p-3 text-base hover:bg-po-tint-blue focus-visible:outline focus-visible:outline-2 focus-visible:outline-po-blue ${selected ? 'bg-po-tint-blue' : ''}`}
                >
                  {row}
                </button>
              ) : (
                <div className="rounded-md p-3 text-base">{row}</div>
              )}
            </li>
          );
        })}
      </ul>
      {groups.length > 0 ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-sm text-po-dim" data-testid="metrics-groups-caption">
            {totalCount !== undefined
              ? translate(
                  'log.ui.showingReturnedGroupsTotal',
                  'Showing {visible} of {returned} returned groups ({total} total)',
                  {
                    visible: rows.length,
                    returned: sorted.length,
                    total: formatTokens(totalCount, { locale, translate }),
                  },
                )
              : translate('log.ui.showingReturnedGroups', 'Showing {visible} of {returned} returned groups', {
                  visible: rows.length,
                  returned: sorted.length,
                })}
          </p>
          {sorted.length > PREVIEW_GROUPS ? (
            <Button
              variant="ghost"
              size="sm"
              className="min-h-11"
              onClick={() => setExpanded(!expanded)}
              aria-expanded={expanded}
              aria-controls="group-list"
              data-testid="metrics-groups-toggle"
            >
              {expanded
                ? translate('log.ui.showTop5', 'Show top 5')
                : translate('log.ui.showNMore', 'Show {count} more', { count: remaining })}
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
