import type { HomeSnapshot } from '@agimon-ai/po-core/sessionProtocol';
export interface HealthProps {
  homeSnapshot?: HomeSnapshot;
}
export function healthModel(snapshot: HomeSnapshot | undefined, t: (key: string, fallback: string) => string) {
  const source = 'operational-health';
  const statuses = snapshot?.sources.filter((s) => s.source === source) ?? [];
  const rows =
    snapshot?.items.filter(
      (item) =>
        item.source === source &&
        item.kind === 'failure' &&
        item.detail &&
        statuses.some((s) => s.workspaceId === item.workspaceId && s.coverage !== 'unavailable'),
    ) ?? [];
  const count = statuses.reduce((sum, s) => sum + (s.counts?.failure ?? 0), 0);
  const complete = statuses.length > 0 && statuses.every((s) => s.coverage === 'ready' && s.counts);
  const summary =
    count || rows.length
      ? t('intelligence.health.risk', 'Objectives at risk') + ': ' + Math.max(count, rows.length)
      : complete
        ? t('intelligence.health.clear', 'No reported objective risks')
        : '';
  const coverage = statuses.some((s) => s.coverage !== 'unavailable')
    ? t('intelligence.health.partial', 'Partial coverage')
    : t('intelligence.health.unavailable', 'Health unavailable');
  return {
    rows,
    hasRisks: count > 0 || rows.length > 0,
    summary: complete ? summary : [summary, coverage].filter(Boolean).join(' · '),
  };
}
