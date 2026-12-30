import type { FileSystem } from '@agimon-ai/po-core/platform';
import type { AdmittedSessionReadContext } from '@agimon-ai/po-core/serverPlugin';
import type { Path } from 'effect';

export { apiContracts, default } from '../schemas/apiContracts';

export async function loadSavedSessionApi(input: {
  readContext?: AdmittedSessionReadContext;
  sessionId: string;
  path: Path.Path;
  cwd: string;
  homeDirectory: string;
  environment: Readonly<Record<string, string | undefined>>;
  files: FileSystem;
  request: Request;
}): Promise<Response> {
  const { path, request, environment, sessionId, files } = input;
  if (request.method !== 'GET') return new Response(null, { status: 405 });
  const { readContext } = input;
  if (
    readContext &&
    (readContext.sessionId !== sessionId || readContext.cwd !== input.cwd || readContext.signal.aborted)
  )
    return new Response(null, { status: 503 });
  const url = new URL(request.url);
  const [{ SESSION_ARTIFACT_DIR_ENV }, { routes }] = await Promise.all([
    import('../constants/artifacts'),
    import('../types/apiRoutes'),
  ]);
  if (url.pathname === routes.actions.path)
    return Response.json({ reveal: false, share: false }, { headers: { 'cache-control': 'no-store' } });
  // Only an explicit host grant, never a derived default or the storage service that creates folders.
  const grant = readContext ? readContext.artifactRoot : environment[SESSION_ARTIFACT_DIR_ENV];
  if (!grant || url.searchParams.getAll('scope').some((scope) => scope !== 'artifacts'))
    return new Response(null, { status: 503 });
  const [{ artifactRoot }, { createArtifactsApi }] = await Promise.all([
    import('../services/artifactFiles'),
    import('../services/artifactsApi'),
  ]);
  try {
    const root = artifactRoot(path, sessionId, { [SESSION_ARTIFACT_DIR_ENV]: grant });
    const response = await createArtifactsApi(path, root, { fs: files }).fetch(request);
    // Storage failures can include absolute paths. Preserve bodyless range and version responses.
    if (!response.ok && response.body) return new Response(null, { status: response.status });
    response.headers.set('cache-control', 'no-store');
    return response;
  } catch {
    return new Response(null, { status: 503 });
  }
}
