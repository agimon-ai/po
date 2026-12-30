export { apiContracts, default } from '../schemas/apiContracts';

import type { ChildRunSummary } from '../types/webSubagents';

export async function loadSavedSessionApi(input: {
  request: Request;
  readContext?: import('@agimon-ai/po-core/serverPlugin').AdmittedSessionReadContext;
  sessionId?: string;
  cwd?: string;
  childRunSummaries?: readonly ChildRunSummary[];
}): Promise<Response> {
  const { request, childRunSummaries } = input;
  if (request.method !== 'GET') return new Response(null, { status: 405 });
  const url = new URL(request.url);
  if (url.pathname !== '/runs' || url.search !== '?preview=1' || !childRunSummaries)
    return new Response(null, { status: 404 });
  const { previewChildRuns } = await import('../services/sessionSummary/preview');
  const context = input.readContext;
  context?.signal.throwIfAborted();
  if (
    context &&
    ((input.sessionId !== undefined && context.sessionId !== input.sessionId) ||
      (input.cwd !== undefined && context.cwd !== input.cwd))
  )
    return new Response(null, { status: 404 });
  return Response.json(
    { childRunSummaries: previewChildRuns(childRunSummaries) },
    { headers: { 'cache-control': 'private, no-store' } },
  );
}
