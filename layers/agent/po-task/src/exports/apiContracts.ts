import type { SavedTaskRead } from '../services/taskRepository';

export { apiContracts, default } from '../schemas/apiContracts';

export async function loadSavedSessionApi(input: SavedTaskRead & { request: Request }): Promise<Response> {
  if (input.request.method !== 'GET') return new Response(null, { status: 405 });
  const [{ taskRepository }, { createTaskHandler }] = await Promise.all([
    import('../services/taskRepository'),
    import('../services/taskReadApi'),
  ]);
  return createTaskHandler(() => taskRepository.readGraph(input).catch(() => undefined), {
    includeSummary: true,
  }).fetch(input.request);
}
