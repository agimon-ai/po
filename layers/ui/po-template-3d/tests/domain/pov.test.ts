import { expect, it } from 'vitest';

import {
  cameraKey,
  initialCamera,
  motionDuration,
  moveCamera,
} from '../../src/extensions/(frontend)/template/_domain/pov';

it('orbits, limits zoom, and resets independently of the selected session', () => {
  const rotated = moveCamera(initialCamera, 'left');
  expect(moveCamera(rotated, 'right')).toEqual(initialCamera);
  let view = moveCamera(rotated, 0.8);
  expect(view.angle).toBe(rotated.angle + 0.8);
  for (let i = 0; i < 40; i++) view = moveCamera(view, 'in');
  expect(view.zoom).toBe(3);
  for (let i = 0; i < 40; i++) view = moveCamera(view, 'out');
  expect(view.zoom).toBe(0.4);
  expect(moveCamera(view, 'reset')).toEqual(initialCamera);
});

it('leaves composing, modified, handled and unrelated keystrokes alone', () => {
  const event = {
    key: 'ArrowLeft',
    isComposing: false,
    ctrlKey: false,
    altKey: false,
    metaKey: false,
    defaultPrevented: false,
  };
  for (const flag of ['isComposing', 'ctrlKey', 'altKey', 'metaKey', 'defaultPrevented'])
    expect(cameraKey({ ...event, [flag]: true })).toBeUndefined();
  for (const key of ['v', 'a', 'Enter', 'Escape']) expect(cameraKey({ ...event, key })).toBeUndefined();
  expect(['ArrowLeft', 'ArrowRight', '+', '-', 'r'].map((key) => cameraKey({ ...event, key }))).toEqual([
    'left',
    'right',
    'in',
    'out',
    'reset',
  ]);
});

it('honors system and explicit motion preferences', () => {
  expect([
    motionDuration('system', true),
    motionDuration('system', false),
    motionDuration('full', true),
    motionDuration('reduced', false),
  ]).toEqual([0, 280, 280, 0]);
});
