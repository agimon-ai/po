import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';

import { defineRoot, defineService } from '../../src/extensions/effectExtensionFile';
import { defineEffectServerPlugin } from '../../src/extensions/effectServerPlugin';
import { defineServiceContract } from '../../src/schemas/serverScope';
import { PoServerScope } from '../../src/server/serverScope';
import { scopePlugin } from '../support/effectPlugin';

describe('PoServerScopeTree snapshot runtime services', () => {
  it('resolves po/server-scope and po/server-host while missing bindings stay waiting', async () => {
    const host = await PoServerScope.open('host');
    const session = await PoServerScope.open('session', host);
    try {
      const scopeContract = defineServiceContract<unknown>('po/server-scope', { scope: 'session' });
      const hostContract = defineServiceContract<unknown>('po/server-host', { scope: 'session' });
      const missing = defineServiceContract<unknown>('test/missing', { scope: 'session' });
      await session.install([
        scopePlugin('consumer', () => undefined, { inject: [scopeContract, hostContract, missing] }),
      ]);
      const snapshot = session.snapshot();
      const status = (name: string) => snapshot.edges.find((edge) => edge.name === name);
      expect(status('po/server-scope')).toMatchObject({
        status: 'resolved',
        service: `${session.label}:service:po/server-scope`,
      });
      expect(status('po/server-host')).toMatchObject({
        status: 'resolved',
        service: `${host.label}:service:po/server-host`,
      });
      expect(status('test/missing')).toMatchObject({ status: 'waiting', service: null });
      const hostService = snapshot.services.find((service) => service.name === 'po/server-host')!;
      expect(hostService).toMatchObject({ public: true, owner: { kind: 'host', packageName: null } });
      expect(snapshot.services.filter((service) => service.name === 'po/server-host')).toHaveLength(1);
    } finally {
      await session.dispose();
      await host.dispose();
    }
  });
});

it('requires explicit projection metadata and a matching workspace injection', async () => {
  const engine = defineServiceContract<unknown>('test/engine', { scope: 'workspace' });
  const facade = defineServiceContract<unknown>()('test/facade', {
    scope: 'session',
    description: 'Facade',
    projectionOf: engine.name,
  });
  const plain = defineServiceContract<unknown>('test/plain', { scope: 'session' });
  const invalid = defineServiceContract<unknown>('test/invalid', { scope: 'session', projectionOf: 'test/missing' });
  const workspace = await PoServerScope.open('workspace');
  const session = await PoServerScope.open('session', workspace);
  try {
    await workspace.install([
      defineEffectServerPlugin({
        name: 'engine',
        provides: { workspace: [engine] },
        workspace: {
          contributions: {},
          roots: [
            defineRoot(Effect.void, {
              services: [defineService(engine, Effect.succeed({ secret: 'private-value', run: () => undefined }))],
            }),
          ],
        },
      }),
    ]);
    await session.install([
      defineEffectServerPlugin({
        name: 'facades',
        provides: { session: [facade, plain, invalid] },
        session: {
          contributions: {},
          roots: [
            defineRoot(Effect.void, {
              inject: [engine],
              services: [
                defineService(facade, Effect.succeed({})),
                defineService(plain, Effect.succeed({})),
                defineService(invalid, Effect.succeed({})),
              ],
            }),
          ],
        },
      }),
    ]);
    const snapshot = session.snapshot();
    const service = (name: string) => snapshot.services.find((item) => item.name === name);
    expect(workspace.snapshot().services.find((item) => item.name === engine.name)?.provenance).toBe('native');
    expect(service(engine.name)).toMatchObject({
      provenance: 'inherited',
      declaredScope: 'workspace',
      physicalScope: 'workspace',
    });

    expect(service(facade.name)).toMatchObject({ provenance: 'session-projection', projectionOf: engine.name });
    for (const tag of [plain, invalid]) {
      expect(service(tag.name)?.provenance).toBe('native');
      expect(service(tag.name)?.projectionOf).toBeUndefined();
    }
    expect(JSON.stringify(snapshot)).not.toContain('private-value');
    expect(snapshot.diagnostics).toEqual([]);
    const shadow = defineServiceContract<unknown>(engine.name, { scope: 'session' });
    await session.install([
      defineEffectServerPlugin({
        name: 'shadow',
        provides: { session: [shadow] },
        session: {
          contributions: {},
          roots: [defineRoot(Effect.void, { services: [defineService(shadow, Effect.succeed({}))] })],
        },
      }),
    ]);
    expect(session.snapshot().diagnostics).toEqual([
      session.label + ':service:test/engine shadows ' + workspace.label + ':service:test/engine',
    ]);
  } finally {
    await session.dispose();
    await workspace.dispose();
  }
});
