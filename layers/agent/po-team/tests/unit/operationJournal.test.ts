import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import * as os from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { completeOperation, startOperation } from '../../src/services/operationJournal';
import { createSessionScope, sessionScopeDir } from '../../src/services/sessionPaths';
import { webSha256Hex } from '../../src/services/sha256Hex';
import { nodeDiscoveryIo } from '../support/discoveryIo';
import { TEST_SESSION_SCOPE } from '../support/sessionScope';
import { testPath } from '../support/testPath';
describe('operation journal', () => {
  it('keeps private journal paths, argument bytes and first-call ordering across async digests', async () => {
    const scope = createSessionScope(randomUUID());
    const digested: string[] = [];
    const files = {
      ...nodeDiscoveryIo(),
      sha256Hex: async (text: string) => {
        digested.push(text);
        return webSha256Hex(text);
      },
    };
    const args = { action: 'run', value: 1 };
    const [first, replay] = await Promise.all([
      startOperation(files, scope, 'op/🌍', args, ['first']),
      startOperation(nodeDiscoveryIo(), scope, 'op/🌍', args, ['second']),
    ]);
    expect(first.kind).toBe('new');
    expect(digested).toEqual(['{"action":"run","value":1}', 'op/🌍']);
    expect(replay).toMatchObject({
      kind: 'replay',
      record: {
        runIds: ['first'],
        argumentHash: 'b56286bfd6b866818406a41e26b854487e7c1c25ceafeb59456cd3e7ef7309bb',
      },
    });
    const file = join(
      sessionScopeDir(testPath, scope, { temporaryDirectory: os.tmpdir(), env: process.env, homedir: os.homedir }),
      'operations',
      'd7f6e04e9edc2781492f6a6c696f6636d4d4f40fb3c85bcc5e6451b725ade048.json',
    );
    const info = await stat(file);
    if (process.platform !== 'win32') expect(info.mode & 0o777).toBe(0o600);
  });

  it('replays a completed operation without allocating different runs', async () => {
    const operationId = randomUUID();
    const first = await startOperation<{ ok: boolean }>(
      nodeDiscoveryIo(),
      TEST_SESSION_SCOPE,
      operationId,
      { action: 'run', value: 1 },
      ['run-1'],
    );
    expect(first.kind).toBe('new');
    await completeOperation(nodeDiscoveryIo(), TEST_SESSION_SCOPE, operationId, first.record, { ok: true });

    const replay = await startOperation<{ ok: boolean }>(
      nodeDiscoveryIo(),
      TEST_SESSION_SCOPE,
      operationId,
      { action: 'run', value: 1 },
      ['different'],
    );
    expect(replay).toMatchObject({
      kind: 'replay',
      record: { state: 'completed', runIds: ['run-1'], result: { ok: true } },
    });
  });

  it('rejects reuse of one operation id with different arguments', async () => {
    const operationId = randomUUID();
    await startOperation(nodeDiscoveryIo(), TEST_SESSION_SCOPE, operationId, { action: 'stop', id: 'run-1' }, []);
    await expect(
      startOperation(nodeDiscoveryIo(), TEST_SESSION_SCOPE, operationId, { action: 'stop', id: 'run-2' }, []),
    ).rejects.toThrow(/\[operation_conflict\]/);
  });
});
