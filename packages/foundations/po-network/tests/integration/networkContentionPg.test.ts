import { createPostgresDbAdapter } from '@agimon-ai/po-db-postgres';
import { createTestPoDb, scopedNamespace } from '@agimon-ai/po-db/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import migrations, { models } from '../../generated/migrations';
import { createPeerReplayGuardAsync } from '../../src/services/peerTransport';
import { createPlacementJournal } from '../../src/services/placement/journal';

const url = process.env.PO_TEST_POSTGRES_URL;
const RACERS = 8;

// PGlite has one session, so it can never show two transactions waiting on the same lock.
describe.skipIf(!url)('real PostgreSQL network contention', () => {
  const schema = 'network_' + crypto.randomUUID().replaceAll('-', '');
  type Host = Awaited<ReturnType<typeof createTestPoDb>>;
  const hosts: Host[] = [];
  /** Its own pool, as a second Po process has. */
  const open = async () => {
    const adapter = createPostgresDbAdapter({ connectionString: url!, schema, retry: { maxAttempts: 5 } });
    const host = await createTestPoDb(await adapter.open({ kind: 'remote' }, {} as never));
    hosts.push(host);
    const [model] = migrations;
    const namespace = host.namespace(model.prefix, { ownerPackage: '@agimon-ai/po-network' });
    await namespace.migrate(model.migrations, models);
    return scopedNamespace(namespace);
  };
  let processes: Awaited<ReturnType<typeof open>>[];
  beforeEach(async () => {
    processes = [await open(), await open()];
  });
  afterEach(async () => {
    await hosts[0]!.connection.exec('DROP SCHEMA "' + schema + '" CASCADE');
    await Promise.all(hosts.splice(0).map((host) => host.close()));
  });
  const race = <T>(run: (process: (typeof processes)[number], index: number) => Promise<T>) =>
    Promise.all(Array.from({ length: RACERS }, (_, index) => run(processes[index % processes.length]!, index)));

  it('accepts one of many simultaneous copies of a signed request', async () => {
    const guards = await Promise.all(processes.map((process) => createPeerReplayGuardAsync(process)));
    const results = await race((_, index) =>
      guards[index % guards.length]!.admitResult(
        new Request('https://po.local/inbox', { headers: { 'x-po-session-signature': 'same' } }),
        100,
      ),
    );
    expect(results.filter((result) => result === 'accepted')).toHaveLength(1);
    expect(results.filter((result) => result === 'replayed')).toHaveLength(RACERS - 1);
  }, 60_000);

  it('never starts more placements than the limit, or two children in one lane', async () => {
    const journals = await Promise.all(
      processes.map((process) => createPlacementJournal(process, 'caller', () => 100)),
    );
    const reserved = await race((_, index) =>
      journals[index % journals.length]!.reserve(
        {
          digest: 'digest-' + index,
          target: { networkId: 'net', hostId: 'host' },
          workspaceId: 'workspace',
          kind: 'session',
          receipt: { state: 'pending', attemptId: 'attempt-' + index },
        },
        { starts: 3, windowMs: 1_000 },
      ),
    );
    expect(reserved.filter((result) => typeof result === 'object' && result.created)).toHaveLength(3);
    expect(reserved.filter((result) => result === 'quota')).toHaveLength(RACERS - 3);
    const lanes = await race((_, index) =>
      journals[index % journals.length]!.reserveLane('lane-' + index, 'parent', 2, 10),
    );
    // A lane also holds one unfinished start at a time, so the rate limit of 2 is never reached.
    expect(lanes.filter(Boolean)).toHaveLength(1);
  }, 60_000);
});
