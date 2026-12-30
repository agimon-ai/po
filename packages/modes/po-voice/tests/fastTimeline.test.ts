import { expect, it } from 'vitest';

import { COMPACT_STEPS, Timeline, type StepState } from '../src/services/fastComputerUse/timeline';

const lines = (timeline: Timeline): string[] => timeline.text().split('\n');
const picture = (data: string) => Promise.resolve({ data, mimeType: 'image/jpeg' });
const arrive = () => new Promise((resolve) => setTimeout(resolve, 0));

it('keeps every step as action, note and the state before that action', async () => {
  const timeline = new Timeline();
  timeline.act('press Link "Contacts"', {
    window: 'Home',
    note: 'The list is one link away.',
    picture: picture('home'),
  });
  timeline.act('press Button "New"', { window: 'Contacts', note: 'The list is open.', picture: picture('contacts') });
  timeline.add('person said', 'And the phone number');
  await arrive();
  expect(lines(timeline)).toEqual([
    '{ step: 1, action: press Link "Contacts", note: The list is one link away., state: picture 1 of "Home" }',
    '{ step: 2, action: press Button "New", note: The list is open., state: picture 2 of "Contacts" }',
    '{ person said: And the phone number }',
  ]);
  expect(timeline.pictures()).toEqual([
    { data: 'home', mimeType: 'image/jpeg', caption: 'state of step 1, before its action:' },
    { data: 'contacts', mimeType: 'image/jpeg', caption: 'state of step 2, before its action:' },
  ]);
  expect(timeline.steps(1)).toEqual([
    { step: 2, window: 'Contacts', action: 'press Button "New"', note: 'The list is open.' },
  ]);
});

it('says what the Mac answered with the action, and works without a picture', async () => {
  const timeline = new Timeline();
  const id = timeline.act('key_press Enter', {
    window: 'Notes',
    picture: Promise.reject(new Error('no picture')),
  });
  timeline.answer(id, 'not sent: another app is in front');
  await arrive();
  expect(timeline.text()).toBe(
    '{ step: 1, action: key_press Enter (not sent: another app is in front), state: "Notes" }',
  );
  expect(timeline.pictures()).toEqual([]);
});

it('shows forty steps in full with their pictures, and older ones in short without', async () => {
  const timeline = new Timeline();
  const act = (did: string, state: StepState) => timeline.act(did, { ...state, picture: picture(did) });
  for (let round = 1; round <= 39; round++) act('press "Same"', { window: 'List', note: 'Note ' + round });
  for (let round = 0; round < 40; round++) {
    act('press "Item ' + round + '"', { window: 'List', note: 'Item ' + round + ' is open.' });
    timeline.add('found', 'Item ' + round);
  }
  await arrive();
  const text = timeline.text();
  expect(text).toContain('{ steps: 1 to 39, times: 39, action: press "Same", note: Note 39 }');
  expect(text.match(/state: picture /gu)).toHaveLength(40);
  expect(timeline.pictures()).toHaveLength(40);
  expect(timeline.pictures()[0]!.data).toBe('press "Item 0"');
  expect(text.length).toBeLessThan(16_000);
});

it('keeps the latest 120 actions in order despite speech, observations and a new direction', () => {
  const timeline = new Timeline();
  for (let step = 1; step <= 130; step++) {
    const id = timeline.act('open ' + step);
    timeline.show(id, 'result ' + step);
    for (let i = 0; i < 6; i++) timeline.add('found', 'update');
  }
  {
    expect(
      lines(timeline)
        .filter((line) => line.includes('action:'))
        .map((line) => line.match(/result (\d+)/u)?.[1]),
    ).toEqual(Array.from({ length: 120 }, (_, i) => String(i + 11)));
  }
});

it('retains the preceding task and pictures until the rolling limit or a session reset', async () => {
  const timeline = new Timeline();
  for (let step = 1; step <= 15; step++) timeline.act('open ' + step, { picture: picture(String(step)) });
  await arrive();
  const before = timeline.text();
  timeline.add('Main: complete', 'The list is visible.');
  timeline.add('person said', 'Now show the next list.');
  timeline.act('next list', {});
  expect(timeline.text()).toContain(before);
  expect(timeline.text()).toContain('Main: complete');
  expect(timeline.pictures()).toHaveLength(15);
  timeline.clear();
  expect(timeline.text()).toBe('none');
  expect(timeline.pictures()).toEqual([]);
});

it('puts a checkpoint in the place of sixty steps, and keeps everything that came after it', async () => {
  const timeline = new Timeline();
  const act = (step: number) => timeline.act('open ' + step, { picture: picture(String(step)) });
  timeline.add('person said', 'Never send anything.');
  for (let step = 1; step < COMPACT_STEPS; step++) act(step);
  expect(timeline.compaction()).toBeUndefined();
  act(COMPACT_STEPS);
  const work = timeline.compaction()!;
  expect(work.input).toContain('Never send anything.');
  expect(work.input).toContain('{ step: 1, action: open 1');
  expect(work.input).toContain('{ step: 60, action: open 60');
  // Only one summary at a time, and the work goes on meanwhile.
  expect(timeline.compaction()).toBeUndefined();
  act(61);
  timeline.add('person said', 'Now the calendar.');
  await arrive();
  expect(timeline.text()).toContain('step: 21,');
  expect(work.finish(' Step 60 opened the list. Nothing may be sent. ')).toBe(true);
  expect(lines(timeline)).toEqual([
    '{ checkpoint of steps 1 to 60: Step 60 opened the list. Nothing may be sent. }',
    '{ step: 61, action: open 61, state: picture 61 }',
    '{ person said: Now the calendar. }',
  ]);
  expect(timeline.pictures().map(({ data }) => data)).toEqual(['61']);
  // The main agent still reads the steps themselves.
  expect(timeline.steps(3).map(({ step }) => step)).toEqual([59, 60, 61]);

  for (let step = 62; step <= 120; step++) act(step);
  const next = timeline.compaction()!;
  expect(next.input).toContain('checkpoint of steps 1 to 60: Step 60 opened the list.');
  expect(next.input).not.toContain('step: 60,');
  expect(next.input).toContain('step: 61,');
  expect(next.finish('All of it.')).toBe(true);
  expect(lines(timeline)).toEqual(['{ checkpoint of steps 1 to 120: All of it. }']);
});

it('keeps the steps when no summary comes, tries again later, and drops a summary of a cleared timeline', () => {
  const timeline = new Timeline();
  for (let step = 1; step <= 60; step++) timeline.act('open ' + step);
  const before = timeline.text();
  expect(timeline.compaction()!.finish('  ')).toBe(false);
  expect(timeline.text()).toBe(before);
  for (let step = 61; step < 70; step++) timeline.act('open ' + step);
  expect(timeline.compaction()).toBeUndefined();
  timeline.act('open 70');
  const late = timeline.compaction()!;
  timeline.clear();
  timeline.act('open again');
  expect(late.finish('Old work.')).toBe(false);
  expect(timeline.text()).toBe('{ step: 1, action: open again }');
});

it('holds speech, requests, plans and steps together, and gives each query only its part', () => {
  const timeline = new Timeline();
  const plan = {
    by: 'main',
    at: 1,
    steps: [{ do: 'Open the list', done: 'The list is visible.', owner: 'fast' }],
  } as const;
  timeline.say('person', 'Show me the list');
  timeline.direct('main agent', 'Open the list', 0);
  timeline.planned(plan);
  timeline.act('press List');
  timeline.say('live', 'This is the list.');
  expect(timeline.text()).toContain('main agent said: Open the list');
  expect(timeline.text()).toContain('press List');
  // The Actors get these in parts of their own, so they are not repeated here.
  expect(timeline.text()).not.toContain('This is the list.');
  expect(timeline.text()).not.toContain('The list is visible.');
  expect(timeline.heard(1_000).map(({ said }) => said)).toEqual(['person', 'live']);
  expect(timeline.heard(20).map(({ text }) => text)).toEqual(['This is the list.']);
  expect(timeline.heard(1_000, Date.now() + 1)).toEqual([]);
  for (let count = 0; count < 500; count++) timeline.add('found', 'update');
  expect(timeline.plan).toBe(plan);
  expect(timeline.directions()).toHaveLength(1);
});
