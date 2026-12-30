import { expect, it } from 'vitest';

import { Narration, newestWords } from '../src/services/fastComputerUse/narration';

it('follows a line of Live, and every state ends by itself when an event is lost', () => {
  let now = 0;
  const line = new Narration(() => now);
  expect([line.starting, line.speaking]).toEqual([false, false]);
  line.told();
  expect(line.starting).toBe(true);
  now = 2_500;
  expect(line.starting).toBe(false);
  line.told();
  line.words();
  expect([line.starting, line.speaking]).toEqual([false, true]);
  now += 2_999;
  line.words();
  now += 2_999;
  expect(line.speaking).toBe(true);
  now += 1;
  expect(line.speaking).toBe(false);
  line.words();
  line.finished();
  expect([line.starting, line.speaking]).toEqual([false, false]);
});

it.each([
  ['This is Home, where your sessions are, and next we look at the Calendar', 'are, and next we look at the Calendar'],
  ['Home shows what is running. Over in the calendar you can plan', 'Over in the calendar you can plan'],
  ['Home shows what is running right now. And', 'Home shows what is running right now. And'],
  ['Okay, so', 'Okay, so'],
])('knows where the line "%s" is now', (line, newest) => {
  expect(newestWords(line)).toBe(newest);
});
