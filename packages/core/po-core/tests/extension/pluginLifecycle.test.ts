import { describe, expect, it } from 'vitest';

import { runCleanups } from '../../src/services/pluginLifecycle';

describe('ordered cleanup', () => {
  it('attempts each callback in order and preserves synchronous and asynchronous errors', async () => {
    const events: string[] = [];
    const sync = new Error('sync');
    const asyncFailure = new Error('async');
    await expect(
      runCleanups(
        [
          () => {
            events.push('first');
            throw sync;
          },
          undefined,
          async () => {
            await Promise.resolve();
            events.push('second');
            throw asyncFailure;
          },
          () => {
            events.push('last');
          },
        ],
        'cleanup failed',
      ),
    ).rejects.toMatchObject({ errors: [sync, asyncFailure] });
    expect(events).toEqual(['first', 'second', 'last']);
  });
});
