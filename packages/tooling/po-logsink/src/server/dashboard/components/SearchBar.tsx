import { dashboardCopy, type DashboardLocale } from '../locale.js';
import * as styles from './styles.js';

/**
 * SearchBar component
 *
 * Provides a search input for full-text log search
 */
export function SearchBar({ locale }: { locale: DashboardLocale }) {
  const copy = dashboardCopy[locale];
  return (
    <input
      id="search-input"
      type="text"
      class={styles.input}
      placeholder={copy.search}
      oninput="dashboard.handleSearchInput(event)"
    />
  );
}
