import { RELOADING } from '@agimon-ai/po-contract';

/** Read the session host lazily because API mounting precedes activation. */
export interface DispatchSession {
  readonly canDispatch: () => boolean;
  readonly host:
    | {
        readonly status: { ready: boolean; committedRevision?: number };
        admitDispatch(options: { signal: AbortSignal }): Promise<void>;
      }
    | undefined;
}

/** How long a client should wait before retrying a request that met a plugin swap gap. */
const RELOADING_RETRY_AFTER_SECONDS = '1';

/** A swap-gap answer: 503 with `Retry-After` and a typed `reloading` code, never a bare 404 or 500. */
export function reloadingResponse(error: string): Response {
  return Response.json(
    { error, code: RELOADING },
    { status: 503, headers: { 'Retry-After': RELOADING_RETRY_AFTER_SECONDS } },
  );
}

/** Never wait on startup that may itself need the API. Revalidate before looking up a handler. */
export async function waitForSessionDispatch(
  session: DispatchSession,
  signal: AbortSignal,
): Promise<Response | undefined> {
  const host = session.host;
  if (!host || host.status.ready || !host.status.committedRevision) return undefined;
  try {
    await host.admitDispatch({ signal });
  } catch {
    if (signal.aborted) return new Response(null, { status: 499 });
    return reloadingResponse('Session selection is not ready.');
  }
  if (session.host !== host) return reloadingResponse('Session selection changed before dispatch.');
  return undefined;
}
