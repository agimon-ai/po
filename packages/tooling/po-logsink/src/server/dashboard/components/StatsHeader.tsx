import { dashboardCopy, type DashboardLocale } from '../locale.js';
import * as styles from './styles.js';

/**
 * Stats data structure
 */
interface Stats {
  totalLogs: number;
  errors: number;
  services: number;
}

/**
 * StatsHeader component props
 */
interface StatsHeaderProps {
  locale: DashboardLocale;
  stats: Stats;
}

/**
 * StatsHeader component
 *
 * Displays log statistics (total logs, errors, services)
 */
export function StatsHeader({ stats, locale }: StatsHeaderProps) {
  const copy = dashboardCopy[locale];
  return (
    <div class={styles.statsContainer}>
      <div class={styles.statCard}>
        <h3>{copy.totalLogs}</h3>
        <div class="value">{stats.totalLogs.toLocaleString(locale)}</div>
      </div>
      <div class={styles.statCard}>
        <h3>{copy.errors}</h3>
        <div class="value">{stats.errors.toLocaleString(locale)}</div>
      </div>
      <div class={styles.statCard}>
        <h3>{copy.services}</h3>
        <div class="value">{stats.services}</div>
      </div>
    </div>
  );
}
