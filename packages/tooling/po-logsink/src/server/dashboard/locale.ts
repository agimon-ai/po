/**
 * Independent, package-owned copy for the standalone logsink dashboard.
 * Not a Po language catalog: no Po preference, po-core, or po-lang dependency.
 */
export type DashboardLocale = 'en' | 'zh-CN';

export const dashboardCopy = {
  en: {
    title: 'Log Dashboard',
    subtitle: 'Real-time log streaming with auto-refresh (3 seconds)',
    errorTitle: 'Log Dashboard - Error',
    loadFailed: 'Failed to load dashboard',
    retry: 'Retry',
    refresh: 'Refresh Now',
    previous: 'Previous',
    next: 'Next',
    live: 'Live',
    paused: 'Paused',
    zeroReturned: '0 returned',
    to: ' to ',
    totalLogs: 'Total Logs',
    errors: 'Errors',
    services: 'Services',
    allServices: 'All Services',
    search: 'Search logs...',
    timestamp: 'Timestamp',
    level: 'Level',
    service: 'Service',
    traceId: 'Trace ID',
    workflowMetrics: 'Workflow Metrics',
    model: 'Model',
    provider: 'Provider',
    applyMetrics: 'Apply Metrics Filters',
    runs: 'Workflow Runs',
    failedRuns: 'Failed Runs',
    totalTokens: 'Total Tokens',
    coverage: 'Token Coverage',
    topRuns: 'Top Workflow Runs',
    workflow: 'Workflow',
    lastSeen: 'Last Seen',
    tokens: 'Tokens',
    issues: 'Issues',
    topTools: 'Top Tools By Token Use',
    tool: 'Tool',
    invocations: 'Invocations',
    callP90: 'Call p90',
    outputP90: 'Output p90',
    unknown: 'unknown',
  },
  'zh-CN': {
    title: '日志仪表板',
    subtitle: '实时日志流，每 3 秒自动刷新',
    errorTitle: '日志仪表板 - 错误',
    loadFailed: '无法加载仪表板',
    retry: '重试',
    refresh: '立即刷新',
    previous: '上一页',
    next: '下一页',
    live: '实时',
    paused: '已暂停',
    zeroReturned: '返回 0 条',
    to: ' 至 ',
    totalLogs: '日志总数',
    errors: '错误',
    services: '服务',
    allServices: '所有服务',
    search: '搜索日志...',
    timestamp: '时间戳',
    level: '级别',
    service: '服务',
    traceId: '追踪 ID',
    workflowMetrics: '工作流指标',
    model: '模型',
    provider: '提供商',
    applyMetrics: '应用指标筛选',
    runs: '工作流运行次数',
    failedRuns: '失败运行次数',
    totalTokens: 'Token 总数',
    coverage: 'Token 覆盖率',
    topRuns: '主要工作流运行',
    workflow: '工作流',
    lastSeen: '最近出现',
    tokens: 'Token 数',
    issues: '问题',
    topTools: '按 Token 用量排名的工具',
    tool: '工具',
    invocations: '调用次数',
    callP90: '调用 p90',
    outputP90: '输出 p90',
    unknown: '未知',
  },
};

/** Browser language only. Unsupported or absent preferences fall back to English. */
export function negotiateDashboardLocale(header?: string): DashboardLocale {
  const preferences = (header ?? '')
    .split(',')
    .map((part) => {
      const [range, ...parameters] = part.trim().toLowerCase().split(';');
      const quality = parameters.find((parameter) => parameter.trim().startsWith('q='));
      const value = quality?.trim().slice(2);
      const weight = value === undefined ? 1 : /^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/.test(value) ? Number(value) : 0;
      return { range, weight };
    })
    .filter(({ weight }) => weight > 0)
    .sort((a, b) => b.weight - a.weight);

  for (const { range } of preferences) {
    if (range === 'en' || range.startsWith('en-') || range === '*') return 'en';
    if (range === 'zh' || range === 'zh-cn' || range === 'zh-sg' || range === 'zh-hans' || range.startsWith('zh-hans-'))
      return 'zh-CN';
  }
  return 'en';
}
