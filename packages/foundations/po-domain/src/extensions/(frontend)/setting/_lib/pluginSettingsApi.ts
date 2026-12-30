import { pluginSettings as api } from '../../../../../generated/client';
import {
  PLUGIN_UPLOAD_DOMAINS_QUERY,
  PLUGIN_UPLOAD_NEW_DOMAIN_QUERY,
  type PluginSettingsView,
  type PluginUploadPreview,
} from '../../../../types/webDomainSettings';

/**
 * The panel's half of the `plugin-settings` API. The generated client owns every URL; the caller's
 * transport issues them, plain for reads and step-up gated for every write, because each one
 * changes which code runs in your sessions.
 */
export type PluginSettingsRequest = (input: string, init?: RequestInit) => Promise<Response>;
export type PluginSettingsResult<T> = { value: T } | { error: string };

const JSON_HEADERS = { 'content-type': 'application/json' };
const ZIP_HEADERS = { 'content-type': 'application/zip' };

async function resultOf<T>(response: Response, fallback: string): Promise<PluginSettingsResult<T>> {
  let body: unknown;
  try {
    body = (await response.json()) as unknown;
  } catch {
    body = undefined;
  }
  if (!response.ok) {
    const error =
      typeof body === 'object' && body !== null && 'error' in body && typeof body.error === 'string'
        ? body.error
        : fallback;
    return { error };
  }
  return { value: body as T };
}

async function sent<T>(request: PluginSettingsRequest, url: string, init: RequestInit, fallback: string) {
  try {
    return await resultOf<T>(await request(url, init), fallback);
  } catch (error) {
    return { error: error instanceof Error ? error.message : fallback };
  }
}

/** The computer's mount, or one workspace's when the page is opened for it. */
const mount = (workspaceId: string | undefined) => (workspaceId === undefined ? api.host : api.workspace(workspaceId));

export async function readPluginSettings(
  request: PluginSettingsRequest,
  workspaceId?: string,
): Promise<PluginSettingsResult<PluginSettingsView>> {
  return await sent(request, mount(workspaceId).view.url(), {}, 'Your plugins could not be read.');
}

type ChangeRoute = 'toggle' | 'addToDomain' | 'removeFromDomain' | 'createDomain' | 'deleteDomain' | 'deletePlugin';

/** One JSON write; the server answers with the whole page again, so the panel never patches locally. */
export async function changePluginSettings(
  requestWithStepUp: PluginSettingsRequest,
  route: ChangeRoute,
  body: Record<string, unknown>,
  workspaceId?: string,
): Promise<PluginSettingsResult<PluginSettingsView>> {
  const target = mount(workspaceId)[route];
  return await sent(
    requestWithStepUp,
    target.url(),
    { method: target.spec.method, headers: JSON_HEADERS, body: JSON.stringify(body) },
    'The change could not be saved.',
  );
}

export async function previewPluginUpload(
  requestWithStepUp: PluginSettingsRequest,
  archive: Blob,
): Promise<PluginSettingsResult<PluginUploadPreview>> {
  const target = api.host.previewUpload;
  return await sent(
    requestWithStepUp,
    target.url(),
    { method: target.spec.method, headers: ZIP_HEADERS, body: archive },
    'Po could not read the archive.',
  );
}

export async function installPluginUpload(
  requestWithStepUp: PluginSettingsRequest,
  archive: Blob,
  domains: readonly string[],
  newDomain: string | undefined,
): Promise<PluginSettingsResult<PluginSettingsView>> {
  const target = api.host.installUpload;
  const url = target.url({
    query: {
      ...(domains.length > 0 ? { [PLUGIN_UPLOAD_DOMAINS_QUERY]: domains.join(',') } : {}),
      ...(newDomain ? { [PLUGIN_UPLOAD_NEW_DOMAIN_QUERY]: newDomain } : {}),
    },
  });
  return await sent(
    requestWithStepUp,
    url,
    { method: target.spec.method, headers: ZIP_HEADERS, body: archive },
    'The plugin could not be added.',
  );
}
