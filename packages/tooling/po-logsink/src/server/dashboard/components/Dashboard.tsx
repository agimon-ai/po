import { raw } from 'hono/html';

import type { Log } from '../../../models/schema.js';
import type { LogMetricsReport } from '../../../types/log.types.js';
import { dashboardCopy, type DashboardLocale } from '../locale.js';
import { LogTable } from './LogTable.js';
import { MetricsPanel } from './MetricsPanel.js';
import { pageInfo } from './pageInfo.js';
import { SearchBar } from './SearchBar.js';
import { ServiceFilter } from './ServiceFilter.js';
import { StatsHeader } from './StatsHeader.js';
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
 * Dashboard component props
 */
interface DashboardProps {
  locale: DashboardLocale;
  initialLogs: Log[];
  initialWindow: { startTime: string; endTime: string };
  initialPagination: { hasMore: boolean; nextOffset: number | null };
  services: string[];
  stats: Stats;
  metrics: LogMetricsReport;
}

/**
 * Dashboard component
 *
 * Main dashboard UI with auto-refresh polling, search, and filtering
 */
export function Dashboard({
  initialLogs,
  initialWindow,
  initialPagination,
  services,
  stats,
  metrics,
  locale,
}: DashboardProps) {
  const copy = dashboardCopy[locale];
  const info = pageInfo(locale, copy, 0, initialLogs.length, initialWindow);
  return (
    <div class={styles.container}>
      <div class={styles.header}>
        <h1>{copy.title}</h1>
        <p>{copy.subtitle}</p>
      </div>

      <StatsHeader locale={locale} stats={stats} />

      <MetricsPanel locale={locale} metrics={metrics} />

      <div class={styles.controlsSection}>
        <SearchBar locale={locale} />
        <ServiceFilter locale={locale} services={services} />
        <button type="button" id="refresh-btn" class={styles.button} onclick="dashboard.manualRefresh()">
          {copy.refresh}
        </button>
      </div>

      <LogTable locale={locale} logs={initialLogs} />

      <div id="pagination-controls" class={styles.paginationContainer}>
        <button type="button" id="prev-btn" class={styles.paginationButton} onclick="dashboard.prevPage()" disabled>
          {copy.previous}
        </button>
        <span id="page-info" class={styles.pageInfo}>
          <span id="page-status">{info.status}</span>
          <br />
          <span id="page-window">{info.window}</span>
        </span>
        <button
          type="button"
          id="next-btn"
          disabled={!initialPagination.hasMore}
          class={styles.paginationButton}
          onclick="dashboard.nextPage()"
        >
          {copy.next}
        </button>
      </div>

      <script>
        {raw(`
const formatPage = ${pageInfo.toString()};
const dashboardLocale = ${JSON.stringify(locale)};
const dashboardCopy = ${JSON.stringify(copy).replace(/</g, '\\u003c')};

class DashboardManager {
  constructor() {
    this.filters = {
      search: '',
      service: '',
      traceId: '',
      level: '',
    };
    this.searchDebounceTimer = null;
    this.autoRefreshInterval = null;
    this.isRefreshing = false;

    // Pagination state
    this.offset = 0;
    this.pinnedWindow = null;
    this.pageSize = 25;
    this.window = ${JSON.stringify(initialWindow).replace(/</g, '\\u003c')};
    this.hasMore = ${initialPagination.hasMore};
    this.nextOffset = ${initialPagination.nextOffset};

    this.startAutoRefresh();
  }

  startAutoRefresh() {
    // Poll every 3 seconds
    this.autoRefreshInterval = setInterval(() => {
      if (!this.pinnedWindow && !this.isRefreshing) this.fetchLogs();
    }, 3000);
  }

  stopAutoRefresh() {
    if (this.autoRefreshInterval) {
      clearInterval(this.autoRefreshInterval);
      this.autoRefreshInterval = null;
    }
  }

  async fetchLogs() {
    this.request?.abort();
    const request = new AbortController();
    this.request = request;

    this.isRefreshing = true;

    try {
      const params = new URLSearchParams();
      if (this.filters.search) params.set('search', this.filters.search);
      if (this.filters.service) params.set('service', this.filters.service);
      if (this.filters.traceId) params.set('traceId', this.filters.traceId);
      if (this.filters.level) params.set('level', this.filters.level);

      // Pagination parameters
      if (this.pinnedWindow) {
        params.set('startTime', this.pinnedWindow.startTime);
        params.set('endTime', this.pinnedWindow.endTime);
      }
      params.set('limit', String(this.pageSize));
      params.set('offset', String(this.offset));

      const response = await fetch('/api/logs?' + params.toString(), { signal: request.signal });
      if (!response.ok) throw new Error('Log request failed');
      const data = await response.json();

      // Update pagination state
      if (request.signal.aborted) return;
      this.window = data.window;
      this.count = data.count;
      this.hasMore = data.pagination.hasMore;
      this.nextOffset = data.pagination.nextOffset;

      this.updateLogTable(data.logs);
      this.updatePaginationUI();
    } catch (error) {
      if (!request.signal.aborted) console.error('Failed to fetch logs:', error);
    } finally {
      if (this.request === request) this.isRefreshing = false;
    }
  }

  async fetchMetrics() {
    try {
      const params = new URLSearchParams();
      const model = document.getElementById('metrics-model-filter')?.value?.trim();
      const provider = document.getElementById('metrics-provider-filter')?.value?.trim();
      if (model) params.set('model', model);
      if (provider) params.set('provider', provider);
      params.set('limit', '10');
      params.set('toolLimit', '10');

      const response = await fetch('/api/metrics?' + params.toString());
      const data = await response.json();
      this.updateMetricsPanel(data);
    } catch (error) {
      console.error('Failed to fetch metrics:', error);
    }
  }

  updateMetricsPanel(metrics) {
    const setText = (id, value) => {
      const element = document.getElementById(id);
      if (element) element.textContent = value;
    };

    const number = (value) => Math.round(Number(value || 0)).toLocaleString(dashboardLocale);
    const percent = (value) => Number(value || 0).toFixed(1) + '%';

    setText('metrics-group-count', number(metrics.totals?.groupCount));
    setText('metrics-failed-groups', number(metrics.totals?.failedGroups));
    setText('metrics-total-tokens', number(metrics.totals?.totalTokens));
    setText('metrics-token-coverage', percent(metrics.totals?.tokenCoveragePercent));

    const workflowBody = document.getElementById('workflow-metrics-body');
    if (workflowBody) {
      workflowBody.innerHTML = '';
      for (const row of metrics.groups || []) {
        const tr = document.createElement('tr');
        tr.innerHTML = \`
          <td>\${this.escapeHtml(row.key || dashboardCopy.unknown)}</td>
          <td>\${this.escapeHtml(row.lastSeen || '-')}</td>
          <td>\${number(row.totalTokens)}</td>
          <td>\${number(row.issueCount)}</td>
        \`;
        workflowBody.appendChild(tr);
      }
    }

    const toolBody = document.getElementById('tool-metrics-body');
    if (toolBody) {
      toolBody.innerHTML = '';
      for (const row of metrics.tools?.rows || []) {
        const tr = document.createElement('tr');
        tr.innerHTML = \`
          <td>\${this.escapeHtml(row.toolName || dashboardCopy.unknown)}</td>
          <td>\${number(row.invocationCount)}</td>
          <td>\${number(row.toolCallTurn?.p90TotalTokens)}</td>
          <td>\${number(row.toolOutputImpact?.p90TotalTokens)}</td>
        \`;
        toolBody.appendChild(tr);
      }
    }
  }

  updateLogTable(logs) {
    const table = document.querySelector('.${styles.table}');
    if (!table) return;

    // Remove existing tbody elements (except thead)
    const existingTbodies = table.querySelectorAll('tbody');
    existingTbodies.forEach(tbody => tbody.remove());

    // Add new two-row layout for each log entry
    logs.forEach(log => {
      const levelClass = this.getLevelClass(log.level);
      const timestamp = this.formatTimestamp(log.timestamp);
      const traceIdHtml = log.traceId
        ? \`<span class="${styles.traceLink}" onclick="dashboard.filterByTrace('\${log.traceId}')">\${log.traceId.slice(0, 8)}...</span>\`
        : '<span>-</span>';

      // Get display attributes (filter out trace/span IDs)
      const displayAttrs = this.getDisplayAttributes(log.metadata);
      const attrsHtml = displayAttrs
        ? \`<pre class="${styles.attributesCell}">\${this.escapeHtml(JSON.stringify(displayAttrs, null, 2))}</pre>\`
        : '';

      const tbody = document.createElement('tbody');
      tbody.className = '${styles.logEntryGroup}';
      tbody.innerHTML = \`
        <tr class="${styles.metadataRow}">
          <td class="${styles.timestampCell}">\${timestamp}</td>
          <td class="\${levelClass}">\${log.level.toUpperCase()}</td>
          <td class="${styles.serviceCell}">\${this.escapeHtml(log.service)}</td>
          <td>\${traceIdHtml}</td>
        </tr>
        <tr class="${styles.messageRow}">
          <td colspan="4" class="${styles.messageFullCell}">
            <div>\${this.escapeHtml(log.message)}</div>
            \${attrsHtml}
          </td>
        </tr>
      \`;
      table.appendChild(tbody);
    });
  }

  getDisplayAttributes(metadata) {
    if (!metadata || typeof metadata !== 'object') return null;
    const filtered = {};
    for (const [key, value] of Object.entries(metadata)) {
      // Skip trace context fields (already shown in table)
      if (key === 'trace.id' || key === 'span.id') continue;
      filtered[key] = value;
    }
    return Object.keys(filtered).length > 0 ? filtered : null;
  }

  escapeHtml(str) {
    if (typeof str !== 'string') return str;
    return str
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
  }

  getLevelClass(level) {
    const classes = {
      trace: '${styles.levelTrace}',
      debug: '${styles.levelDebug}',
      info: '${styles.levelInfo}',
      warn: '${styles.levelWarn}',
      error: '${styles.levelError}',
      fatal: '${styles.levelFatal}',
    };
    return classes[level.toLowerCase()] || '';
  }

  formatTimestamp(timestamp) {
    const date = new Date(timestamp);
    return date.toLocaleString(dashboardLocale, {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    });
  }

  handleSearchInput(event) {
    clearTimeout(this.searchDebounceTimer);

    this.searchDebounceTimer = setTimeout(() => {
      this.filters.search = event.target.value;
      this.filters.traceId = ''; // Clear traceId when searching
      this.resetLogs();
    }, 300);
  }

  handleServiceChange(event) {
    this.filters.service = event.target.value;
    this.filters.traceId = ''; // Clear traceId when changing service
    this.resetLogs();
  }

  filterByTrace(traceId) {
    this.filters.traceId = traceId;
    this.filters.search = ''; // Clear search when filtering by trace
    this.filters.service = ''; // Clear service when filtering by trace
    clearTimeout(this.searchDebounceTimer);

    // Update UI
    const searchInput = document.getElementById('search-input');
    const serviceSelect = document.getElementById('service-select');
    if (searchInput) searchInput.value = '';
    if (serviceSelect) serviceSelect.value = '';

    this.resetLogs();
  }

  manualRefresh() {
    this.fetchLogs();
  }

  // Pagination methods
  resetLogs() {
    this.offset = 0;
    this.pinnedWindow = null;
    this.hasMore = false;
    return this.fetchLogs();
  }

  nextPage() {
    if (!this.hasMore || !this.window || this.nextOffset == null) return;
    this.pinnedWindow ??= this.window;
    this.offset = this.nextOffset;
    this.hasMore = false;
    return this.fetchLogs();
  }

  prevPage() {
    if (!this.offset) return;
    if (this.offset <= this.pageSize) return this.resetLogs();
    this.offset -= this.pageSize;
    this.hasMore = false;
    return this.fetchLogs();
  }

  updatePaginationUI() {
    const prevBtn = document.getElementById('prev-btn');
    const nextBtn = document.getElementById('next-btn');
    if (prevBtn) prevBtn.disabled = this.offset === 0;
    if (nextBtn) nextBtn.disabled = !this.hasMore;
    const info = formatPage(dashboardLocale, dashboardCopy, this.offset, this.count, this.window);
    document.getElementById('page-status').textContent = info.status;
    document.getElementById('page-window').textContent = info.window;
  }
}

// Initialize dashboard
const dashboard = new DashboardManager();

// Cleanup on page unload
window.addEventListener('beforeunload', () => {
  dashboard.stopAutoRefresh();
  dashboard.request?.abort();
});
        `)}
      </script>
    </div>
  );
}
