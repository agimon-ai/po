import { dashboardCopy, type DashboardLocale } from '../locale.js';
import * as styles from './styles.js';

/**
 * ServiceFilter component props
 */
interface ServiceFilterProps {
  locale: DashboardLocale;
  services: string[];
}

/**
 * ServiceFilter component
 *
 * Provides a dropdown to filter logs by service
 */
export function ServiceFilter({ services, locale }: ServiceFilterProps) {
  const copy = dashboardCopy[locale];
  return (
    <select id="service-select" class={styles.select} onchange="dashboard.handleServiceChange(event)">
      <option value="">{copy.allServices}</option>
      {services.map((service) => (
        <option key={service} value={service}>
          {service}
        </option>
      ))}
    </select>
  );
}
