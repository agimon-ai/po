import type { IntelligenceContribution } from './intelligence';

function parseTimestampMs(value: string): number {
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : Number.NaN;
}

export function findTimestampOrderingError(item: IntelligenceContribution, rootPath: string): string | undefined {
  const fieldPath = (name: string) => (rootPath === '/' ? `/${name}` : `${rootPath}.${name}`);
  const observedAtMs = parseTimestampMs(item.observedAt);
  const expiresAtMs = parseTimestampMs(item.expiresAt);
  if (!Number.isFinite(observedAtMs)) {
    return `${fieldPath('observedAt')}: must be a valid ISO-8601 timestamp.`;
  }
  if (!Number.isFinite(expiresAtMs)) {
    return `${fieldPath('expiresAt')}: must be a valid ISO-8601 timestamp.`;
  }
  if (expiresAtMs < observedAtMs) {
    return `${fieldPath('expiresAt')}: must be greater than or equal to observedAt.`;
  }
  if ((item.kind === 'direction' || item.kind === 'signal') && item.window) {
    const startAtMs = parseTimestampMs(item.window.startAt);
    const endAtMs = parseTimestampMs(item.window.endAt);
    if (!Number.isFinite(startAtMs)) {
      return `${fieldPath('window.startAt')}: must be a valid ISO-8601 timestamp.`;
    }
    if (!Number.isFinite(endAtMs)) {
      return `${fieldPath('window.endAt')}: must be a valid ISO-8601 timestamp.`;
    }
    if (endAtMs < startAtMs) {
      return `${fieldPath('window.endAt')}: must be greater than or equal to window.startAt.`;
    }
  }
  if (item.kind === 'suppression') {
    const untilMs = parseTimestampMs(item.until);
    if (!Number.isFinite(untilMs)) {
      return `${fieldPath('until')}: must be a valid ISO-8601 timestamp.`;
    }
    if (untilMs < observedAtMs) {
      return `${fieldPath('until')}: must be greater than or equal to observedAt.`;
    }
  }
  if (item.kind === 'opportunity' && item.deadline !== undefined) {
    const deadlineMs = parseTimestampMs(item.deadline);
    if (!Number.isFinite(deadlineMs)) {
      return `${fieldPath('deadline')}: must be a valid ISO-8601 timestamp.`;
    }
  }
  return undefined;
}
