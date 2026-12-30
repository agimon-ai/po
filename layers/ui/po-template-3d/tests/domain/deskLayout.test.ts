import { expect, it } from 'vitest';

import { deskLayout } from '../../src/extensions/(frontend)/template/_domain/deskLayout';

const desktop = { width: 1440, height: 900, top: 0 };
const po = { ...desktop, x: 948, y: 450, size: 430 };
const phone = { width: 390, height: 844, top: 0 };

it('points toward the visible actor on either side without covering the face', () => {
  const left = deskLayout(desktop, po, false);
  expect(left.box.left + left.box.width).toBeLessThan(po.x - po.size / 2);
  expect(left.pointer?.left).toBe(left.box.width - 8);
  const right = deskLayout(desktop, { ...po, x: 420 }, false);
  expect(right.box.left).toBeGreaterThan(420 + po.size / 2);
  expect(right.pointer?.left).toBe(-8);
});

it('docks without a stale pointer on graphics loss or switching to an absent or offscreen actor', () => {
  const docked = deskLayout(desktop, null, false);
  expect(docked.pointer).toBeNull();
  for (const x of [-1, 1441]) expect(deskLayout(desktop, { ...po, x }, false)).toEqual(docked);
  expect(deskLayout(desktop, po, true).pointer).toBeNull();
  expect(deskLayout(desktop, po, false).pointer).not.toBeNull();
});

it('places the phone sheet and expanded conversation above a panned keyboard', () => {
  const actor = { ...phone, x: 195, y: 220, size: 170 };
  const sheet = deskLayout(phone, actor, false);
  expect(sheet.box.top).toBeGreaterThan(actor.y + actor.size / 2);
  expect(sheet.pointer?.top).toBe(-8);
  for (const expanded of [true, false]) {
    const { box } = deskLayout({ ...phone, top: 120, height: 373 }, actor, expanded);
    expect(box.top).toBeGreaterThanOrEqual(120);
    expect(box.top + box.height).toBe(493);
    expect(box.width).toBe(390);
  }
});

it('anchors Play above the camp bar, mirrors away from faces and docks on graphics loss', () => {
  const play = deskLayout(desktop, po, false, true);
  expect(play.box.left + play.box.width).toBeLessThan(po.x - po.size / 2);
  expect(play.box.top + play.box.height).toBeLessThan(desktop.height - 100);
  expect(deskLayout(desktop, { ...po, x: 420 }, false, true).box.left).toBeGreaterThan(desktop.width / 2);
  expect(deskLayout(desktop, null, false, true)).toEqual(play);
  expect(deskLayout(desktop, { ...po, x: -1 }, false, true)).toEqual(play);
});

it('keeps Play full width above a panned phone keyboard', () => {
  const { box } = deskLayout({ ...phone, top: 120, height: 373 }, null, false, true);
  expect(box.width).toBe(phone.width);
  expect(box.top + box.height).toBe(493);
});
