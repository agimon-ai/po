import type { ComputerControlScreen } from '@agimon-ai/po-core/liveDesktop';
import { expect, it } from 'vitest';

import { Undone } from '../src/services/fastComputerUse/undone';

type Node = ComputerControlScreen['elements'][number];
let looks = 0;
/** Every look has its own marks and window number, as on a real Mac. */
const look = (...nodes: Partial<Node>[]): ComputerControlScreen => {
  const at = ++looks;
  return {
    snapshotId: 'look ' + at,
    elements: nodes.map((node, index) => ({ ref: '7-' + at + '.' + index + '@' + at, enabled: true, ...node })),
  };
};
const button = (label: string, state: Partial<Node> = {}): Partial<Node> => ({
  role: 'AXButton',
  label,
  actions: ['press'],
  ...state,
});
const text = (label: string): Partial<Node> => ({ role: 'AXStaticText', label });
const rows = (name: string) => Array.from({ length: 6 }, (_, index) => text(name + ' ' + index));
const aliases = (screen: ComputerControlScreen) =>
  new Map(screen.elements.map((node, index) => ['e1_' + (index + 1), node.ref]));

/** Presses the first element of each screen, which brings the next one. */
function presses(undone: Undone, ...screens: ComputerControlScreen[]) {
  return screens
    .slice(1)
    .map((after, index) => undone.settle(index + 1, screens[index]!.elements[0], screens[index]!, after));
}

it.each([
  [
    'a menu that says whether it is open',
    [button('Apps', { expanded: false }), text('Home')],
    [button('Apps', { expanded: true }), text('Home'), text('Plugins'), text('Space')],
  ],
  ['a panel whose button says nothing', [button('Details')], [button('Details'), ...rows('Detail')]],
  [
    'a switch',
    [button('Dark mode', { role: 'AXCheckBox', checked: false })],
    [button('Dark mode', { role: 'AXCheckBox', checked: true })],
  ],
  ['a control that renames itself', [button('Mute')], [button('Unmute')]],
])('notices that a second step takes the first one back on %s', (_name, closed, open) => {
  expect(presses(new Undone(), look(...closed), look(...open), look(...closed), look(...open))).toEqual([
    undefined,
    1,
    2,
  ]);
});

it('looks past what changes on its own, and past steps in between that changed nothing', () => {
  const closed = (time: string) => look(button('Apps'), text(time));
  const open = (time: string) => look(button('Apps'), text(time), ...rows('App'), text('More'), text('Less'));
  expect(presses(new Undone(), closed('09:01'), open('09:01'), open('09:01'), closed('09:02'))).toEqual([
    undefined,
    undefined,
    1,
  ]);
});

it('takes a new page, an unchanged screen and a look at another window for no undoing', () => {
  const home = look(button('Apps'), ...rows('Home'));
  const menu = look(button('Apps'), ...rows('Home'), text('Calendar'));
  const calendar = look(button('Apps'), ...rows('Day'));
  // Choosing from a menu closes it, but it also leads somewhere.
  expect(presses(new Undone(), home, menu, calendar, calendar)).toEqual([undefined, undefined, undefined]);
  const other = { snapshotId: 'other', elements: [{ ref: '9-1.0@x', role: 'AXButton', label: 'Apps' }] };
  expect(presses(new Undone(), home, menu, other, menu)).toEqual([undefined, undefined, undefined]);
});

it('names a control that an earlier step left in another state, until it is back', () => {
  const undone = new Undone();
  const closed = look(button('Apps', { expanded: false }), button('Details'));
  const open = look(button('Apps', { expanded: true }), button('Details'));
  undone.settle(4, closed.elements[0], closed, open);
  expect(undone.standing(open, aliases(open))).toEqual([
    { element: 'e1_1', step: 4, before: 'expanded=false', now: 'expanded=true' },
  ]);
  expect(undone.standing(closed, aliases(closed))).toEqual([]);
  // Two of the same name cannot be told apart, so nothing is claimed.
  const twice = look(button('Apps', { expanded: true }), button('Apps', { expanded: true }));
  expect(undone.standing(twice, aliases(twice))).toEqual([]);
  undone.clear();
  expect(undone.standing(open, aliases(open))).toEqual([]);
});
