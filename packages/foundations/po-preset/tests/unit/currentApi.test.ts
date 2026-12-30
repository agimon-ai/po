import type { PoHeadlessHostService, PoHeadlessSelection } from '@agimon-ai/po-core/headless';
import type { PoApiContext } from '@agimon-ai/po-core/packageApi';
import type { FileSystem } from '@agimon-ai/po-core/platform';
import { buildContribution } from '@agimon-ai/po-core/pluginAbi';
import { PO_FS_CONTRACT, PO_HOST_RUNTIME_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Context, Effect, Path } from 'effect';
import { Check } from 'typebox/value';
import { describe, expect, it, vi } from 'vitest';

import route from '../../src/extensions/workspaces/sessions/(backend)/api/preset/route.server';
import presetRoot from '../../src/extensions/workspaces/sessions/(backend)/root.server';
import { apiContracts } from '../../src/schemas/apiContracts';

const idleAgent = {
  context: { selection: { preset: 'work', activeLayers: [], domains: [], state: {} } },
} as unknown as PoHeadlessHostService;

const HOME_DIRECTORY = '/admitted-home';

async function start(agent: PoHeadlessHostService = idleAgent, homeDirectory = HOME_DIRECTORY) {
  const api = await Effect.runPromise(
    buildContribution(
      route,
      Context.make(presetRoot.tag, agent).pipe(
        Context.add(PO_FS_CONTRACT, {} as FileSystem),
        Context.add(PO_HOST_RUNTIME_CONTRACT, { homeDirectory } as Effect.Success<typeof PO_HOST_RUNTIME_CONTRACT>),
        Context.add(Path.Path, createNodePlatform().path),
      ),
    ),
  );
  expect(api.basePath).toBe('preset');
  return api.start({} as PoApiContext);
}
const request = (path = '/current', method = 'GET') => new Request(`http://localhost${path}`, { method });

describe('current selection API', () => {
  it('reads live selection and matches its session contract', async () => {
    let selection: PoHeadlessSelection = { preset: 'work', activeLayers: ['base'], domains: ['work'], state: {} };
    const agent = {
      get context() {
        return { selection };
      },
    } as unknown as PoHeadlessHostService;
    const handler = await start(agent);
    const read = async () => {
      const response = await handler.fetch(request());
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(Check(apiContracts.http[0]!.responses['200']!.schema!, body)).toBe(true);
      return body;
    };
    expect(apiContracts.http[0]).toMatchObject({
      scope: 'session',
      basePath: 'preset',
      path: '/current',
      method: 'GET',
      authentication: 'owner',
    });
    expect(await read()).toEqual({ preset: 'work', activeLayers: ['base'] });
    selection = { preset: 'review', activeLayers: [], domains: [], profile: 'personal', state: {} };
    expect(await read()).toEqual({ preset: 'review', activeLayers: [] });
    handler.close();
  });

  // The route reads the session root, which waits for the headless host, so it never runs without an agent.
  it('rejects unknown paths and unsupported methods', async () => {
    const handler = await start();
    expect((await handler.fetch(request('/unknown'))).status).toBe(404);
    const response = await handler.fetch(request('/current', 'POST'));
    expect(response.status).toBe(405);
    expect(response.headers.get('Allow')).toBe('GET');
    handler.close();
  });
});

const choices = ['dev', 'review'];
const readPresetsConfig = vi.fn(async (_fs: unknown, _repoRoot: unknown, _io: unknown, _options: unknown) => ({
  preset: Object.fromEntries(choices.map((name) => [name, { layers: [] }])),
}));
vi.mock('@agimon-ai/po-config/presets', () => ({
  readPresetsConfig: (fs: unknown, repoRoot: unknown, io: unknown, options: unknown) =>
    readPresetsConfig(fs, repoRoot, io, options),
  resolveLayers: () => [],
}));

it('lists canonical ids and admits typed choices with a fresh availability check', async () => {
  const admission = {
    id: 'switch',
    status: 'accepted' as const,
    disposition: 'queued' as const,
    winners: { preset: { requestId: 'session-1', revision: 3 } },
  };
  const publish = vi.fn();
  const changeSelection = vi.fn<PoHeadlessHostService['changeSelection']>(async (_, options) => {
    options?.onAdmission?.({ ...admission, settled: new Promise(() => {}) });
  });
  const agent = {
    context: { environment: { HOME: '/home' }, session: { settingsSwitch: {}, appendCustomEntry: publish } },
    changeSelection,
  } as unknown as PoHeadlessHostService;
  const handler = await start(agent);
  readPresetsConfig.mockClear();
  const response = await handler.fetch(request('/options'));
  expect(await response.json()).toMatchObject({ options: choices.map((id) => ({ id, label: id })) });
  expect(readPresetsConfig).toHaveBeenLastCalledWith(
    expect.anything(),
    undefined,
    expect.anything(),
    expect.objectContaining({ homeDirectory: HOME_DIRECTORY, environment: { HOME: '/home' } }),
  );
  const pick = async (value: unknown, requestId = 'session-1') =>
    handler.fetch(
      new Request('http://localhost/pick', {
        method: 'POST',
        body: JSON.stringify({ requestId, preset: value }),
      }),
    );
  expect((await pick('review', 'session 1')).status).toBe(400);
  expect((await pick([])).status).toBe(400);
  expect((await pick('missing')).status).toBe(409);
  expect(changeSelection).not.toHaveBeenCalled();

  readPresetsConfig.mockClear();
  expect(await (await pick('review')).json()).toEqual(admission);
  expect(readPresetsConfig).toHaveBeenCalledWith(
    expect.anything(),
    undefined,
    expect.anything(),
    expect.objectContaining({ homeDirectory: HOME_DIRECTORY, environment: { HOME: '/home' } }),
  );
  const options = changeSelection.mock.calls.at(-1)?.[1];
  expect(options?.requestId).toBe('session-1');
  readPresetsConfig.mockClear();
  choices.pop();
  try {
    await expect(options?.validate?.()).rejects.toThrow('no longer available');
    expect(readPresetsConfig).toHaveBeenCalledWith(
      expect.anything(),
      undefined,
      expect.anything(),
      expect.objectContaining({ homeDirectory: HOME_DIRECTORY, environment: { HOME: '/home' } }),
    );
  } finally {
    choices.push('review');
    handler.close();
  }
});

it('refreshes preset options in the same mounted handler and unsubscribes on close', async () => {
  const stop = vi.fn();
  const subscribeSelection = vi.fn<PoHeadlessHostService['subscribeSelection']>(() => stop);
  const handler = await start({ ...idleAgent, subscribeSelection });
  const read = async () => (await handler.fetch(request('/options'))).json();
  expect(await read()).toMatchObject({ options: [{ id: 'dev' }, { id: 'review' }] });
  choices.push('test');
  try {
    await subscribeSelection.mock.calls[0]![0](idleAgent.context.selection, { refresh: ['preset'] });
    expect(await read()).toMatchObject({ options: [{ id: 'dev' }, { id: 'review' }, { id: 'test' }] });
    expect(subscribeSelection).toHaveBeenCalledTimes(1);
  } finally {
    choices.pop();
    handler.close();
  }
  expect(stop).toHaveBeenCalledTimes(1);
});
