import { expect, it } from 'vitest';

import { makeAsyncContext } from '../../src/systems/main/adapters/asyncContext.edge';

it('isolates overlapping Worker contexts and restores the outer value after nested failure', async () => {
  const carrier = makeAsyncContext<string>();
  await Promise.all(
    ['one', 'two'].map((value) =>
      carrier.run(value, async () => {
        await Promise.resolve();
        expect(carrier.current()).toBe(value);
        await expect(
          carrier.run('inner', async () => {
            await Promise.resolve();
            expect(carrier.current()).toBe('inner');
            throw new Error('nested');
          }),
        ).rejects.toThrow('nested');
        expect(carrier.current()).toBe(value);
      }),
    ),
  );
  expect(carrier.current()).toBeUndefined();
});
