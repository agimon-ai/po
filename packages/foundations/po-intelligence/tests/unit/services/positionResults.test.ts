import type { PoPosition, PoPositionBlocker, PoPositionBlockersService } from '@agimon-ai/po-core/hubChannel';
import { afterEach, expect, it, vi } from 'vitest';

import { createObjectiveBook } from '../../../src/services/objectiveBook';
import { createPositionResults } from '../../../src/services/objectiveBook/positionResults';
import type { ObjectiveDraft, ObjectiveKey } from '../../../src/services/objectiveBook/type';
import { objectiveBookDatabase } from '../../objectiveBookDatabase';

const NOW = Date.UTC(2026, 11, 21, 1);
const owner = { reason: 'Agreed with the owner.', approvedBy: 'owner' };
const key = (objectiveId: string): ObjectiveKey => ({ ownerType: 'position', ownerId: 'rep', objectiveId });
const draft = (measure: string): ObjectiveDraft => ({
  measure,
  unit: 'calls',
  kind: 'count',
  startValue: 0,
  target: 10,
  doneCondition: 'The customer replied.',
  requiredEvidence: 'Call record',
  numberSource: 'own',
  window: { period: 'daily', timeZone: 'UTC' },
});
const position = (id: string): PoPosition => ({
  id,
  title: id,
  workspaceId: 'sales',
  role: 'member',
  tenure: 1,
  tenureOpen: true,
  revision: 1,
});

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function chart(blockers?: PoPositionBlockersService) {
  const connection = await objectiveBookDatabase();
  cleanup.push(() => connection.close());
  const book = createObjectiveBook({ connection, positions: () => undefined, now: () => NOW });
  await book.apply([{ kind: 'create', key: key('calls'), draft: draft('Calls') }], owner);
  const onError = vi.fn();
  const open = () => {
    const results = createPositionResults({
      book,
      positions: () => ({ list: () => [position('rep'), position('idle')] }),
      blockers: () => blockers,
      onError,
      now: () => NOW,
    });
    cleanup.push(() => results.idle(), results.dispose);
    return results;
  };
  return { book, open, onError };
}

const none: PoPositionBlockersService = {
  open: async () => [],
  closeObjective: async () => 0,
  onChanged: () => () => {},
};

it('shows an unknown number as missing, and leaves out a position without an objective', async () => {
  const { open } = await chart(none);
  expect(await open().service.read()).toEqual([
    {
      positionId: 'rep',
      health: 'unknown',
      measurementUnavailable: 1,
      objective: { measure: 'Calls', unit: 'calls', target: 10 },
    },
  ]);
});

it('shows the proven number, and the objective that still needs one first', async () => {
  const { book, open } = await chart(none);
  await book.recordFromSource({
    readingId: 'r1',
    key: key('calls'),
    expectedRevision: 1,
    amount: 4,
    evidenceKey: 'r1',
    sourceId: 'test',
    proof: 'measured',
  });
  expect(await open().service.read()).toMatchObject([{ positionId: 'rep', objective: { measure: 'Calls', value: 4 } }]);
  await book.apply([{ kind: 'create', key: key('visits'), draft: draft('Visits') }], owner);
  const [rep] = await open().service.read();
  expect(rep).toMatchObject({ health: 'unknown', objective: { measure: 'Visits' }, more: 1 });
  expect(rep!.objective).not.toHaveProperty('value');
});

it('says blocked without passing on what the assistant wrote', async () => {
  const blocker: PoPositionBlocker = {
    id: 'b1',
    revision: 1,
    positionId: 'idle',
    action: 'Private text',
    decision: 'Which list?',
    createdAt: NOW,
    waitingFor: 'owner',
  };
  const { open } = await chart({ ...none, open: async () => [blocker] });
  const results = await open().service.read();
  expect(results).toContainEqual({ positionId: 'idle', health: 'blocked' });
  expect(JSON.stringify(results)).not.toContain('Private text');
});

it('refuses to answer while the book cannot be read', async () => {
  const { book, open, onError } = await chart(none);
  vi.spyOn(book, 'list').mockRejectedValue(new Error('closed'));
  await expect(open().service.read()).rejects.toThrow('unavailable');
  expect(onError).toHaveBeenCalled();
});

it('tells the chart once after a burst of changes', async () => {
  const { book, open } = await chart(none);
  const results = open();
  await results.idle();
  const redraw = vi.fn();
  results.service.onChanged(redraw);
  vi.useFakeTimers();
  cleanup.push(() => vi.useRealTimers());
  for (const id of ['a', 'b', 'c'])
    await book.recordFromSource({
      readingId: id,
      key: key('calls'),
      expectedRevision: 1,
      amount: 1,
      evidenceKey: id,
      sourceId: 'test',
      proof: 'measured',
    });
  await vi.advanceTimersByTimeAsync(2_000);
  vi.useRealTimers();
  await results.idle();
  expect(redraw).toHaveBeenCalledTimes(1);
  expect(await results.service.read()).toMatchObject([{ objective: { value: 3 } }]);
});

it('separates missing readings from decisions blocking a specific objective revision', async () => {
  const blocker: PoPositionBlocker = {
    id: 'b',
    revision: 1,
    positionId: 'rep',
    action: 'Private',
    decision: 'Approve?',
    createdAt: NOW,
    waitingFor: 'owner',
    objectives: [{ ...key('calls'), revision: 1 }],
  };
  const { book, open } = await chart({ ...none, open: async () => [blocker] });
  const [blocked] = await open().service.read();
  expect(blocked?.health).toBe('blocked');
  expect(blocked).not.toHaveProperty('measurementUnavailable');
  await book.apply([{ kind: 'create', key: key('visits'), draft: draft('Visits') }], owner);
  expect(await open().service.read()).toMatchObject([{ health: 'blocked', measurementUnavailable: 1 }]);
});
