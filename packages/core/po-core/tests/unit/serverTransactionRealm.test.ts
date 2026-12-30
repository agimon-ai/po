import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';

import { DiTransactionCoordinator } from '@agimon-ai/po-di/transaction';
import { expect, it, vi } from 'vitest';

import {
  DI_RUNTIME_INSTANCE_ID,
  DI_TX_PARTICIPANT_SYMBOL,
  DiRealmMismatchError,
} from '../../src/exports/serverTransaction';
import { createTransactionRegistry, registryGrant } from '../../src/services/transactionRegistry';

it('rejects a foreign realm and transparent proxies for host cells before invoking a participant', () => {
  const owner = new DiTransactionCoordinator(() => true);
  const cell = owner.factory.createCell(0);
  const stage = vi.fn(() => ({ view: {}, prepareCommit: () => [], abort() {} }));
  const foreign = runInNewContext('Symbol("po-di/runtime")') as symbol;
  for (const [id, target] of [
    [foreign, cell],
    [DI_RUNTIME_INSTANCE_ID, new Proxy(cell, {})],
  ] as const) {
    const participant = { diRuntimeInstanceId: id, cells: [target], [DI_TX_PARTICIPANT_SYMBOL]: stage };
    expect(() => owner.begin().stage('foreign', participant, true)).toThrow(DiRealmMismatchError);
  }
  expect(stage).not.toHaveBeenCalled();
});

it('loads both built serverTransaction entry points and rejects a mixed runtime', async () => {
  const esm = await import('@agimon-ai/po-core/serverTransaction');
  const cjs = createRequire(import.meta.url)('@agimon-ai/po-core/serverTransaction') as typeof esm;
  expect(cjs.DI_TX_PARTICIPANT_SYMBOL).toBe(esm.DI_TX_PARTICIPANT_SYMBOL);
  for (const api of [esm, cjs]) {
    expect(api.diRuntimeInstanceId).toBe(api.DI_RUNTIME_INSTANCE_ID);
    expect(new api.DiRealmMismatchError({ packageName: 'foreign' }).code).toBe('di_realm_mismatch');
  }
  const owner = new DiTransactionCoordinator(() => true);
  const build = (state: { read(): number }) => ({ read: state.read });
  const foreign = cjs.createTransactionRegistry(owner.factory, 0, build);
  expect(() => owner.begin().stage('mixed', new Proxy(foreign, {}), true)).toThrow(DiRealmMismatchError);
  const local = esm.createTransactionRegistry(owner.factory, 1, build);
  const tx = owner.begin();
  const view = tx.stage('local', new Proxy(local, {}), true);
  expect(view.read()).toBe(1);
  await tx.abort();
  expect(() => view.read()).toThrow('aborted');
});

it('constructs granted registries in the host module and still rejects a different tree', async () => {
  const owner = new DiTransactionCoordinator(() => true);
  const other = new DiTransactionCoordinator(() => true);
  const grant = registryGrant(owner.factory);
  const build = vi.fn((state: { read(): number }) => ({ read: state.read }));
  // A separate module graph must delegate construction, not brand host cells with its own symbol.
  vi.resetModules();
  vi.doMock('../../src/schemas/serverTransaction', async (original) => ({
    ...(await original<typeof import('../../src/schemas/serverTransaction')>()),
    DI_RUNTIME_INSTANCE_ID: Symbol('separate package runtime'),
  }));
  const plugin = await import('../../src/services/transactionRegistry').finally(() =>
    vi.doUnmock('../../src/schemas/serverTransaction'),
  );
  expect(plugin.createTransactionRegistry).not.toBe(createTransactionRegistry);
  const raw = plugin.createTransactionRegistry(owner.factory, 7, build);
  expect(() => owner.begin().stage('raw', raw, true)).toThrow(DiRealmMismatchError);
  build.mockClear();
  const service = plugin.createTransactionRegistry(grant, 7, build);
  expect(() => other.begin().stage('other', service, true)).toThrow(DiRealmMismatchError);
  expect(build).toHaveBeenCalledTimes(1);
  const tx = owner.begin();
  const view = tx.stage('host', service, true);
  expect(view.read()).toBe(7);
  await tx.abort();
  expect(() => view.read()).toThrow('aborted');
});
