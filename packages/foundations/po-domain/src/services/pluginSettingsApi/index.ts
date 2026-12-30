import type { PoApi } from '@agimon-ai/po-core/packageApi';
import type { FileSystem } from '@agimon-ai/po-core/platform';

import { PluginSettingsError } from '../../dataTypes/pluginSettingsErrors';
import { routes } from '../../types/apiRoutes';
import {
  PLUGIN_UPLOAD_DOMAINS_QUERY,
  PLUGIN_UPLOAD_MAX_BYTES,
  PLUGIN_UPLOAD_NEW_DOMAIN_QUERY,
} from '../../types/webDomainSettings';
import { inspectPluginArchive, installPluginArchive } from '../pluginArchive';
import {
  addPluginsToDomain,
  createDomain,
  deleteDomain,
  deletePlugin,
  type PluginSettingsHost,
  readPluginSettings,
  removePluginFromDomain,
  setPluginEnabled,
  updateMarketplacePlugin,
} from '../pluginSettings';

const MAX_JSON_BYTES = 64 * 1024;
const MAX_NAME = 200;
const MAX_DESCRIPTION = 500;
const MAX_PLUGINS_PER_ADD = 200;

type RouteSpec = { readonly method: string; readonly path: string };

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status });
}

function nameOf(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() && value.length <= MAX_NAME ? value.trim() : undefined;
}

function requireName(value: unknown, field: string): string {
  const name = nameOf(value);
  if (!name) throw new PluginSettingsError({ message: `Send a ${field} name.`, status: 400 });
  return name;
}

async function jsonBody(request: Request): Promise<Record<string, unknown>> {
  const text = await request.text();
  if (text.length > MAX_JSON_BYTES)
    throw new PluginSettingsError({ message: 'The request is too large.', status: 413 });
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    throw new PluginSettingsError({ message: 'Send a JSON body.', status: 400 });
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new PluginSettingsError({ message: 'Send a JSON object.', status: 400 });
  }
  return parsed as Record<string, unknown>;
}

async function zipBody(request: Request): Promise<Uint8Array> {
  const declared = Number(request.headers.get('content-length') ?? '0');
  if (declared > PLUGIN_UPLOAD_MAX_BYTES)
    throw new PluginSettingsError({ message: 'The archive is larger than 6 MB.', status: 413 });
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes.byteLength === 0)
    throw new PluginSettingsError({ message: 'Send the zipped plugin as the request body.', status: 400 });
  return bytes;
}

async function dispatch(host: PluginSettingsHost, request: Request): Promise<Response> {
  const url = new URL(request.url);
  const at = (route: RouteSpec) => url.pathname === route.path && request.method === route.method;
  if (at(routes.view)) return json(await readPluginSettings(host));
  if (at(routes.toggle)) {
    const body = await jsonBody(request);
    if (typeof body.enabled !== 'boolean')
      throw new PluginSettingsError({ message: 'Send enabled as true or false.', status: 400 });
    return json(await setPluginEnabled(host, requireName(body.plugin, 'plugin'), body.enabled));
  }
  if (at(routes.update)) {
    const body = await jsonBody(request);
    const expected = body.expected;
    if (
      Object.keys(body).some((key) => key !== 'plugin' && key !== 'expected') ||
      !expected ||
      typeof expected !== 'object' ||
      Array.isArray(expected)
    )
      throw new PluginSettingsError({ message: 'Confirm the exact displayed marketplace release.', status: 400 });
    const pin = expected as Record<string, unknown>;
    if (
      Object.keys(pin).length !== 4 ||
      ['origin', 'package', 'version', 'integrity'].some(
        (key) => typeof pin[key] !== 'string' || !(pin[key] as string).length,
      )
    )
      throw new PluginSettingsError({
        message: 'Send the displayed origin, package, version and integrity.',
        status: 400,
      });
    return json(
      await updateMarketplacePlugin(host, requireName(body.plugin, 'plugin'), {
        origin: pin.origin as string,
        package: pin.package as string,
        version: pin.version as string,
        integrity: pin.integrity as string,
      }),
    );
  }
  if (at(routes.addToDomain)) {
    const body = await jsonBody(request);
    const plugins = Array.isArray(body.plugins) ? body.plugins.map(nameOf) : [];
    if (plugins.length === 0 || plugins.length > MAX_PLUGINS_PER_ADD || plugins.some((name) => name === undefined)) {
      throw new PluginSettingsError({ message: 'Send the plugin names to add.', status: 400 });
    }
    return json(await addPluginsToDomain(host, requireName(body.domain, 'domain'), plugins as string[]));
  }
  if (at(routes.removeFromDomain)) {
    const body = await jsonBody(request);
    return json(
      await removePluginFromDomain(host, requireName(body.domain, 'domain'), requireName(body.plugin, 'plugin')),
    );
  }
  if (at(routes.createDomain)) {
    const body = await jsonBody(request);
    const description = typeof body.description === 'string' ? body.description.trim() : '';
    if (description.length > MAX_DESCRIPTION)
      throw new PluginSettingsError({ message: 'Keep the description short.', status: 400 });
    return json(await createDomain(host, requireName(body.name, 'domain'), description || undefined));
  }
  if (at(routes.deleteDomain)) {
    return json(await deleteDomain(host, requireName((await jsonBody(request)).name, 'domain')));
  }
  if (host.workspaceRoot && [routes.deletePlugin, routes.previewUpload, routes.installUpload].some(at)) {
    throw new PluginSettingsError({
      message:
        'Plugins are added and deleted for the whole computer, in Settings > Extensions, under Codex and Claude plugins.',
      status: 409,
    });
  }
  if (at(routes.deletePlugin)) {
    return json(await deletePlugin(host, requireName((await jsonBody(request)).plugin, 'plugin')));
  }
  if (at(routes.previewUpload)) return json(await inspectPluginArchive(host, await zipBody(request)));
  if (at(routes.installUpload)) {
    const domains = (url.searchParams.get(PLUGIN_UPLOAD_DOMAINS_QUERY) ?? '')
      .split(',')
      .filter(Boolean)
      .map((value) => requireName(value, 'domain'));
    const newDomain = nameOf(url.searchParams.get(PLUGIN_UPLOAD_NEW_DOMAIN_QUERY));
    return json(await installPluginArchive(host, await zipBody(request), domains, newDomain), 201);
  }
  return json({ error: 'Not found.' }, 404);
}

/**
 * Settings > Plugins over HTTP. Mounted for the computer it edits `~/.po/domains.yaml`; mounted for a
 * workspace it edits that workspace's `.po/domains.yaml` over it. Writes are serialized per mount,
 * so two quick clicks never interleave their read-modify-write.
 */
export function createPluginSettingsApi(
  fileSystem: () => FileSystem | undefined,
  readOrigin: PluginSettingsHost['readOrigin'],
  path: PluginSettingsHost['path'],
): PoApi {
  return {
    basePath: 'plugin-settings',
    start(context) {
      let writes: Promise<unknown> = Promise.resolve();
      const guarded = async (request: Request): Promise<Response> => {
        const fs = fileSystem();
        if (!fs || !context.homeDirectory) {
          return json({ error: "Po can't reach your home directory on this hub." }, 503);
        }
        try {
          const workspaceRoot = context.scope === 'workspace' ? context.workspaceRoot : undefined;
          // A workspace mount that does not know its folder must not fall through to the computer's file.
          if (context.scope === 'workspace' && !workspaceRoot) {
            return json({ error: "Po can't reach this workspace's folder on this hub." }, 503);
          }
          return await dispatch(
            {
              fs,
              path,
              readOrigin,
              homeDirectory: context.homeDirectory,
              environment: context.environment,
              ...(workspaceRoot
                ? { workspaceRoot }
                : { workspaceRoots: (context.repositories?.() ?? []).map((repository) => repository.path) }),
            },
            request,
          );
        } catch (error) {
          if (error instanceof PluginSettingsError) return json({ error: error.message }, error.status);
          return json({ error: error instanceof Error ? error.message : String(error) }, 500);
        }
      };
      return {
        fetch(request) {
          if (request.method === 'GET') return guarded(request);
          const result = writes.then(() => guarded(request));
          writes = result.catch(() => undefined);
          return result;
        },
        close() {},
      };
    },
  };
}
