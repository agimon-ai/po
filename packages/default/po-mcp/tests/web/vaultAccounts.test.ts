import { formatMessage } from '@agimon-ai/po-core/locale';
import { describe, it, expect, vi } from 'vitest';

import {
  accountRows,
  checkFlow,
  isAccounts,
  useVaultAccounts,
} from '../../src/extensions/(frontend)/fill/_components/useVaultAccounts';
import type { McpRepositoryCatalog, McpAuthorizationFlow } from '../../src/types/webMcp';
const scope = {
  workspace: { id: 'atlas', label: 'Atlas' },
  environmentId: 'work',
  environmentLabel: 'Work',
  query: '',
  readCatalog: vi.fn(),
  authorize: vi.fn(),
  readAuthorization: vi.fn(),
  cancelAuthorization: vi.fn(),
};
const t = (_key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) =>
  formatMessage(fallback, vars);
function catalog(source = 'default'): McpRepositoryCatalog {
  return {
    repositoryId: 'atlas',
    sync: { fresh: true, reasons: [] },
    servers: [
      {
        name: 'Linear',
        tools: [],
        source: 'configured',
        state: 'not-connected',
        credentialPresent: true,
        signIn: {
          environmentId: 'work',
          grant: { environmentId: source, holder: 'account', holderId: 'not-an-identity', generation: 1, revision: 1 },
        },
      },
    ],
    diagnostics: [],
    droppedServers: [],
  };
}
describe('Vault MCP accounts', () => {
  it('requires the complete scoped host binding', () => {
    expect(isAccounts(scope)).toBe(true);
    for (const key of Object.keys(scope)) expect(isAccounts({ ...scope, [key]: undefined })).toBe(false);
  });
  it('distinguishes inherited and saved accounts without guessing provider identity', () => {
    expect(accountRows(catalog(), scope, t)[0]).toMatchObject({
      title: 'Linear · Atlas',
      detail: 'Account not verified · From Default',
      canStart: true,
    });
    const local = catalog('work');
    local.servers[0].signIn!.grant.verifiedIdentity = { issuer: 'provider.test', subject: 'Personal' };
    expect(accountRows(local, scope, t)[0]).toMatchObject({
      detail: 'Personal (provider.test) · Saved in Work',
      canStart: false,
    });
    local.servers[0].signIn = undefined;
    expect(accountRows(local, scope, t)).toEqual([]);
  });
  it('rejects foreign catalogs, wrong environments and stale actions', () => {
    const data = catalog();
    data.sync.fresh = false;
    expect(accountRows(data, scope, t)[0].canStart).toBe(false);
    expect(() => accountRows({ ...data, repositoryId: 'elsewhere' }, scope, t)).toThrow();
    expect(() => accountRows(data, { ...scope, environmentId: 'other' }, t)).toThrow();
  });
  it('accepts only the exact authorization target and flow', () => {
    const flow: McpAuthorizationFlow = {
      repositoryId: 'atlas',
      environmentId: 'work',
      serverName: 'Linear',
      id: 'flow',
      status: 'waiting',
      expiresAt: 100,
    };
    expect(checkFlow(flow, scope, 'Linear')).toBe(flow);
    for (const key of ['repositoryId', 'environmentId', 'serverName', 'id'])
      expect(() => checkFlow({ ...flow, [key]: 'another' }, scope, 'Linear', 'flow')).toThrow();
  });
});

// As in mcpSignIn.test, render the hook explicitly and retain state across search edits.
const hooks = vi.hoisted(() => ({ cursor: 0, slots: [] as unknown[], key: '' }));
vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()),
  useEffectEvent: (fn: unknown) => fn,
  useState(initial: unknown) {
    const i = hooks.cursor++;
    if (!(i in hooks.slots)) hooks.slots[i] = initial;
    return [
      hooks.slots[i],
      (v: unknown) => {
        hooks.slots[i] = typeof v === 'function' ? v(hooks.slots[i]) : v;
      },
    ];
  },
  useEffect(fn: () => void, deps: unknown[]) {
    const key = JSON.stringify(deps);
    if (hooks.key !== key) {
      hooks.key = key;
      fn();
    }
  },
}));
it.each(['completed', 'cancelled', 'failed'])('reviews and handles a %s scoped login', async (status) => {
  hooks.key = '';
  hooks.slots = [];
  vi.clearAllMocks();
  const owner = { pluginId: 'example', pluginName: 'Example' };
  const data = catalog();
  data.servers[0].pluginOwner = owner;
  scope.readCatalog.mockImplementation(async () => Response.json(data));
  const flow = { repositoryId: 'atlas', environmentId: 'work', serverName: 'Linear', id: 'flow' };
  scope.authorize.mockResolvedValue(
    Response.json({ ...flow, status: 'waiting', authorizationUrl: 'https://example.test' }),
  );
  const finish = status === 'cancelled' ? scope.cancelAuthorization : scope.readAuthorization;
  finish.mockResolvedValue(Response.json({ ...flow, status }));
  function render(query = '') {
    hooks.cursor = 0;
    return useVaultAccounts({ ...scope, query }, t);
  }
  function click(label: string) {
    const action = render().rows?.[0].actions.find((item) => item.label === label);
    if (!action || !('run' in action)) throw new Error(label);
    action.run();
  }
  expect(render().note).toContain('Checking');
  await vi.waitFor(() => expect(render('atlas').rows).toHaveLength(1));
  expect(render('other').rows).toEqual([]);
  click('Sign in for Work');
  expect(scope.authorize).not.toHaveBeenCalled();
  expect(render().rows?.[0].impact).toContain('Work sessions in Atlas');
  click('Cancel');
  click('Sign in for Work');
  click('Continue to sign in');
  expect(scope.authorize).toHaveBeenCalledWith('Linear', owner);
  await vi.waitFor(() => expect(render().rows?.[0].actions[0]).toMatchObject({ url: 'https://example.test' }));
  click(status === 'cancelled' ? 'Cancel' : 'Check status');
  expect(finish).toHaveBeenCalledWith('flow');
  await vi.waitFor(() => expect(render().busy).toBe(false));
  if (status === 'failed') expect(render().note).toContain('unavailable');
  expect(scope.readCatalog).toHaveBeenCalledTimes(status === 'failed' ? 1 : 2);
});
