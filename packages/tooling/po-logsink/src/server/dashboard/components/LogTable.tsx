import type { Log } from '../../../models/schema.js';
import { dashboardCopy, type DashboardLocale } from '../locale.js';
import { formatTimestamp } from '../utils/formatters.js';
import * as styles from './styles.js';

/**
 * LogTable component props
 */
interface LogTableProps {
  locale: DashboardLocale;
  logs: Log[];
}

/**
 * Get CSS class for log level
 */
function getLevelClass(level: string) {
  const levelLower = level.toLowerCase();
  if (levelLower === 'trace') return styles.levelTrace;
  if (levelLower === 'debug') return styles.levelDebug;
  if (levelLower === 'info') return styles.levelInfo;
  if (levelLower === 'warn') return styles.levelWarn;
  if (levelLower === 'error') return styles.levelError;
  if (levelLower === 'fatal') return styles.levelFatal;
  return '';
}

/**
 * Filter out trace/span IDs from metadata for display
 */
function getDisplayAttributes(metadata: unknown): Record<string, unknown> | null {
  if (!metadata || typeof metadata !== 'object') return null;
  const attrs = metadata as Record<string, unknown>;
  const filtered: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(attrs)) {
    // Skip trace context fields (already shown in table)
    if (key === 'trace.id' || key === 'span.id') continue;
    filtered[key] = value;
  }
  return Object.keys(filtered).length > 0 ? filtered : null;
}

/**
 * LogTable component
 *
 * Displays logs in a multi-row layout per entry:
 * - Row 1: Metadata (Timestamp, Level, Service, Trace ID)
 * - Row 2: Full message (spanning all columns)
 * - Row 3: Attributes as JSON (if present)
 */
export function LogTable({ logs, locale }: LogTableProps) {
  const copy = dashboardCopy[locale];
  return (
    <div class={styles.tableContainer}>
      <table class={styles.table}>
        <thead>
          <tr>
            <th>{copy.timestamp}</th>
            <th>{copy.level}</th>
            <th>{copy.service}</th>
            <th>{copy.traceId}</th>
          </tr>
        </thead>
        {logs.map((log) => {
          const displayAttrs = getDisplayAttributes(log.metadata);
          return (
            <tbody key={log.id} class={styles.logEntryGroup}>
              <tr class={styles.metadataRow}>
                <td class={styles.timestampCell}>{formatTimestamp(log.timestamp, locale)}</td>
                <td class={getLevelClass(log.level)}>{log.level.toUpperCase()}</td>
                <td class={styles.serviceCell}>{log.service}</td>
                <td>
                  {log.traceId ? (
                    <span class={styles.traceLink} onclick={`dashboard.filterByTrace('${log.traceId}')`}>
                      {log.traceId.slice(0, 8)}...
                    </span>
                  ) : (
                    <span>-</span>
                  )}
                </td>
              </tr>
              <tr class={styles.messageRow}>
                <td colspan={4} class={styles.messageFullCell}>
                  <div>{log.message}</div>
                  {displayAttrs && <pre class={styles.attributesCell}>{JSON.stringify(displayAttrs, null, 2)}</pre>}
                </td>
              </tr>
            </tbody>
          );
        })}
      </table>
    </div>
  );
}
