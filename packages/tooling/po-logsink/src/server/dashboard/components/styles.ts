// Plain CSS class names for SSR compatibility
export const container = 'dashboard-container';
export const header = 'dashboard-header';
export const controlsSection = 'controls-section';
export const input = 'input-field';
export const select = 'select-field';
export const button = 'btn';
export const tableContainer = 'table-container';
export const table = 'log-table';
export const compactTable = 'compact-table';
export const levelTrace = 'level-trace';
export const levelDebug = 'level-debug';
export const levelInfo = 'level-info';
export const levelWarn = 'level-warn';
export const levelError = 'level-error';
export const levelFatal = 'level-fatal';
export const statsContainer = 'stats-container';
export const statCard = 'stat-card';
export const metricsSection = 'metrics-section';
export const metricsGrid = 'metrics-grid';
export const sectionHeader = 'section-header';
export const traceLink = 'trace-link';
export const messageCell = 'message-cell';
export const timestampCell = 'timestamp-cell';
export const serviceCell = 'service-cell';

// Pagination styles
export const paginationContainer = 'pagination-container';
export const paginationButton = 'pagination-btn';
export const pageInfo = 'page-info';

// Log entry styles
export const logEntryGroup = 'log-entry-group';
export const metadataRow = 'metadata-row';
export const messageRow = 'message-row';
export const messageFullCell = 'message-full-cell';
export const attributesRow = 'attributes-row';
export const attributesCell = 'attributes-cell';

// Global styles as plain CSS string for SSR
export const globalStyles = `
  * {
    margin: 0;
    padding: 0;
    box-sizing: border-box;
  }

  body {
    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif;
    font-size: 14px;
    line-height: 1.5;
    color: #333;
    background-color: #f5f5f5;
  }

  h1, h2, h3 {
    margin-bottom: 1rem;
  }

  .dashboard-container {
    max-width: 1400px;
    margin: 0 auto;
    padding: 2rem;
  }

  .dashboard-header {
    background-color: #fff;
    padding: 1.5rem;
    margin-bottom: 1.5rem;
    border-radius: 8px;
    box-shadow: 0 1px 3px rgba(0, 0, 0, 0.1);
  }

  .controls-section {
    background-color: #fff;
    padding: 1rem;
    margin-bottom: 1rem;
    border-radius: 8px;
    box-shadow: 0 1px 3px rgba(0, 0, 0, 0.1);
    display: flex;
    gap: 1rem;
    align-items: center;
    flex-wrap: wrap;
  }

  .input-field {
    padding: 0.5rem 0.75rem;
    border: 1px solid #ddd;
    border-radius: 4px;
    font-size: 14px;
    flex: 1;
    min-width: 200px;
  }

  .input-field:focus {
    outline: none;
    border-color: #2196f3;
  }

  .select-field {
    padding: 0.5rem 0.75rem;
    border: 1px solid #ddd;
    border-radius: 4px;
    font-size: 14px;
    background-color: #fff;
    cursor: pointer;
  }

  .select-field:focus {
    outline: none;
    border-color: #2196f3;
  }

  .btn {
    padding: 0.5rem 1rem;
    border: none;
    border-radius: 4px;
    font-size: 14px;
    cursor: pointer;
    background-color: #2196f3;
    color: white;
    transition: background-color 0.2s;
  }

  .btn:hover {
    background-color: #1976d2;
  }

  .btn:disabled {
    background-color: #ccc;
    cursor: not-allowed;
  }

  .table-container {
    background-color: #fff;
    border-radius: 8px;
    box-shadow: 0 1px 3px rgba(0, 0, 0, 0.1);
    overflow: hidden;
  }

  .log-table {
    width: 100%;
    border-collapse: collapse;
    table-layout: fixed;
  }

  .log-table th {
    background-color: #f8f9fa;
    padding: 0.75rem;
    text-align: left;
    font-weight: 600;
    border-bottom: 2px solid #dee2e6;
    position: sticky;
    top: 0;
  }

  .log-table th:nth-child(1) {
    width: 18%;
  }

  .log-table th:nth-child(2) {
    width: 10%;
  }

  .log-table th:nth-child(3) {
    width: 22%;
  }

  .log-table th:nth-child(4) {
    width: 50%;
  }

  .log-table td {
    padding: 0.75rem;
    border-bottom: 1px solid #dee2e6;
    vertical-align: top;
  }

  .log-table tr:hover {
    background-color: #f8f9fa;
  }

  .level-trace {
    color: #9e9e9e;
    font-weight: 600;
  }

  .level-debug {
    color: #2196f3;
    font-weight: 600;
  }

  .level-info {
    color: #4caf50;
    font-weight: 600;
  }

  .level-warn {
    color: #ff9800;
    font-weight: 600;
  }

  .level-error {
    color: #f44336;
    font-weight: 600;
  }

  .level-fatal {
    color: #d32f2f;
    font-weight: 600;
  }

  .stats-container {
    display: flex;
    gap: 1.5rem;
    margin-bottom: 1rem;
  }

  .metrics-section {
    background-color: #fff;
    padding: 1rem;
    border-radius: 8px;
    margin-bottom: 1.5rem;
    box-shadow: 0 1px 3px rgba(0, 0, 0, 0.1);
  }

  .section-header h2 {
    font-size: 1rem;
    margin-bottom: 1rem;
  }

  .metrics-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 1rem;
  }

  .compact-table {
    width: 100%;
    border-collapse: collapse;
    font-size: 13px;
  }

  .compact-table th,
  .compact-table td {
    text-align: left;
    padding: 0.5rem;
    border-bottom: 1px solid #e5e5e5;
    vertical-align: top;
  }

  .compact-table th {
    color: #666;
    font-size: 12px;
    font-weight: 600;
  }

  .stat-card {
    background-color: #fff;
    padding: 1rem;
    border-radius: 8px;
    box-shadow: 0 1px 3px rgba(0, 0, 0, 0.1);
    flex: 1;
  }

  .stat-card h3 {
    font-size: 0.875rem;
    color: #666;
    margin-bottom: 0.5rem;
  }

  .stat-card .value {
    font-size: 1.5rem;
    font-weight: 700;
    color: #333;
  }

  @media (max-width: 900px) {
    .stats-container,
    .metrics-grid {
      grid-template-columns: 1fr;
      flex-direction: column;
    }
  }

  .trace-link {
    color: #2196f3;
    text-decoration: underline;
    cursor: pointer;
  }

  .trace-link:hover {
    color: #1976d2;
  }

  .message-cell {
    max-width: 600px;
    word-wrap: break-word;
    white-space: pre-wrap;
    font-family: 'Courier New', monospace;
    font-size: 13px;
  }

  .timestamp-cell {
    white-space: nowrap;
    font-size: 12px;
    color: #666;
  }

  .service-cell {
    font-weight: 500;
    color: #555;
  }

  /* Pagination styles */
  .pagination-container {
    display: flex;
    justify-content: center;
    align-items: center;
    gap: 1rem;
    padding: 1rem;
    background-color: #f8f9fa;
    border-top: 1px solid #dee2e6;
  }

  .pagination-btn {
    padding: 0.5rem 1rem;
    border: 1px solid #ddd;
    border-radius: 4px;
    font-size: 14px;
    cursor: pointer;
    background-color: #fff;
    color: #333;
    transition: background-color 0.2s, border-color 0.2s;
  }

  .pagination-btn:hover:not(:disabled) {
    background-color: #e9ecef;
    border-color: #adb5bd;
  }

  .pagination-btn:disabled {
    background-color: #f8f9fa;
    color: #adb5bd;
    cursor: not-allowed;
    border-color: #dee2e6;
  }

  .page-info {
    font-size: 14px;
    color: #666;
  }

  /* Two-row log entry styles */
  .log-entry-group {
    border-bottom: 2px solid #dee2e6;
  }

  .log-entry-group:last-child {
    border-bottom: none;
  }

  .metadata-row td {
    padding: 0.5rem 0.75rem;
    padding-bottom: 0.25rem;
    border-bottom: none;
  }

  .message-row td {
    padding: 0.25rem 0.75rem;
    padding-bottom: 0.75rem;
    border-bottom: none;
  }

  .message-full-cell {
    font-family: 'Courier New', monospace;
    font-size: 13px;
    white-space: pre-wrap;
    word-wrap: break-word;
    background-color: #f8f9fa;
    padding: 0.5rem 0.75rem;
    border-radius: 4px;
    color: #333;
  }

  .attributes-row td {
    padding: 0.25rem 0.75rem;
    padding-bottom: 0.75rem;
    border-bottom: none;
  }

  .attributes-cell {
    font-family: 'Courier New', monospace;
    font-size: 12px;
    white-space: pre-wrap;
    word-wrap: break-word;
    background-color: #e8f4fc;
    padding: 0.5rem 0.75rem;
    border-radius: 4px;
    color: #555;
    margin-top: 0.25rem;
  }
`;
