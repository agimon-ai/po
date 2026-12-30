import { t, useT } from '@agimon-ai/po-core/web';
import { CheckIcon, EmptyState, SearchIcon } from '@agimon-ai/po-web-components';
import { useState } from 'react';

import { groupIssues, type IssueGroup } from '../../../../types/issueGrouping';
import type { IssuesView, MetricsTool } from '../../../../types/webMetrics';
import { barFraction } from '../_lib/chartScale';

/**
 * What is actually going wrong, ranked by how often.
 *
 * A count of 69 issues tells nobody what to change. The same 69 collapsed into
 * "this spawn failed 20 times, this hook failed 3" is a work list, so the
 * ranked bar is the primary view here and the totals are context beside it.
 *
 * Each bar expands to the incidents behind it, because the row states the
 * problem and the reader still needs the session, model, and timestamps to go
 * and look at one.
 */

function countRows(counts: Record<string, number>): [string, number][] {
  return Object.entries(counts).sort(([, left], [, right]) => right - left);
}

/** A short, human label for a problem; the detail can be a whole command line. */
function titleOf(group: IssueGroup): string {
  if (group.errorType !== null) return group.errorType;
  if (group.tool !== null) return t('log.ui.toolFailed', '{tool} failed', { tool: group.tool });
  return group.category;
}

interface IssueRowProps {
  group: IssueGroup;
  max: number;
  tools: readonly MetricsTool[];
}

function IssueRow({ group, max, tools }: IssueRowProps) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const width = `${(barFraction(group.occurrences, max) * 100).toFixed(2)}%`;
  const calls = tools.find((tool) => tool.name === group.tool)?.calls;

  return (
    <li className="flex flex-col rounded-md border border-po-border">
      <div className="relative">
        <span
          aria-hidden="true"
          className="absolute bottom-0 left-0 h-1 rounded-xs bg-po-yellow/40"
          style={{ width }}
        />
        <button
          type="button"
          onClick={() => setOpen(!open)}
          aria-expanded={open}
          data-testid={`metrics-issue-${group.key}`}
          className="relative flex min-h-11 w-full flex-wrap items-start gap-3 rounded-md px-3 py-2.5 text-left text-base hover:bg-po-tint-blue focus-visible:outline focus-visible:outline-2 focus-visible:outline-po-blue"
        >
          <span className="w-8 shrink-0 text-right font-semibold text-po-yellow">{group.occurrences}</span>
          <span className="min-w-24 max-w-48 shrink-0 break-words font-medium text-po-hi">{titleOf(group)}</span>
          <span className="min-w-40 flex-1 break-words text-po-dim">{group.detail}</span>
          {calls === undefined ? null : (
            <span className="shrink-0 text-po-dim">
              {t('log.ui.tokenSamples', '{count} token samples', { count: calls })}
            </span>
          )}
        </button>
      </div>

      {open ? (
        <div className="flex flex-col gap-1 px-3 py-3 text-base" data-testid={`metrics-issue-body-${group.key}`}>
          <div className="flex flex-wrap gap-x-3 gap-y-1 text-sm text-po-dim">
            <span>
              {t('log.ui.category', 'category')} {group.category}
            </span>
            {group.tool === null ? null : (
              <span>
                {t('log.ui.tool', 'tool')} {group.tool}
              </span>
            )}
            {group.errorType === null ? null : (
              <span>
                {t('log.ui.error', 'error')} {group.errorType}
              </span>
            )}
            {group.statusCode === null ? null : (
              <span>
                {t('log.ui.status', 'status')} {group.statusCode}
              </span>
            )}
            {group.agentName === null ? null : (
              <span>
                {t('log.ui.agent', 'agent')} {group.agentName}
              </span>
            )}
            {group.model === null ? null : (
              <span>
                {t('log.ui.model', 'model')} {group.model}
              </span>
            )}
            <span>
              {t('log.ui.lastSeen', 'last seen')} {group.lastSeen}
            </span>
          </div>
          <span className="break-words text-po-dim">{group.detail}</span>
          <ul className="flex flex-col gap-1 text-sm text-po-dim">
            {group.members.map((member, index) => (
              <li key={`${member.timestamp}-${String(index)}`} className="flex flex-wrap gap-x-2">
                <span>{member.timestamp}</span>
                <span>{member.level}</span>
                <span>
                  {member.occurrenceCount}
                  {'\u00d7'}
                </span>
                <span className="min-w-0 truncate">{member.message}</span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </li>
  );
}

export interface IssuesDetailProps {
  /** Comparable metrics count, omitted when issue analysis has a broader filter. */
  summaryCount?: number;
  view: IssuesView;
  /** Token-attributed tool calls provide context, not a failure-rate denominator. */
  tools: readonly MetricsTool[];
}

export function IssuesDetail({ view, tools, summaryCount }: IssuesDetailProps) {
  const t = useT();
  const groups = groupIssues(view.samples);
  const max = groups[0]?.occurrences ?? 0;
  const callsByTool = new Map(tools.map((tool) => [tool.name, tool.calls]));

  return (
    <div className="flex flex-col gap-3">
      {summaryCount !== undefined && summaryCount !== view.totalIssues ? (
        <p
          className="rounded-md border border-po-edge-yellow bg-po-tint-yellow p-3 text-sm leading-relaxed text-po-yellow"
          role="status"
          data-testid="metrics-issue-count-mismatch"
        >
          {summaryCount === 1
            ? t(
                'log.ui.countMismatchOne',
                'The summary reports {summary} issue; incident analysis returned {incidents}. The counts differ, so these details should not be treated as a complete explanation of the summary.',
                { summary: summaryCount, incidents: view.totalIssues },
              )
            : t(
                'log.ui.countMismatch',
                'The summary reports {summary} issues; incident analysis returned {incidents}. The counts differ, so these details should not be treated as a complete explanation of the summary.',
                { summary: summaryCount, incidents: view.totalIssues },
              )}
        </p>
      ) : null}
      <div className="flex flex-col gap-1 text-sm text-po-dim" data-testid="metrics-issues-caption">
        <span>
          {t(
            'log.ui.groupedIssuesCaption',
            '{rows} problems from {samples} of {uniqueIncidents} incidents returned · {totalIssues} occurrences',
            {
              rows: groups.length,
              samples: view.samples.length,
              uniqueIncidents: view.uniqueIncidents,
              totalIssues: view.totalIssues,
            },
          )}
          {view.scanned !== undefined && view.matchingLogs !== undefined
            ? t('log.ui.issuesScanCoverage', ' · {scanned} of {matchingLogs} records scanned', {
                scanned: view.scanned,
                matchingLogs: view.matchingLogs,
              })
            : ''}
        </span>
      </div>

      {view.truncated === true ? (
        <p
          className="rounded-md border border-po-edge-yellow bg-po-tint-yellow px-3 py-2 text-sm text-po-yellow"
          role="status"
          data-testid="metrics-issues-scan-capped"
        >
          {t(
            'log.ui.issuesScanCapped',
            'Scan limit reached: scanned newest first; ranked within these returned samples.',
          )}
        </p>
      ) : null}

      {view.uniqueIncidents > view.samples.length ? (
        <p
          className="rounded-md border border-po-edge-yellow bg-po-tint-yellow px-3 py-2 text-sm text-po-yellow"
          role="status"
          data-testid="metrics-issues-sample-capped"
        >
          {t(
            'log.ui.issuesSampleCapped',
            'Showing {samples} of {uniqueIncidents} incidents; scanned newest first; ranked within these returned samples.',
            { samples: view.samples.length, uniqueIncidents: view.uniqueIncidents },
          )}
        </p>
      ) : null}

      {groups.length === 0 ? (
        <EmptyState
          size="compact"
          icon={view.totalIssues === 0 ? <CheckIcon /> : <SearchIcon />}
          title={
            view.totalIssues === 0
              ? t('log.ui.noIssuesDetected', 'No issues detected')
              : t('log.ui.noIncidentSamples', 'No incident samples')
          }
          description={
            view.totalIssues === 0
              ? t(
                  'log.ui.noIssuesWereDetectedInTheReturnedAnalysisThisDoesNotEstablish',
                  'No issues were detected in the returned analysis. This does not establish coverage of unrecorded activity.',
                )
              : t(
                  'log.ui.theAnalysisCountedIssuesButReturnedNoIncidentSamples',
                  'The analysis counted issues but returned no incident samples.',
                )
          }
        />
      ) : (
        <ul className="flex flex-col gap-2" data-testid="metrics-issue-groups">
          {groups.map((group) => (
            <IssueRow key={group.key} group={group} max={max} tools={tools} />
          ))}
        </ul>
      )}

      {Object.keys(view.byTool).length === 0 ? null : (
        <div className="flex flex-col gap-2 overflow-x-auto">
          <h4 className="text-base font-semibold text-po-hi">{t('log.ui.failuresByTool', 'Failures by tool')}</h4>
          <table className="w-full text-sm" data-testid="metrics-issues-tools">
            <caption className="sr-only">{t('log.ui.failuresByTool', 'Failures by tool')}</caption>
            <thead>
              <tr className="text-sm text-po-dim">
                <th scope="col" className="py-2 text-left font-normal">
                  {t('log.ui.toolTitle', 'Tool')}
                </th>
                <th scope="col" className="text-right font-normal">
                  {t('log.ui.failures', 'Failures')}
                </th>
                <th scope="col" className="text-right font-normal">
                  {t('log.ui.attributionContext', 'Attribution context')}
                </th>
              </tr>
            </thead>
            <tbody>
              {countRows(view.byTool).map(([name, failures]) => {
                const calls = callsByTool.get(name);
                return (
                  <tr key={name} className="border-b border-po-border/40">
                    <td className="min-w-0 break-all py-2 text-po-dim">{name}</td>
                    <td className="w-16 py-2 text-right font-medium text-po-yellow">{failures}</td>
                    <td className="w-28 py-2 text-right text-po-dim">
                      {/* These samples need not cover the calls that failed. */}
                      {calls === undefined
                        ? t('log.ui.noTokenSamples', 'no token samples')
                        : t('log.ui.tokenSamples', '{count} token samples', { count: calls })}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {Object.keys(view.byCategory).length === 0 ? null : (
        <div className="flex flex-wrap gap-x-4 gap-y-1 text-sm text-po-dim">
          <span className="text-sm font-semibold text-po-dim">{t('log.ui.byCategory', 'by category')}</span>
          {countRows(view.byCategory).map(([name, count]) => (
            <span key={name}>
              {name} <span className="text-po-hi">{count}</span>
            </span>
          ))}
        </div>
      )}
    </div>
  );
}
