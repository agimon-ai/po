import { sealedHttpSession } from './sealedSession';

const APPLY_ROUTE = '/api/staged-update/apply';

/** Moves the staged build live on this computer, then reloads the page onto it. */
export async function applyStagedUpdate(reload: () => void = () => window.location.reload()): Promise<void> {
  const response = await sealedHttpSession.fetch(APPLY_ROUTE, { method: 'POST' });
  if (!response.ok) throw new Error(`Could not apply the update (${response.status}).`);
  reload();
}
