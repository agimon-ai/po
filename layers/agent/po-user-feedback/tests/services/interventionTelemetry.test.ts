import { Effect, Logger, References } from 'effect';
import { expect, it } from 'vitest';

import { interventionRecorder } from '../../src/services/interventionTelemetry';

it('logs only a kind and a hashed key, and ignores a failing host logger', async () => {
  const records: string[] = [];
  const through = async (log: (line: string) => void) => {
    const logger = Logger.make<unknown, void>(({ message, fiber }) =>
      log(JSON.stringify([message, fiber.getRef(References.CurrentLogAnnotations)])),
    );
    const exits: Promise<unknown>[] = [];
    interventionRecorder({
      runExit: (program) => {
        const exit = Effect.runPromiseExit(
          program.pipe(Effect.provideService(Logger.CurrentLoggers, new Set([logger]))),
        );
        exits.push(exit);
        return exit;
      },
    })('unblock', 'secret-id');
    return Promise.all(exits);
  };
  await through((line) => records.push(line));
  expect(records).toHaveLength(1);
  expect(records[0]).toContain('po_task.autonomy');
  expect(records[0]).toContain('"autonomy.kind":"unblock"');
  expect(records[0]).toMatch(/"autonomy\.id":"[0-9a-f]{64}"/u);
  expect(records[0]).not.toContain('secret-id');
  expect(
    await through(() => {
      throw new Error('offline');
    }),
  ).toEqual([expect.objectContaining({ _tag: 'Success' })]);
});
