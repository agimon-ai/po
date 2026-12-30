import { domainNamesOf, loadDomainsAsync } from '@agimon-ai/po-config/domains';
import type { PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import type { PoApi } from '@agimon-ai/po-core/packageApi';
import { BACKGROUND_CONTEXT, withAbortSignal, type FileSystem } from '@agimon-ai/po-core/platform';
import type { Path } from 'effect';
import { Check } from 'typebox/value';

import { DomainPickSchema } from '../../../../../schemas/apiContracts';
import { PO_RESOURCE_CATALOG_ENTRY_TYPE, type ResourceCatalogProjection } from '../../../../../schemas/resourceCatalog';

export function createDomainsApi(
  agent: PoHeadlessHostService | undefined,
  fs?: FileSystem,
  paths?: Path.Path,
  names: (manifest: Parameters<typeof domainNamesOf>[0]) => readonly string[] = domainNamesOf,
): PoApi {
  return {
    basePath: 'domains',
    start: () => ({
      async fetch(request: Request) {
        const path = new URL(request.url).pathname;
        if (!['/current', '/options', '/pick'].includes(path))
          return Response.json({ error: 'Not found' }, { status: 404 });
        const allow = path === '/pick' ? 'POST' : 'GET';
        if (request.method !== allow)
          return Response.json({ error: 'Method not allowed' }, { status: 405, headers: { Allow: allow } });
        if (!agent) return Response.json({ error: 'Session agent unavailable' }, { status: 404 });
        const { selection, session, repoRoot, environment, configEnvironment, configHomeDirectory } = agent.context;
        if (path === '/current') return Response.json({ domains: selection.domains });
        const homeDirectory = configHomeDirectory ?? environment.HOME;
        if (!fs || !paths || !homeDirectory)
          return Response.json({ error: 'Configuration unavailable' }, { status: 503 });
        const read = async (signal?: AbortSignal) => {
          const io = signal ? withAbortSignal(signal, BACKGROUND_CONTEXT) : BACKGROUND_CONTEXT;
          return names(
            await loadDomainsAsync(fs, repoRoot, io, homeDirectory, configEnvironment ?? environment, null, paths),
          );
        };
        if (path === '/options') {
          try {
            const available = await read(request.signal);
            return Response.json({ options: available.map((id) => ({ id, label: id })) });
          } catch {
            return Response.json({ error: 'Configuration unavailable' }, { status: 503 });
          }
        }
        const body: unknown = await request.json().catch(() => undefined);
        if (!Check(DomainPickSchema, body)) return Response.json({ error: 'Invalid selection' }, { status: 400 });
        if (!session.settingsSwitch) return Response.json({ error: 'Switching unavailable' }, { status: 503 });
        const validate = async (signal?: AbortSignal) => {
          const available = await read(signal);
          if (body.domains.some((id) => !available.includes(id))) throw new Error('Domain is no longer available.');
        };
        try {
          await validate(request.signal);
          request.signal.throwIfAborted();
          let response: Response | undefined;
          await agent.changeSelection(
            { axis: 'domains', domains: body.domains },
            {
              requestId: body.requestId,
              validate,
              onAdmission({ id, status, disposition, winners }) {
                response = Response.json({ id, status, disposition, winners });
              },
              async afterApply() {
                const projection: ResourceCatalogProjection = { version: 1, revision: Date.now() };
                await session.appendCustomEntry(PO_RESOURCE_CATALOG_ENTRY_TYPE, projection);
              },
            },
          );
          return response ?? Response.json({ error: 'Switching unavailable' }, { status: 503 });
        } catch {
          return Response.json({ error: 'Selection is no longer available.' }, { status: 409 });
        }
      },
      close() {},
    }),
  };
}
