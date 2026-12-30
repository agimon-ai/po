import { useT } from '@agimon-ai/po-core/web';
import { Button, EmptyState, WrenchIcon } from '@agimon-ai/po-web-components';
import { useState } from 'react';

import type { MetricsTool } from '../../../../types/webMetrics';
import { formatTokens } from '../_lib/chartScale';

export interface ToolMetricsProps {
  tools: readonly MetricsTool[];
  toolsHasMore?: boolean;
}

/** The sink attributes a whole turn to its tools. These are samples, not bills. */
export function ToolMetrics({ tools, toolsHasMore }: ToolMetricsProps) {
  const t = useT();
  const [sort, setSort] = useState<'calls' | 'p90TotalTokens'>('p90TotalTokens');
  const rows = [...tools].sort((a, b) => b[sort] - a[sort] || a.name.localeCompare(b.name));
  return (
    <section
      className="flex min-w-0 flex-col gap-4 rounded-lg border border-po-border bg-po-panel p-4"
      aria-label={t('log.ui.toolTokenSamples', 'Tool token samples')}
    >
      <div>
        <h3 className="text-lg font-semibold text-po-hi">{t('log.ui.toolTokenSamples', 'Tool token samples')}</h3>
        <p className="mt-1 text-sm text-po-dim">
          {t('log.ui.whichToolsParticipateInTokenHeavyTurns', 'Which tools participate in token-heavy turns?')}
        </p>
      </div>
      {rows.length === 0 ? (
        <EmptyState
          size="compact"
          icon={<WrenchIcon />}
          title={t('log.ui.noTokenAttributedToolCalls', 'No token-attributed tool calls')}
          description={t(
            'log.ui.toolExecutionLogsMayExistButThisSelectionHasNoSamplesThat',
            'Tool execution logs may exist, but this selection has no samples that connect tools to model usage. This does not mean no tools ran.',
          )}
          data-testid="metrics-tools-empty"
        />
      ) : (
        <>
          <div
            className="flex flex-wrap gap-1"
            role="group"
            aria-label={t('log.ui.sortReturnedToolsBy', 'Sort returned tools by')}
          >
            <Button
              size="sm"
              variant={sort === 'p90TotalTokens' ? 'primary' : 'ghost'}
              aria-pressed={sort === 'p90TotalTokens'}
              onClick={() => setSort('p90TotalTokens')}
            >
              {t('log.ui.p90TurnTokens', 'P90 turn tokens')}
            </Button>
            <Button
              size="sm"
              variant={sort === 'calls' ? 'primary' : 'ghost'}
              aria-pressed={sort === 'calls'}
              onClick={() => setSort('calls')}
            >
              {t('log.ui.sampledCalls', 'Sampled calls')}
            </Button>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-base tabular-nums" data-testid="metrics-tools">
              <caption className="sr-only">
                {t('log.ui.toolsRanked', 'Tools ranked by {sort}', {
                  sort:
                    sort === 'calls'
                      ? t('log.ui.sampledCallsLower', 'sampled calls')
                      : t('log.ui.90thPercentileWholeTurnTokens', '90th percentile whole-turn tokens'),
                })}
              </caption>
              <thead>
                <tr className="border-b border-po-border text-sm text-po-dim">
                  <th scope="col" className="pb-2 text-left font-normal">
                    {t('log.ui.toolTitle', 'Tool')}
                  </th>
                  <th scope="col" className="pb-2 pl-3 text-right font-normal">
                    {t('log.ui.sampledCalls', 'Sampled calls')}
                  </th>
                  <th scope="col" className="pb-2 pl-3 text-right font-normal">
                    {t('log.ui.p90TurnTokens', 'P90 turn tokens')}
                  </th>
                </tr>
              </thead>
              <tbody>
                {rows.map((tool) => (
                  <tr key={tool.name} className="border-b border-po-border/40">
                    <th scope="row" className="max-w-48 break-all py-3 text-left font-normal text-po-hi">
                      {tool.name}
                    </th>
                    <td className="py-3 pl-3 text-right text-po-dim">{formatTokens(tool.calls)}</td>
                    <td className="py-3 pl-3 text-right text-po-blue" title={String(tool.p90TotalTokens)}>
                      {formatTokens(tool.p90TotalTokens)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="text-sm text-po-dim" data-testid="metrics-tools-caption">
            {toolsHasMore === true
              ? t(
                  'log.ui.showingReturnedToolsMore',
                  'Showing {count} returned tools with token samples (more recorded)',
                  { count: rows.length },
                )
              : toolsHasMore === false
                ? t('log.ui.showingAllTools', 'Showing all {count} tools with token samples in this selection', {
                    count: rows.length,
                  })
                : t('log.ui.showingReturnedTools', 'Showing {count} returned tools with token samples', {
                    count: rows.length,
                  })}
          </p>
        </>
      )}
      <details className="text-sm leading-relaxed text-po-dim">
        <summary className="cursor-pointer rounded-sm focus-visible:outline focus-visible:outline-1 focus-visible:outline-po-blue">
          {t('log.ui.howTheseSamplesAreCounted', 'How these samples are counted')}
        </summary>
        <p className="mt-2">
          {t(
            'log.ui.thisViewIncludesOnlyCallsWithRecordedTokenAttributionExternalMcpCalls',
            "This view includes only calls with recorded token attribution; external MCP calls remain in the logs. P90 is the 90th percentile of the whole turn, not each tool's own consumption. Several tools may share a turn, so do not add these values together.",
          )}
        </p>
      </details>
    </section>
  );
}
