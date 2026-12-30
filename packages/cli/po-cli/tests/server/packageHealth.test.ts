import { createHeadlessHub } from '@agimon-ai/po-core/headlessHub';
import { PO_PACKAGE_HEALTH_CONTRACT } from '@agimon-ai/po-core/help';
import { defineEffectServerPlugin } from '@agimon-ai/po-core/pluginAbi';
import { PoServerScope } from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { expect, it } from 'vitest';

import { bindPackageHealth } from '../../src/builders/server/packageHealth';

it('publishes live CLI host diagnostics through inherited Help status', async () => {
  const hub = createHeadlessHub({
    platform: createNodePlatform(),
    manager: { closeSession: async () => undefined } as never,
  });
  try {
    await hub.serveScope();
    const host = await hub.sessionParentScope(undefined);
    const session = await PoServerScope.open('session', host);
    let busy = false;
    await bindPackageHealth(host, {
      failures: () => [],
      busy: () => busy,
      scopes: () => [session],
      retained: () => 2,
      persistenceDegraded: () => busy,
    });
    const health = session.resolve(PO_PACKAGE_HEALTH_CONTRACT)!;
    const help = '../../../../modes/po-help/src/services/helpStatus/index.ts';
    const { serverHelpStatus } = await import(new URL(help, import.meta.url).href);
    const status = () =>
      serverHelpStatus({ capabilities: [], ready: true, revision: 1 }, true, health.failures(), health.diagnostics?.())
        .lifecycle;
    expect(status()).toEqual({
      busy_host_restart_deferred: false,
      readiness: 'ready',
      healthState: 'healthy',
      retainedGenerations: 2,
      unresolvedRetirements: 0,
      probation: 0,
      quarantine: 0,
      persistenceDegraded: false,
    });
    const plugin = () => defineEffectServerPlugin({ name: 'health-example', host: { roots: [], contributions: {} } });
    await hub.installPackages({ scope: 'host' }, [plugin()]);
    await hub.installPackages({ scope: 'host' }, [plugin()]);
    expect(status()).toMatchObject({ probation: 1 });
    await hub.uninstallPackages({ scope: 'host' }, ['health-example']);
    expect(status()).toMatchObject({ probation: 0 });
    busy = true;
    expect(status()).toMatchObject({
      busy_host_restart_deferred: true,
      persistenceDegraded: true,
      healthState: 'degraded',
    });
  } finally {
    await hub.close();
  }
});
