import { expect, it } from 'vitest';

import { advanceHandoff, eligible } from '../../src/extensions/(frontend)/template/_domain/handoff';
import {
  personalState,
  restoreComfort,
  persistence,
  storageKey,
  updatePersonal,
  validBinding,
} from '../../src/extensions/(frontend)/template/_domain/visuals';
const owner = { status: 'verified-account', ownerKey: 'alex', authGeneration: 1 } as const;
const binding = {
  targetKind: 'scenery',
  targetId: 'room',
  qualifiedWorkspaceId: 'host/B',
  hostId: 'host',
  boundAt: 123,
  assetPath: 'artifact:generated-images/day-123456abcdef.png',
  sourceSessionId: 'one',
} as const;
const preview = { assetId: 'image', width: 300, height: 200, bytes: 4080 };
const initial = personalState(owner);
const selected = updatePersonal(initial, { type: 'select', binding }).state;
const decoded = updatePersonal(selected, { type: 'decoded', generation: selected.generation, preview }).state;
const applied = updatePersonal(decoded, { type: 'apply' });
const destination = { sessionId: 'one', workspaceId: 'B', attach: 'attached', canInteract: true };
const start = { type: 'start', destination, workspaceId: 'B', requestId: 'first', now: 100, prompt: ' draw ' } as const;
const check = {
  type: 'check',
  destination,
  workspaceId: 'B',
  requestId: 'first',
  now: 150,
  activeId: 'one',
  draft: 'existing',
} as const;
const pending = advanceHandoff(initial.handoff, start);

it('requires a promoted PNG and decoded preview, persists only logical references and restores by owner', () => {
  for (const path of [
    '../day-123456abcdef.png',
    'artifact:generated-images/../day-123456abcdef.png',
    binding.assetPath + '?url',
    'artifact:generated-images/day.png',
  ])
    expect(validBinding({ ...binding, assetPath: path })).toBe(false);
  expect(updatePersonal(initial, { type: 'select', binding: { ...binding, assetPath: 'invalid' } }).state.error).toBe(
    'invalid',
  );
  expect(updatePersonal(selected, { type: 'apply' }).state.bindings).toEqual([]);
  expect(applied.dispose).toBe('image');
  const key = 'po.web.3d.v1:verified:alex';
  expect(persistence(applied.state)).toEqual({ key, bindings: [binding] });
  const restore = { type: 'restore', key, bindings: [null, binding, {}, false], generation: 0 } as const;
  expect(updatePersonal(initial, restore).state.bindings).toEqual([binding]);
  expect(updatePersonal(initial, { ...restore, key: 'other' }).state.bindings).toEqual([]);
  expect(updatePersonal(applied.state, { type: 'reset', binding }).state.bindings).toEqual([]);
});
it('keeps old art on failure and rejects stale decodes for identical paths in different sessions', () => {
  const next = updatePersonal(applied.state, { type: 'select', binding: { ...binding, sourceSessionId: 'two' } }).state;
  expect(updatePersonal(next, { type: 'decoded', generation: selected.generation, preview })).toEqual({
    state: next,
    dispose: 'image',
  });
  for (const error of ['decode', 'unavailable'] as const) {
    const failed = updatePersonal(next, { type: 'failed', generation: next.generation, error, assetId: 'bad' });
    expect(failed.dispose).toBe('bad');
    expect(failed.state.error).toBe(error);
    expect(updatePersonal(failed.state, { type: 'apply' }).state.bindings).toEqual([binding]);
  }
  const ready = updatePersonal(next, { type: 'decoded', generation: next.generation, preview });
  expect(updatePersonal(ready.state, { type: 'apply' }).state.bindings).toEqual([next.candidate]);
});
it('isolates unresolved, local and verified owners and revokes pending work on auth changes', () => {
  expect(storageKey({ ...owner, ownerKey: 'signed-in' })).toBeNull();
  expect(storageKey({ ...owner, ownerKey: ' ' })).toBeNull();
  expect(storageKey({ status: 'local-only', authGeneration: 1 })).toBe('po.web.3d.v1:local');
  const busy = updatePersonal({ ...decoded, bindings: [binding] }, { type: 'handoff', owner, action: start }).state;
  for (const replacement of [
    { ...owner, ownerKey: 'kim' },
    { ...owner, authGeneration: 2 },
    { status: 'unresolved', authGeneration: 2 },
  ] as const) {
    const cleared = updatePersonal(busy, { type: 'owner', owner: replacement });
    expect(cleared.dispose).toBe('image');
    expect(cleared.state).toMatchObject({ handoff: { phase: 'idle' }, bindings: [], candidate: null, preview: null });
    expect(cleared.state.generation).toBeGreaterThan(busy.generation);
    expect(updatePersonal(cleared.state, { type: 'decoded', generation: busy.generation, preview }).dispose).toBe(
      'image',
    );
    if (replacement.status === 'unresolved') expect(persistence({ ...cleared.state, bindings: [binding] })).toBeNull();
  }
});
it('waits for route and tab ownership, then requests exactly one verified append', () => {
  expect(pending.phase).toBe('pending');
  expect(advanceHandoff(pending, { ...start, requestId: 'double' })).toBe(pending);
  for (const override of [{ activeId: 'other' }, { tabOwnerId: 'other' }, { requestId: 'old' }])
    expect(advanceHandoff(pending, { ...check, ...override })).toBe(pending);
  const append = advanceHandoff(pending, check);
  expect(append.phase).toBe('appending');
  expect(advanceHandoff(append, check)).toBe(append);
  const verify = { type: 'verify', requestId: 'first', draft: 'existing draw' } as const;
  const done = advanceHandoff(append, verify);
  expect(done.phase).toBe('idle');
  expect(advanceHandoff(done, start)).toBe(done);
  expect(advanceHandoff(append, { ...verify, draft: 'existing' })).toMatchObject({
    phase: 'refused',
    prompt: start.prompt,
  });
});
it('refuses cancellation, timeout and lost eligibility without retrying or losing the prompt', () => {
  const refused = { phase: 'refused', prompt: start.prompt };
  for (const override of [{ workspaceId: 'A' }, { canInteract: false }, { dormant: true }, { attach: 'detached' }]) {
    const invalid = { ...destination, ...override };
    expect(eligible(invalid, 'B')).toBe(false);
    expect(advanceHandoff(pending, { ...check, destination: invalid })).toMatchObject(refused);
  }
  expect(advanceHandoff(pending, { type: 'cancel', requestId: 'first' })).toMatchObject(refused);
  const expired = advanceHandoff(pending, { ...check, now: 4100 });
  expect(expired).toMatchObject(refused);
  expect(advanceHandoff(expired, check)).toBe(expired);
  expect(advanceHandoff(expired, { ...start, requestId: 'retry' }).phase).toBe('pending');
});
it.each([
  ['ends', 'ends draw'],
  ['spaced ', 'spaced draw'],
  ['newline\n', 'newline\ndraw'],
  ['', 'draw'],
])('verifies the exact composer separator after %j', (before, draft) => {
  const append = advanceHandoff(pending, { ...check, draft: before });
  expect(advanceHandoff(append, { type: 'verify', requestId: 'first', draft }).phase).toBe('idle');
});
it('ignores stale starts, checks and restores after reauthentication even with reused request IDs', () => {
  const replacement = { ...owner, authGeneration: 3 };
  const fresh = updatePersonal(initial, { type: 'owner', owner: replacement }).state;
  expect(updatePersonal(fresh, { type: 'handoff', owner, action: start }).state).toBe(fresh);
  const busy = updatePersonal(fresh, { type: 'handoff', owner: replacement, action: start }).state;
  expect(updatePersonal(busy, { type: 'handoff', owner, action: check }).state).toBe(busy);
  expect(
    updatePersonal(busy, { type: 'restore', key: 'po.web.3d.v1:verified:alex', generation: 0, bindings: [binding] })
      .state,
  ).toBe(busy);
  expect(validBinding({ ...binding, prompt: 'private' })).toBe(false);
});

it('restores motion, pause and lighting but never restores a legacy alternate view', () => {
  for (const preference of ['1p', '3p', '2d']) {
    expect(restoreComfort({ preference, motion: 'reduced' })).toEqual({
      motion: 'reduced',
      light: 'theme',
      paused: false,
    });
  }
  expect(restoreComfort({ light: 'day', motion: 'full', paused: true })).toEqual({
    light: 'day',
    motion: 'full',
    paused: true,
  });
  expect(restoreComfort({ light: 'night', motion: 'unknown', paused: 'yes' })).toEqual({
    light: 'theme',
    motion: 'system',
    paused: false,
  });
});
