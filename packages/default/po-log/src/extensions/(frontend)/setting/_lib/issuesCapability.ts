import { isMetricsUnavailable, type MetricsReport, type MetricsUnavailable } from '../../../../types/webMetrics';

export interface IssuesCapabilityOptions {
  /**
   * Independent positive evidence that the target host has a local log-sink issues reader
   * (for example, local desktop/CLI host metadata rather than a remote/edge HTTP collector).
   * Required when an older hub omits `issuesAvailable` and reports `transport: 'http'`.
   */
  readonly hasLocalIssuesReader?: boolean;
}

/**
 * Decides whether the UI may offer GET /issues inspection for a loaded metrics report.
 *
 * - Unavailable or missing reports never allow /issues.
 * - Explicit boolean `issuesAvailable` from modern hubs is authoritative.
 * - Older hubs that omit `issuesAvailable`:
 *   - `'host-store'` never supports /issues.
 *   - `'worker'` proves a local SQLite reader on the hub -> allowed.
 *   - `'http'` is allowed ONLY with independent positive local-reader evidence
 *     (never for edge remote HTTP-only collectors or `transport: undefined`).
 */
export function canInspectIssues(
  report: MetricsReport | MetricsUnavailable | undefined,
  options?: IssuesCapabilityOptions,
): boolean {
  if (report === undefined || isMetricsUnavailable(report)) return false;
  if (typeof report.issuesAvailable === 'boolean') return report.issuesAvailable;
  if (report.source === 'host-store') return false;
  if (report.transport === 'worker') return true;
  if (report.transport === 'http') return options?.hasLocalIssuesReader === true;
  return false;
}
