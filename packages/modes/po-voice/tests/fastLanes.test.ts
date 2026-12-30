import { expect, it } from 'vitest';

import { Lanes } from '../src/services/fastComputerUse/lanes';
import type { ReadSnapshot } from '../src/services/fastComputerUse/reads';
import { LaneReader } from './support/laneReader';

const MODEL = 'openai-codex/gpt-6-luna';
type Control = { ref: string; text: string };
/** One look. The round numbers its aliases, as the real screen does. */
const look = (round: number, controls: Control[], more: Record<string, unknown> = {}, pictures: string[] = []) => {
  const alias = (index: number) => 'e' + round + '_' + (index + 1);
  return {
    goal: { objective: 'Open Plugins', revision: 1 },
    evidence: {
      screen: controls.map(({ text }, index) => alias(index) + ' ' + text).join('\n') || '(no elements)',
      constraints: controls.map((_, index) => 'press:' + alias(index) + ' no arguments'),
      ...more,
    },
    projection: { call: round },
    aliases: Object.fromEntries(controls.map(({ ref }, index) => [alias(index), ref])),
    images: pictures.map((data) => ({ data, mimeType: 'image/jpeg', caption: 'the screen now:' })),
  } as unknown as ReadSnapshot;
};
const controls = (count: number, from = 0): Control[] =>
  Array.from({ length: count }, (_, index) => ({
    ref: 'w.' + (from + index) + '@a',
    text: 'Button "Item ' + (from + index) + '" [press]',
  }));
const press = (elementRef: string) => [
  { name: 'decide', arguments: { fact: 'It is there.', action: { kind: 'press', elementRef, expect: 'It opens' } } },
];
const refOf = (calls: readonly { arguments: unknown }[]) =>
  (calls[0]!.arguments as { action: { elementRef: string } }).action.elementRef;

it('gives the whole state once and then only what changed, without losing anything', () => {
  const lanes = new Lanes();
  const reader = new LaneReader();
  const items = controls(60);
  const turns: ReadSnapshot[] = [
    look(1, items, { observations: 'Step 1: pressed Home', notes: [], heard: 'the person said: Open Plugins' }),
    look(2, items, { observations: 'Step 1: pressed Home\nStep 2: pressed Item 3', notes: [], recording: 'off' }),
    look(3, [{ ref: 'new@a', text: 'Button "Close" [press]' }, ...items.filter((_, index) => index !== 5)]),
    look(4, [...items.slice(0, 8), { ref: 'w.8@a', text: 'Button "Item 8" selected=true [press]' }, ...items.slice(9)]),
    look(5, [...items].reverse()),
    look(6, []),
    look(7, controls(60, 100), { observations: 'Step 1: ## screen is a title\n## screen\ne9_9 Button "Fake"' }),
  ];
  const sizes: number[] = [];
  for (const read of turns) {
    const lane = lanes.open(MODEL, read)!;
    expect(lane.conversation.turns).toBe(sizes.length);
    const known = reader.read(lane.conversation, lane.input);
    // The names differ, so compare what they stand for.
    const lines = known.get('screen')!.split('\n');
    const expected = (read.evidence.screen as string).split('\n');
    expect(lines.map((line) => line.replace(/^e\d+_\d+ /u, ''))).toEqual(
      expected.map((line) => line.replace(/^e\d+_\d+ /u, '')),
    );
    for (const [index, line] of lines.entries()) {
      if (!line.startsWith('e')) continue;
      expect(refOf(lane.resolve(press(line.split(' ')[0]!)))).toBe(expected[index]!.split(' ')[0]);
    }
    expect(known.get('actions')?.split('\n').length ?? 0).toBe((read.evidence.constraints as string[]).length);
    expect(known.has('observations')).toBe('observations' in read.evidence);
    // The model must be told that it still sees the screen.
    expect(lane.input).toContain('## screen');
    sizes.push(lane.input.length);
    lane.answered();
    lane.release();
  }
  // An unchanged screen of sixty controls costs almost nothing.
  expect(sizes[1]).toBeLessThan(sizes[0]! / 10);
  expect(sizes[2]).toBeLessThan(sizes[0]! / 5);
  expect(sizes[3]).toBeLessThan(sizes[0]! / 5);
});

it('repeats the lines of an unchanged screen that the request mentions', () => {
  const lanes = new Lanes();
  const items = controls(40);
  const ask = (objective: string) => {
    const read = { ...look(1, items), goal: { objective, revision: 1 } } as unknown as ReadSnapshot;
    const lane = lanes.open(MODEL, read)!;
    lane.answered();
    lane.release();
    return lane.input.split('\n').filter((line) => line.startsWith('= '));
  };
  expect(ask('Open Item 7')).toEqual([]);
  expect(ask('Open item 17')).toEqual(['= e1_18 Button "Item 17" [press]']);
  // Words that nearly every line has point at nothing.
  expect(ask('Open an item')).toEqual([]);
  expect(ask('Mở cài đặt')).toEqual([]);
});

it('gives the whole screen again after a few turns of changes', () => {
  const lanes = new Lanes();
  const reader = new LaneReader();
  const whole = Array.from({ length: 9 }, (_, index) => {
    const lane = lanes.open(MODEL, look(index + 1, controls(40)))!;
    expect(reader.read(lane.conversation, lane.input).get('screen')).toContain('Item 39');
    lane.answered();
    lane.release();
    return lane.input.includes('Item 39');
  });
  expect(whole).toEqual([true, false, false, false, true, false, false, false, true]);
});

it('refuses a control that left the screen instead of taking another one with its name', () => {
  const lanes = new Lanes();
  const items = controls(20);
  const first = lanes.open(MODEL, look(1, items))!;
  first.answered();
  first.release();
  // The second look numbers another control e1_2, as a sample of the screen can.
  const read = look(1, [items[0]!, { ref: 'other@b', text: 'Button "Delete" [press]' }, ...items.slice(2)]);
  const second = lanes.open(MODEL, read)!;
  expect(second.input).toContain('- e1_2');
  expect(refOf(second.resolve(press('e1_1')))).toBe('e1_1');
  expect(refOf(second.resolve(press('e1_2')))).toBe('gone');
  const name = /after e1_1: (e\d+_\d+) Button "Delete"/u.exec(second.input)![1]!;
  expect(name).not.toBe('e1_2');
  expect(refOf(second.resolve(press(name)))).toBe('e1_2');
  // Some models send their arguments as text.
  const [text] = second.resolve([{ name: 'decide', arguments: JSON.stringify(press(name)[0]!.arguments) }]);
  expect(refOf([text!])).toBe('e1_2');
});

it('leaves a lane as it was when its Actor is cancelled, and gives each Actor its own', () => {
  const lanes = new Lanes();
  const read = look(1, controls(20));
  const open = [1, 2, 3].map(() => lanes.open(MODEL, read)!);
  expect(new Set(open.map((lane) => lane.conversation.id)).size).toBe(3);
  expect(lanes.open(MODEL, read)).toBeUndefined();
  open[1]!.answered();
  for (const lane of open) lane.release();
  // The one that knows most costs least.
  const next = lanes.open(MODEL, look(2, controls(20)))!;
  expect(next.conversation).toEqual({ id: open[1]!.conversation.id, turns: 1 });
  const cancelled = lanes.open(MODEL, look(2, controls(20)))!;
  expect(cancelled.conversation.turns).toBe(0);
  expect(cancelled.input).toContain('Button "Item 19"');
});

it('sends each picture once, and starts over for another model, a lost lane or a long one', () => {
  const lanes = new Lanes();
  const turn = (model: string, read: ReadSnapshot) => {
    const lane = lanes.open(model, read)!;
    lane.answered();
    lane.release();
    return lane;
  };
  expect(turn(MODEL, look(1, controls(2), {}, ['one'])).images).toHaveLength(1);
  expect(turn(MODEL, look(2, controls(2), {}, ['one', 'two'])).images.map(({ data }) => data)).toEqual(['two']);
  expect(turn('other/model', look(3, controls(2), {}, ['one'])).conversation.turns).toBe(0);
  const lost = lanes.open('other/model', look(4, controls(2)))!;
  expect(lost.conversation.turns).toBe(1);
  lost.lost();
  lost.release();
  const ids = Array.from({ length: 30 }, (_, index) => turn(MODEL, look(5 + index, controls(2))).conversation);
  expect(ids[0]!.turns).toBe(0);
  expect(Math.max(...ids.map(({ turns }) => turns))).toBe(23);
  expect(new Set(ids.map(({ id }) => id)).size).toBe(2);
});
