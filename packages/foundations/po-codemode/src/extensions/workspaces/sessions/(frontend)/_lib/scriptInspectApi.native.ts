import { api } from '../../../../../../generated/client.native';
import { mapScriptInspectOutcome, type ScriptInspectResult } from './scriptInspectApiResult';

export type { ScriptInspectResult };

/** Reads one background script's live or recently retained detail snapshot for the session on native. */
export async function fetchScriptDetail(
  sessionId: string,
  scriptId: string,
  sinceRev?: number,
  signal?: AbortSignal,
): Promise<ScriptInspectResult> {
  const result = await api.session(sessionId).scriptDetail({
    params: { scriptId },
    query: sinceRev === undefined ? {} : { rev: sinceRev },
    ...(signal === undefined ? {} : { signal }),
  });
  return mapScriptInspectOutcome(result, signal);
}
