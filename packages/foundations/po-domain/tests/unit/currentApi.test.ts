import { PoHeadlessHost, type PoHeadlessHostService, type PoHeadlessSelection } from '@agimon-ai/po-core/headless';
import type { PoApiContext } from '@agimon-ai/po-core/packageApi';
import type { FileSystem } from '@agimon-ai/po-core/platform';
import { buildContribution } from '@agimon-ai/po-core/pluginAbi';
import { PO_FS_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Context, Effect, Path } from 'effect';
import { Check } from 'typebox/value';
import { describe, expect, it, vi } from 'vitest';

import { createDomainsApi } from '../../src/extensions/workspaces/sessions/(backend)/_lib/domainsApi';
import route from '../../src/extensions/workspaces/sessions/(backend)/api/domains/route.server';
import { apiContracts } from '../../src/schemas/apiContracts';
import { makeWorkspaceEngine, WorkspaceEngine } from '../../src/services/workspaceEngine';

type Agent = Pick<PoHeadlessHostService, 'context'>;

/** The routed file, built against the session agent the way the host builds it. */
async function start(agent: Agent) {
  const api = await Effect.runPromise(
    buildContribution(
      route,
      Context.make(PoHeadlessHost, agent as PoHeadlessHostService).pipe(
        Context.add(WorkspaceEngine, Effect.runSync(makeWorkspaceEngine)),
        Context.add(PO_FS_CONTRACT, {} as FileSystem),
        Context.add(Path.Path, createNodePlatform().path),
      ),
    ),
  );
  expect(api.basePath).toBe('domains');
  return api.start({} as PoApiContext);
}

function startWithoutAgent() {
  return createDomainsApi(undefined).start({} as PoApiContext);
}
const request = (path = '/current', method = 'GET') => new Request(`http://localhost${path}`, { method });

describe('current selection API', () => {
  it('reads live selection and matches its session contract', async () => {
    let selection: PoHeadlessSelection = { preset: 'work', activeLayers: ['base'], domains: ['work'], state: {} };
    const agent = {
      get context() {
        return { selection };
      },
    } as Agent;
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
      basePath: 'domains',
      path: '/current',
      method: 'GET',
      authentication: 'owner',
    });
    expect(await read()).toEqual({ domains: ['work'] });
    selection = { preset: 'review', activeLayers: [], domains: [], profile: 'personal', state: {} };
    expect(await read()).toEqual({ domains: [] });
    handler.close();
  });

  it('rejects unavailable agents, unknown paths and unsupported methods', async () => {
    const handler = startWithoutAgent();
    expect((await handler.fetch(request())).status).toBe(404);
    expect((await handler.fetch(request('/unknown'))).status).toBe(404);
    const response = await handler.fetch(request('/current', 'POST'));
    expect(response.status).toBe(405);
    expect(response.headers.get('Allow')).toBe('GET');
    handler.close();
  });
});

const choices = ['dev', 'review'];
vi.mock('@agimon-ai/po-config/domains', () => ({
  loadDomainsAsync: async () => ({ domains: Object.fromEntries(choices.map((name) => [name, {}])), aliases: {} }),
  domainNamesOf: () => [...choices],
}));

it('lists canonical ids and admits typed choices with a fresh availability check', async () => {
  const admission = {
    id: 'switch',
    status: 'accepted' as const,
    disposition: 'queued' as const,
    winners: { domains: { requestId: 'req', revision: 3 } },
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
  const response = await handler.fetch(request('/options'));
  expect(await response.json()).toMatchObject({ options: choices.map((id) => ({ id, label: id })) });
  const pick = async (value: unknown) =>
    handler.fetch(
      new Request('http://localhost/pick', {
        method: 'POST',
        body: JSON.stringify({ requestId: 'req', domains: value }),
      }),
    );
  expect((await pick(null)).status).toBe(400);
  expect((await pick(['missing'])).status).toBe(409);
  expect(changeSelection).not.toHaveBeenCalled();
  expect(await (await pick([])).json()).toEqual(admission);
  expect(changeSelection.mock.calls[0]?.[0]).toEqual({ axis: 'domains', domains: [] });
  expect(publish).not.toHaveBeenCalled();
  await changeSelection.mock.calls[0]?.[1]?.afterApply?.();
  expect(publish).toHaveBeenCalledOnce();
  expect(await (await pick(['review'])).json()).toEqual(admission);
  const options = changeSelection.mock.calls.at(-1)?.[1];
  expect(options?.requestId).toBe('req');
  choices.pop();
  try {
    await expect(options?.validate?.()).rejects.toThrow('no longer available');
  } finally {
    choices.push('review');
    handler.close();
  }
});
