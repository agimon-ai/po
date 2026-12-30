import { planModes as api } from '../../../../generated/client.native';
import type { PlanModeDraft, PlanModesView, PlanModesWrite } from '../../../types/planModes';

/**
 * The Settings panels' half of the `plan-modes` API. The generated client owns the URLs; the caller's
 * request issues them, so writes go through the step-up request and reads through the plain one.
 */
export type PlanModesRequest = (input: string, init?: RequestInit) => Promise<Response>;

/** Host Settings edits `config.yaml`; a workspace's settings edit its `.po/config.yaml`. */
export type PlanModesPlace = { readonly scope: 'host' } | { readonly scope: 'workspace'; readonly workspaceId: string };

/**
 * Classified by status, never by message text. `conflict` carries the fresh list the server reread, so
 * the page can show it and keep the draft; `invalid` carries the server's fix for the field.
 */
export type PlanModesResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly kind: 'conflict'; readonly view?: PlanModesView }
  | { readonly ok: false; readonly kind: 'invalid'; readonly error: string }
  | { readonly ok: false; readonly kind: 'failed' };

const JSON_HEADERS = { 'content-type': 'application/json' };

const routesFor = (place: PlanModesPlace) => (place.scope === 'host' ? api.host : api.workspace(place.workspaceId));

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function resultOf<T>(response: Response): Promise<PlanModesResult<T>> {
  let body: unknown;
  try {
    body = (await response.json()) as unknown;
  } catch {
    body = undefined;
  }
  if (response.ok) return { ok: true, value: body as T };
  if (response.status === 409)
    return {
      ok: false,
      kind: 'conflict',
      ...(isRecord(body) && isRecord(body.view) ? { view: body.view as unknown as PlanModesView } : {}),
    };
  if (response.status === 400 && isRecord(body) && typeof body.error === 'string')
    return { ok: false, kind: 'invalid', error: body.error };
  return { ok: false, kind: 'failed' };
}

async function send<T>(request: PlanModesRequest, url: string, init?: RequestInit): Promise<PlanModesResult<T>> {
  try {
    return await resultOf<T>(await request(url, init));
  } catch {
    // Offline or refused before an answer: the page says it could not save and keeps the draft.
    return { ok: false, kind: 'failed' };
  }
}

export function readPlanModes(
  request: PlanModesRequest,
  place: PlanModesPlace,
): Promise<PlanModesResult<PlanModesView>> {
  return send(request, routesFor(place).modes.url());
}

export function savePlanMode(
  requestWithStepUp: PlanModesRequest,
  place: PlanModesPlace,
  draft: PlanModeDraft,
  expectedHash: string,
): Promise<PlanModesResult<PlanModesWrite>> {
  const route = routesFor(place).saveMode;
  return send(requestWithStepUp, route.url(), {
    method: route.spec.method,
    headers: JSON_HEADERS,
    body: JSON.stringify({
      id: draft.id.trim(),
      label: draft.label.trim(),
      ...(draft.description.trim() ? { description: draft.description.trim() } : {}),
      brief: draft.brief.trim(),
      expectedHash,
    }),
  });
}

export function removePlanMode(
  requestWithStepUp: PlanModesRequest,
  place: PlanModesPlace,
  id: string,
  expectedHash: string,
): Promise<PlanModesResult<PlanModesWrite>> {
  const route = routesFor(place).removeMode;
  return send(requestWithStepUp, route.url(), {
    method: route.spec.method,
    headers: JSON_HEADERS,
    body: JSON.stringify({ id, expectedHash }),
  });
}
