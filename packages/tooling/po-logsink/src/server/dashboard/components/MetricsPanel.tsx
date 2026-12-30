import type { LogMetricsReport } from '../../../types/log.types.js';
import { dashboardCopy, type DashboardLocale } from '../locale.js';
import * as styles from './styles.js';

interface MetricsPanelProps {
  locale: DashboardLocale;
  metrics: LogMetricsReport;
}

function formatNumber(value: number, locale: DashboardLocale): string {
  return Math.round(value).toLocaleString(locale);
}

function formatPercent(value: number): string {
  return `${value.toFixed(1)}%`;
}

function formatDate(value: Date | null): string {
  return value ? value.toISOString() : '-';
}

export function MetricsPanel({ metrics, locale }: MetricsPanelProps) {
  const copy = dashboardCopy[locale];
  return (
    <section class={styles.metricsSection}>
      <div class={styles.sectionHeader}>
        <h2>{copy.workflowMetrics}</h2>
      </div>

      <div class={styles.controlsSection}>
        <input id="metrics-model-filter" class={styles.input} type="text" placeholder={copy.model} />
        <input id="metrics-provider-filter" class={styles.input} type="text" placeholder={copy.provider} />
        <button type="button" class={styles.button} onclick="dashboard.fetchMetrics()">
          {copy.applyMetrics}
        </button>
      </div>

      <div id="metrics-summary" class={styles.statsContainer}>
        <div class={styles.statCard}>
          <h3>{copy.runs}</h3>
          <div id="metrics-group-count" class="value">
            {metrics.totals.groupCount.toLocaleString(locale)}
          </div>
        </div>
        <div class={styles.statCard}>
          <h3>{copy.failedRuns}</h3>
          <div id="metrics-failed-groups" class="value">
            {metrics.totals.failedGroups.toLocaleString(locale)}
          </div>
        </div>
        <div class={styles.statCard}>
          <h3>{copy.totalTokens}</h3>
          <div id="metrics-total-tokens" class="value">
            {formatNumber(metrics.totals.totalTokens, locale)}
          </div>
        </div>
        <div class={styles.statCard}>
          <h3>{copy.coverage}</h3>
          <div id="metrics-token-coverage" class="value">
            {formatPercent(metrics.totals.tokenCoveragePercent)}
          </div>
        </div>
      </div>

      <div class={styles.metricsGrid}>
        <div class={styles.tableContainer}>
          <h3>{copy.topRuns}</h3>
          <table class={styles.compactTable}>
            <thead>
              <tr>
                <th>{copy.workflow}</th>
                <th>{copy.lastSeen}</th>
                <th>{copy.tokens}</th>
                <th>{copy.issues}</th>
              </tr>
            </thead>
            <tbody id="workflow-metrics-body">
              {metrics.groups.slice(0, 10).map((row) => (
                <tr>
                  <td>{row.key}</td>
                  <td>{formatDate(row.lastSeen)}</td>
                  <td>{formatNumber(row.totalTokens, locale)}</td>
                  <td>{row.issueCount.toLocaleString(locale)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <div class={styles.tableContainer}>
          <h3>{copy.topTools}</h3>
          <table class={styles.compactTable}>
            <thead>
              <tr>
                <th>{copy.tool}</th>
                <th>{copy.invocations}</th>
                <th>{copy.callP90}</th>
                <th>{copy.outputP90}</th>
              </tr>
            </thead>
            <tbody id="tool-metrics-body">
              {metrics.tools.rows.slice(0, 10).map((row) => (
                <tr>
                  <td>{row.toolName}</td>
                  <td>{row.invocationCount.toLocaleString(locale)}</td>
                  <td>{formatNumber(row.toolCallTurn.p90TotalTokens, locale)}</td>
                  <td>{formatNumber(row.toolOutputImpact.p90TotalTokens, locale)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </section>
  );
}
