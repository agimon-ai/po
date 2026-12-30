import { expect, it, vi } from 'vitest';

import { asksToContinue, asksToStop } from '../src/services/fastComputerUse/intent';
import { Mouth } from '../src/services/fastComputerUse/mouth';
import { Notebook, noteLine } from '../src/services/fastComputerUse/notebook';

const text = (ref: string, label: string, more: object = {}) => ({ ref, role: 'AXStaticText', label, ...more });
const screen = (...elements: ReturnType<typeof text>[]) => ({ snapshotId: 'shop', elements });
const shop = screen(
  text('1-0@a', 'Chrome: Tops', { role: 'AXWindow' }),
  text('1-0.1@b', 'Arion Top'),
  text('1-0.2@c', '$1,069.95'),
  text('2-0@d', 'Notes', { role: 'AXWindow' }),
  text('2-0.1@e', '$20'),
);
const signal = new AbortController().signal;

it('marks a note that the list does not confirm, and refuses only what nothing shows', () => {
  const book = new Notebook();
  expect(book.take({ name: 'arion top', value: 'A$1069.95' }, shop)).toMatchObject({
    fresh: true,
    note: { page: 'Chrome: Tops' },
  });
  expect(book.all[0]).not.toHaveProperty('unconfirmed');
  // The price is in another window. It does not replace the one that was confirmed.
  expect(book.take({ name: 'Arion Top', value: '$20' }, shop)).toMatchObject({
    fresh: false,
    note: { value: 'A$1069.95' },
  });
  expect(new Notebook().take({ name: 'Arion Top', value: '$20' }, shop)).toMatchObject({ note: { unconfirmed: true } });
  // Seen in the picture, but cut off from the list.
  expect(book.take({ name: 'Fleur Dress', value: '$59' }, shop, true)).toMatchObject({
    fresh: true,
    note: { unconfirmed: true },
  });
  expect(noteLine(book.all.at(-1)!)).toBe('Fleur Dress, $59 (seen in the picture only)');
  // Without a picture there is nothing it could come from.
  expect(book.take({ name: 'Bella Skirt' }, shop)).toHaveProperty('problem');
  expect(book.take({ name: ' ' }, shop, true)).toHaveProperty('problem');
  // A long name does not have to match word for word.
  expect(
    book.take({ name: 'The Arion Top in white' }, screen(text('1-0.1@b', 'Arion Top, white, linen'))),
  ).toMatchObject({
    fresh: true,
  });
});

it('never notes a secure field, and marks a value that is far away', () => {
  const book = new Notebook();
  expect(book.take({ name: 'hunter2' }, screen(text('1-0.1@a', 'hunter2', { secure: true })))).toHaveProperty(
    'problem',
  );
  const rows = Array.from({ length: 20 }, (_, index) => text('1-0.' + (index + 2) + '@r', 'Row'));
  const far = screen(text('1-0.1@a', 'Arion Top'), ...rows, text('1-0.40@z', '$69'));
  expect(book.take({ name: 'Arion Top', value: '$69' }, far)).toMatchObject({ note: { unconfirmed: true } });
});

it('keeps one note per item, takes a new value, and never overwrites its notes with old ones', () => {
  const book = new Notebook();
  const at = (value: string) => screen(text('1-0.1@a', 'Arion Top'), text('1-0.2@b', value));
  book.take({ name: 'Arion Top', value: '$69' }, at('$69'));
  expect(book.take({ name: 'Arion Top' }, at('$69'))).toMatchObject({ fresh: false });
  expect(book.take({ name: 'Arion Top', value: '$59' }, at('$59'))).toMatchObject({ fresh: true });
  expect(book.all.map(noteLine)).toEqual(['Arion Top, $59']);
  book.restore([{ name: 'Old' }]);
  expect(book.all).toHaveLength(1);
  book.clear();
  book.restore([{ name: 'Old' }]);
  expect(book.all).toEqual([{ name: 'Old' }]);
});

it('says one line at a time, skips a step line while it talks, and goes on after a failed line', async () => {
  const done: (() => void)[] = [];
  const speak = vi.fn(
    (line: string) =>
      new Promise<boolean>((resolve, reject) =>
        done.push(() => (line === 'broken' ? reject(new Error('no voice')) : resolve(true))),
      ),
  );
  const failed = vi.fn();
  const mouth = new Mouth(speak, failed);
  expect(mouth.sayNow('one', signal)).toBe(true);
  await vi.waitFor(() => expect(speak).toHaveBeenCalledTimes(1));
  expect(mouth.sayNow('skipped', signal)).toBe(false);
  const broken = mouth.say('broken', signal);
  const last = mouth.say('last', signal);
  await Promise.resolve();
  expect(speak).toHaveBeenCalledTimes(1);
  done[0]!();
  await vi.waitFor(() => expect(speak).toHaveBeenCalledTimes(2));
  done[1]!();
  await expect(broken).rejects.toThrow('no voice');
  await vi.waitFor(() => expect(speak).toHaveBeenCalledTimes(3));
  done[2]!();
  await expect(last).resolves.toBe(true);
  expect(speak.mock.calls.map(([line]) => line)).toEqual(['one', 'broken', 'last']);
  // Whoever waited for a line hears about it. A step line has nobody waiting, so it is reported.
  expect(failed).not.toHaveBeenCalled();
  expect(mouth.sayNow('broken', signal)).toBe(true);
  await vi.waitFor(() => expect(speak).toHaveBeenCalledTimes(4));
  done[3]!();
  await vi.waitFor(() => expect(failed).toHaveBeenCalledOnce());
});

it('drops a line whose work ended before its turn', async () => {
  const mouth = new Mouth(async () => true, vi.fn());
  const ended = new AbortController();
  ended.abort(new Error('ended'));
  await expect(mouth.say('late', ended.signal)).rejects.toThrow('ended');
  expect(mouth.sayNow('next', signal)).toBe(true);
});

it.each(['Stop.', 'stop please', 'Okay, stop it', 'Cancel that', 'No, stop everything now'])('stops on %s', (words) => {
  expect(asksToStop(words)).toBe(true);
});
it.each(['Find the bus stop page', "Don't stop", 'Stop at the second one and open it', 'Cancel my subscription'])(
  'does not stop on %s',
  (words) => {
    expect(asksToStop(words)).toBe(false);
  },
);

it('recognizes requests to continue', () => {
  expect(['Keep going', 'okay, carry on', 'Go ahead'].every(asksToContinue)).toBe(true);
  expect(["Don't continue", 'What is this?'].some(asksToContinue)).toBe(false);
});

it('interrupts a queued line immediately without freeing the active speaker', async () => {
  let finish!: () => void;
  const active = new Promise<boolean>((resolve) => {
    finish = () => resolve(true);
  });
  const speak = vi.fn(async () => active);
  const mouth = new Mouth(speak, vi.fn());
  const receipt = vi.fn(() => true);
  const queued = new AbortController();
  const first = mouth.say('first', signal);
  expect(mouth.sayNow('busy', signal, receipt)).toBe(false);
  const waiting = mouth.say('queued', queued.signal, receipt);
  queued.abort(new Error('cancelled'));
  await expect(waiting).rejects.toThrow('cancelled');
  expect(receipt.mock.calls).toEqual([['interrupted']]);
  expect(mouth.sayNow('still busy', signal)).toBe(false);
  finish();
  await first;
  expect(speak).toHaveBeenCalledOnce();
});

it('does not promote service success to playback or override interruption', async () => {
  const receipt = vi.fn(() => true);
  const mouth = new Mouth(async (text, _signal, deliver) => {
    if (text === 'cut') {
      expect(deliver?.('started')).toBe(true);
      expect(deliver?.('interrupted')).toBe(true);
      expect(deliver?.('completed')).toBe(false);
    }
    return true;
  }, vi.fn());
  await mouth.say('unconfirmed', signal, receipt);
  await mouth.say('cut', signal, receipt);
  expect(receipt.mock.calls).toEqual([['unknown'], ['started'], ['interrupted']]);
});
