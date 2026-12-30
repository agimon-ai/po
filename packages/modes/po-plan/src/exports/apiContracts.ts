import type { FileSystem } from '@agimon-ai/po-core/platform';
import type { AdmittedSessionReadContext } from '@agimon-ai/po-core/serverPlugin';
import type { Path } from 'effect';

export { apiContracts, default } from '../schemas/apiContracts';

export async function loadSavedSessionApi(input: {
  readContext?: AdmittedSessionReadContext;
  sessionId: string;
  cwd: string;
  homeDirectory: string;
  environment: Readonly<Record<string, string | undefined>>;
  path: Path.Path;
  files: FileSystem;
  request: Request;
}): Promise<Response> {
  const { request, sessionId, files, homeDirectory, environment } = input;
  if (request.method !== 'GET') return new Response(null, { status: 405 });
  const { routes } = await import('../types/apiRoutes');
  if (new URL(request.url).pathname !== routes.current.path) return new Response(null, { status: 404 });
  const { readContext } = input;
  if (readContext && (readContext.sessionId !== sessionId || readContext.cwd !== input.cwd))
    return new Response(null, { status: 404 });
  const { PlanRepository } = await import('../services/planRepository');
  const { PlanPointerService } = await import('../services/planPointer');
  return PlanRepository.current(
    {
      sessionId,
      fileSystem: files,
      pointers: new PlanPointerService({ path: input.path, env: environment, homeDirectory, fileSystem: files }),
    },
    readContext?.signal ?? request.signal,
  );
}
