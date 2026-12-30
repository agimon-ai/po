import type {
  BackgroundScriptDetail,
  BackgroundScriptDetailFull,
  BackgroundScriptSummaryView,
} from '../../../../../types/backgroundScripts';

const UNREACHABLE = 'Offline. Unable to reach the server.';

export type ScriptInspectResult =
  | { readonly kind: 'ok'; readonly detail: BackgroundScriptDetailFull }
  | { readonly kind: 'unchanged'; readonly rev: number; readonly script: BackgroundScriptSummaryView }
  | { readonly kind: 'not-found'; readonly message: string }
  | { readonly kind: 'unauthorized'; readonly status: 401 | 403; readonly message: string }
  | { readonly kind: 'host-unavailable'; readonly status: 502 | 503; readonly message: string }
  | { readonly kind: 'offline'; readonly aborted: boolean; readonly message: string }
  | { readonly kind: 'error'; readonly status?: number; readonly message: string };

interface ApiOutcome {
  ok: boolean;
  status: number;
  data?: unknown;
  error?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isValidSummary(value: unknown): value is BackgroundScriptSummaryView {
  if (!isRecord(value)) return false;
  return (
    typeof value.id === 'string' &&
    typeof value.label === 'string' &&
    typeof value.startedAt === 'string' &&
    (value.status === 'running' || value.status === 'reporting' || value.status === 'terminal') &&
    typeof value.callsCount === 'number' &&
    typeof value.inspectable === 'boolean'
  );
}

function isValidDetailResponse(value: unknown): value is BackgroundScriptDetail {
  if (!isRecord(value) || typeof value.rev !== 'number' || !isValidSummary(value.script)) return false;
  if (value.unchanged === true) return true;
  if (value.unchanged !== false) return false;
  return (
    (value.phase === 'live' || value.phase === 'terminal') &&
    typeof value.code === 'string' &&
    typeof value.codeTruncated === 'boolean' &&
    typeof value.outputTruncated === 'boolean' &&
    Array.isArray(value.calls) &&
    typeof value.totalCalls === 'number' &&
    typeof value.omittedCallsCount === 'number' &&
    typeof value.callsTruncated === 'boolean' &&
    typeof value.imageCount === 'number'
  );
}

/** Maps a generated client result into the inspector's explicit status union. */
export function mapScriptInspectOutcome(result: ApiOutcome, signal?: AbortSignal): ScriptInspectResult {
  if (!result.ok) {
    if (result.status === 0) {
      return {
        kind: 'offline',
        aborted: signal?.aborted === true,
        message: signal?.aborted === true ? '' : UNREACHABLE,
      };
    }
    const fallback = `The server answered ${String(result.status)}.`;
    const message = typeof result.error === 'string' && result.error !== '' ? result.error : fallback;
    if (result.status === 401 || result.status === 403) {
      return { kind: 'unauthorized', status: result.status, message };
    }
    if (result.status === 404) {
      return { kind: 'not-found', message };
    }
    if (result.status === 502 || result.status === 503) {
      return { kind: 'host-unavailable', status: result.status, message };
    }
    return { kind: 'error', status: result.status, message };
  }

  if (!isValidDetailResponse(result.data)) {
    return { kind: 'error', status: result.status, message: 'The server returned an invalid script detail payload.' };
  }
  if (result.data.unchanged) {
    return { kind: 'unchanged', rev: result.data.rev, script: result.data.script };
  }
  return { kind: 'ok', detail: result.data };
}
