import { PO_CONFIG_CONTRACT, type IPoConfigService, type PoConfigContext } from '@agimon-ai/po-config';
import { PoServerScope } from '@agimon-ai/po-core/serverPlugin';
import { afterEach, describe, expect, it } from 'vitest';

import { admittedModes } from '../../../src/services/admittedModes';

/** Only the `settings` slice is read; the rest of a real snapshot is irrelevant to autocompact. */
const snapshot = (modes: object) =>
  ({ settings: { modes }, harness: {}, requiresRelaunch: false }) as unknown as PoConfigContext;

/** A config service double whose snapshot a settings save replaces in place. */
function configService(initial: PoConfigContext) {
  let current = initial;
  return {
    service: { getSnapshot: () => current } as unknown as IPoConfigService,
    replace(next: PoConfigContext) {
      current = next;
    },
  };
}

const scopes: PoServerScope[] = [];
async function session() {
  const scope = await PoServerScope.open('session');
  scopes.push(scope);
  return scope;
}

afterEach(async () => {
  await Promise.all(scopes.splice(0).map((scope) => scope.dispose()));
});

describe('admittedModes', () => {
  it('refuses to answer until the host has admitted a configuration', async () => {
    const modes = admittedModes(await session());

    expect(() => modes.read()).toThrow('Autocompact requires injected session configuration.');
    modes.stop();
  });

  it('reads the admitted snapshot on every call, sees its replacement, and withdraws with its provider', async () => {
    const scope = await session();
    const modes = admittedModes(scope);
    const config = configService(snapshot({ autocompact: { enabled: false, model: 'openai/gpt-5' } }));
    const release = await scope.bind(PO_CONFIG_CONTRACT, config.service);

    expect(modes.read()).toEqual({ autocompact: { enabled: false, model: 'openai/gpt-5' } });

    config.replace(snapshot({ autocompact: { enabled: true } }));
    expect(modes.read()).toEqual({ autocompact: { enabled: true } });

    await release();
    expect(() => modes.read()).toThrow('Autocompact requires injected session configuration.');
    modes.stop();
  });

  it('uses the replacement provider once the first one has unloaded', async () => {
    const scope = await session();
    const modes = admittedModes(scope);
    const release = await scope.bind(
      PO_CONFIG_CONTRACT,
      configService(snapshot({ autocompact: { enabled: false } })).service,
    );
    await release();

    await scope.bind(PO_CONFIG_CONTRACT, configService(snapshot({ autocompact: { thinking: 'high' } })).service);

    expect(modes.read()).toEqual({ autocompact: { thinking: 'high' } });
    modes.stop();
  });

  it('unsubscribes and clears the retained config when stopped', async () => {
    const scope = await session();
    const modes = admittedModes(scope);
    const release = await scope.bind(
      PO_CONFIG_CONTRACT,
      configService(snapshot({ autocompact: { enabled: true } })).service,
    );

    expect(modes.read()).toEqual({ autocompact: { enabled: true } });

    modes.stop();
    expect(() => modes.read()).toThrow('Autocompact requires injected session configuration.');

    await release();
    await scope.bind(PO_CONFIG_CONTRACT, configService(snapshot({ autocompact: { enabled: false } })).service);
    expect(() => modes.read()).toThrow('Autocompact requires injected session configuration.');
  });
});
