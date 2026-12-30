import { t } from '@agimon-ai/po-core/web';

import { api } from '../../../../../generated/client';
import type { ScaffoldRemovalPayload, ScaffoldSetsPayload } from '../../../../types/apiRoutes';
import type { ScaffoldSetBaseline, ScaffoldSetScope } from '../../../../types/scaffold';

/**
 * The Scaffolds pages' half of this package's API. The generated client owns
 * every URL; the host's request issues it, so a remote page stays sealed.
 * Reads use the plain request, changes the step-up one.
 */

export type ScaffoldRequest = (input: string, init?: RequestInit) => Promise<Response>;

async function payloadOf<T = ScaffoldSetsPayload>(response: Response, fallback: string): Promise<T> {
  const body = (await response.json().catch(() => undefined)) as { error?: unknown } | undefined;
  if (!response.ok) {
    // `changed` marks a remove refused because the set moved on; the page asks again with the fresh outcome.
    const changed = (body as { changed?: unknown } | undefined)?.changed === true;
    throw Object.assign(new Error(typeof body?.error === 'string' ? body.error : fallback), { changed });
  }
  return body as unknown as T;
}

const routesFor = (repositoryId?: string) => (repositoryId ? api.workspace(repositoryId) : api.host);

export async function readScaffoldSets(request: ScaffoldRequest, repositoryId?: string): Promise<ScaffoldSetsPayload> {
  return payloadOf(
    await request(routesFor(repositoryId).listSets.url()),
    t('scaffold.ui.readSets', 'Po could not read your template sets.'),
  );
}

/** `scope` names the caller's own level from a host page; omitted, the change lands at the page's scope. */
export async function setScaffoldSetEnabled(
  requestWithStepUp: ScaffoldRequest,
  body: { id: string; enabled: boolean; scope?: ScaffoldSetScope },
  repositoryId?: string,
): Promise<ScaffoldSetsPayload> {
  const route = routesFor(repositoryId).setEnabled;
  const response = await requestWithStepUp(route.url(), {
    method: route.spec.method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return payloadOf(response, t('scaffold.ui.changeSet', 'Po could not change this template set.'));
}

export async function removeScaffoldSet(
  requestWithStepUp: ScaffoldRequest,
  ref: { id: string; scope?: ScaffoldSetScope; baseline: ScaffoldSetBaseline },
  repositoryId?: string,
): Promise<ScaffoldSetsPayload> {
  const route = routesFor(repositoryId).removeSet;
  const query = { id: ref.id, ...(ref.scope ? { scope: ref.scope } : {}), baseline: JSON.stringify(ref.baseline) };
  return payloadOf(
    await requestWithStepUp(route.url({ query }), {
      method: route.spec.method,
    }),
    t('scaffold.ui.removeSetFailed', 'Po could not remove this template set.'),
  );
}

/** What removing the set would do now, and the baseline the remove must carry. */
export async function prepareScaffoldSetRemoval(
  request: ScaffoldRequest,
  ref: { id: string; scope?: ScaffoldSetScope },
  repositoryId?: string,
): Promise<ScaffoldRemovalPayload> {
  const route = routesFor(repositoryId).prepareRemove;
  return payloadOf<ScaffoldRemovalPayload>(
    await request(route.url({ query: { id: ref.id, ...(ref.scope ? { scope: ref.scope } : {}) } })),
    t('scaffold.ui.prepareRemoveFailed', 'Po could not check what removing this template set changes.'),
  );
}
