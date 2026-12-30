import { readPresetsConfig, resolveLayers } from '@agimon-ai/po-config/presets';
import type { PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import type { PoApi } from '@agimon-ai/po-core/packageApi';
import { BACKGROUND_CONTEXT, withAbortSignal, type FileSystem } from '@agimon-ai/po-core/platform';
import { DiReactiveCell } from '@agimon-ai/po-core/serverTransaction';
import type { Path } from 'effect';
import { Check } from 'typebox/value';

import { PresetPickSchema } from '../../../../../schemas/apiContracts';

export function createPresetApi(
  configPath: Path.Path,
  agent: PoHeadlessHostService | undefined,
  fs: FileSystem | undefined,
  homeDirectory: string,
): PoApi {
  return {
    basePath: 'preset',
    start: () => {
      type Option = { id: string; label: string; description: string };
      const options = new DiReactiveCell<Option[]>(1, []);
      let revision = 0;
      let loaded = -1;
      // Invalidate lazily: refreshing selection must not block on a second config read.
      const stop = agent?.subscribeSelection?.((_, { refresh }) => {
        if (refresh?.includes('preset')) revision++;
      });
      return {
        async fetch(request: Request) {
          const path = new URL(request.url).pathname;
          if (!['/current', '/options', '/pick'].includes(path))
            return Response.json({ error: 'Not found' }, { status: 404 });
          const allow = path === '/pick' ? 'POST' : 'GET';
          if (request.method !== allow)
            return Response.json({ error: 'Method not allowed' }, { status: 405, headers: { Allow: allow } });
          if (!agent) return Response.json({ error: 'Session agent unavailable' }, { status: 404 });
          const { selection, session, repoRoot, environment, configEnvironment } = agent.context;
          if (path === '/current')
            return Response.json({ preset: selection.preset, activeLayers: selection.activeLayers });
          if (!fs) return Response.json({ error: 'Configuration unavailable' }, { status: 503 });
          const read = async (signal?: AbortSignal) => {
            const io = signal ? withAbortSignal(signal, BACKGROUND_CONTEXT) : BACKGROUND_CONTEXT;
            return readPresetsConfig(fs, repoRoot, io, {
              path: configPath,
              homeDirectory,
              environment: configEnvironment ?? environment,
            });
          };
          if (path === '/options') {
            try {
              const requested = revision;
              if (stop && loaded === requested) return Response.json({ options: options.read().value });
              const available = await read(request.signal);
              const next = Object.entries(available.preset).map(([id, item]) => ({
                id,
                label: id,
                description: item.layers.join(', '),
              }));
              if (revision !== requested) return Response.json({ options: next });
              options.commit(1, next);
              loaded = requested;
              return Response.json({ options: options.read().value });
            } catch {
              return Response.json({ error: 'Configuration unavailable' }, { status: 503 });
            }
          }
          const body: unknown = await request.json().catch(() => undefined);
          if (!Check(PresetPickSchema, body)) return Response.json({ error: 'Invalid selection' }, { status: 400 });
          if (!session.settingsSwitch) return Response.json({ error: 'Switching unavailable' }, { status: 503 });
          const validate = async (signal?: AbortSignal) => {
            const available = await read(signal);
            if (!Object.hasOwn(available.preset, body.preset)) throw new Error('Preset is no longer available.');
            resolveLayers(available, body.preset);
          };
          try {
            await validate(request.signal);
            request.signal.throwIfAborted();
            let response: Response | undefined;
            await agent.changeSelection(
              { axis: 'preset', preset: body.preset },
              {
                requestId: body.requestId,
                validate,
                onAdmission({ id, status, disposition, winners }) {
                  response = Response.json({ id, status, disposition, winners });
                },
              },
            );
            return response ?? Response.json({ error: 'Switching unavailable' }, { status: 503 });
          } catch {
            return Response.json({ error: 'Selection is no longer available.' }, { status: 409 });
          }
        },
        close() {
          revision++;
          stop?.();
        },
      };
    },
  };
}
