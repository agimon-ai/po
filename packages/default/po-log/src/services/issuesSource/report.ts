import type { AgentIssueSample, IssuesReport } from '../../types/issuesSource';

const MALFORMED = 'The log sink returned output this version cannot read.';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1;
}

function isNonNegativeNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function counts(value: unknown): Record<string, number> {
  if (value === undefined) return {};
  if (!isRecord(value)) throw new Error(MALFORMED);
  const out: Record<string, number> = {};
  for (const [key, count] of Object.entries(value)) {
    if (!isNonNegativeInt(count)) throw new Error(MALFORMED);
    out[key] = count;
  }
  return out;
}

function nullableText(value: unknown): string | null {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value !== 'string') throw new Error(MALFORMED);
  return value;
}

function toSample(value: unknown): AgentIssueSample {
  if (!isRecord(value)) throw new Error(MALFORMED);
  if (
    typeof value.fingerprint !== 'string' ||
    !isPositiveInt(value.occurrenceCount) ||
    typeof value.category !== 'string' ||
    typeof value.timestamp !== 'string' ||
    typeof value.level !== 'string' ||
    typeof value.message !== 'string'
  ) {
    throw new Error(MALFORMED);
  }
  // The sink leaves detail null when the message already is the detail.
  const detail = nullableText(value.detail) ?? value.message;
  return {
    fingerprint: value.fingerprint,
    occurrenceCount: value.occurrenceCount,
    category: value.category,
    timestamp: value.timestamp,
    level: value.level,
    message: value.message,
    detail,
    tool: nullableText(value.tool),
    errorType: nullableText(value.errorType),
    agentName: nullableText(value.agentName),
    model: nullableText(value.model),
    statusCode: nullableText(value.statusCode),
  };
}

/**
 * Validates and maps an agent-issues report from the worker reader or injected runner.
 * Rejects malformed required fields or sample rows instead of fabricating counts or dropping rows.
 * Preserves absent legacy scan-coverage fields as `undefined`.
 */
export function toReport(raw: unknown): IssuesReport {
  if (!isRecord(raw)) throw new Error(MALFORMED);
  if (!isNonNegativeInt(raw.totalIssues) || !isNonNegativeInt(raw.uniqueIncidents) || !Array.isArray(raw.issues)) {
    throw new Error(MALFORMED);
  }
  const samples = raw.issues.map(toSample);

  if (raw.scanned !== undefined && !isNonNegativeInt(raw.scanned)) throw new Error(MALFORMED);
  if (raw.matchingLogs !== undefined && !isNonNegativeInt(raw.matchingLogs)) throw new Error(MALFORMED);
  if (raw.truncated !== undefined && typeof raw.truncated !== 'boolean') throw new Error(MALFORMED);
  if (raw.coveragePercent !== undefined && (!isNonNegativeNumber(raw.coveragePercent) || raw.coveragePercent > 100)) {
    throw new Error(MALFORMED);
  }
  if (raw.scanned !== undefined && raw.matchingLogs !== undefined && raw.scanned > raw.matchingLogs) {
    throw new Error(MALFORMED);
  }

  return {
    totalIssues: raw.totalIssues,
    uniqueIncidents: raw.uniqueIncidents,
    byCategory: counts(raw.byCategory),
    byTool: counts(raw.byTool),
    byErrorType: counts(raw.byErrorType),
    samples,
    ...(raw.scanned === undefined ? {} : { scanned: raw.scanned }),
    ...(raw.matchingLogs === undefined ? {} : { matchingLogs: raw.matchingLogs }),
    ...(raw.truncated === undefined ? {} : { truncated: raw.truncated }),
    ...(raw.coveragePercent === undefined ? {} : { coveragePercent: raw.coveragePercent }),
  };
}
