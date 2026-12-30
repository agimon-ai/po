import { PO_SANDBOX_IDENTITY_CONTRACT } from '@agimon-ai/po-core/sandboxIdentity';
import {
  PO_SERVER_HOST_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
  type PoServerHostService,
  type PoServerScopeService,
} from '@agimon-ai/po-core/serverPlugin';
import { createWorkspaceSandboxRegistry, PO_WORKSPACE_SANDBOXES_CONTRACT } from '@agimon-ai/po-core/workspaceSandboxes';
import { Effect } from 'effect';
import { expect, it } from 'vitest';

import { createSandboxProvidersRoot } from '../../../src/extensions/(backend)/_lib/sandboxProviders.edge';
import { PO_CLOUD_SANDBOX_CONTRACT } from '../../../src/schemas/cloudSandbox';

it.each([
  { bound: false, contained: false, count: 0 },
  { bound: true, contained: true, count: 0 },
  { bound: true, contained: false, count: 1 },
])('registers only a bound, outer host provider: %j', async ({ bound, contained, count }) => {
  const registry = createWorkspaceSandboxRegistry();
  const services = new Map<unknown, unknown>([
    [PO_WORKSPACE_SANDBOXES_CONTRACT, registry],
    [PO_SANDBOX_IDENTITY_CONTRACT, { contained }],
  ]);
  if (bound)
    services.set(PO_CLOUD_SANDBOX_CONTRACT, {
      id: 'cloud',
      availability: () => ({ available: true }),
      start: async () => {},
      stop: async () => {},
    });
  const scope = { resolve: (key: unknown) => services.get(key) } as PoServerScopeService;
  const ids = await Effect.runPromise(
    createSandboxProvidersRoot.pipe(
      Effect.provideService(PO_SERVER_HOST_CONTRACT, { scope: 'host' } as PoServerHostService),
      Effect.provideService(PO_SERVER_SCOPE_CONTRACT, scope),
      Effect.map(() => registry.list().map((provider) => provider.id)),
      Effect.scoped,
    ),
  );
  expect(ids).toEqual(count ? ['cloud'] : []);
  expect(registry.list()).toEqual([]);
});
