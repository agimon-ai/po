import { vi } from 'vitest';

import { createHostConnection } from '../../src/app/controllers/hostConnection';
import type { HostRuntimes, HostRuntimeState } from '../../src/app/hostRuntimes';

const record = (id: string, name: string) =>
  ({
    id,
    origin: `https://${name}.example.com`,
    label: name,
    signer: { publicKey: `key-${name}` },
    trustedDeviceId: `device-${name}`,
  }) as HostRuntimeState['host'] & { signer: { publicKey: string } };

export const a = record('11111111-1111-4111-8111-111111111111', 'a');
export const b = record('22222222-2222-4222-8222-222222222222', 'b');

export const settle = async (): Promise<void> => {
  for (let turn = 0; turn < 30; turn++) await Promise.resolve();
};

/** A host manager whose states the test sets, beside the real connection controller. */
export function fakeHosts() {
  const select = vi.fn(async (_hostId?: string, _namespace?: string) => undefined);
  const onStates = vi.fn();
  const connection = createHostConnection({ select, namespace: () => 'paired', onStates });
  const fake = {
    states: [] as HostRuntimeState[],
    report: (states: HostRuntimeState[]) => {
      fake.states = states;
      connection.report(states);
    },
  };
  const connect = vi.fn(async (host: HostRuntimeState['host'], ..._rest: unknown[]): Promise<unknown> => {
    fake.report([...fake.states, { host, status: 'connected', runtime: {} } as HostRuntimeState]);
    return {};
  });
  const rescan = vi.fn();
  const close = vi.fn();
  const manager = {
    connect,
    rescan,
    close,
    snapshot: () => fake.states,
    retryDisconnectedComputers: vi.fn(),
  } as unknown as HostRuntimes;
  return { connection, manager, connect, rescan, close, select, onStates, fake };
}
