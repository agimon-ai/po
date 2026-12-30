import type { ModeRecord } from '@agimon-ai/po-mode';
import { describe, expect, it, vi } from 'vitest';

import { PoUiState, type LeaderSnapshot, projectModeRecords } from '../../src/models/uiState';

function record(input: {
  source: string;
  id: string;
  label: string;
  order: number;
  activation: 'inactive' | 'activating' | 'active' | 'deactivating';
  detail?: string;
  color?: 'accent' | 'warning' | 'mdHeading' | 'muted' | 'dim';
}): ModeRecord {
  return {
    descriptor: {
      source: input.source,
      id: input.id,
      label: input.label,
      description: `${input.label} mode`,
      order: input.order,
      actions: [],
    },
    state: {
      activation: input.activation,
      condition: 'ready',
      actions: [],
      ...(input.detail ? { detail: input.detail } : {}),
      ...(input.color ? { color: input.color } : {}),
    },
    ownerGeneration: `owner-${input.source}`,
    registrationId: `registration-${input.source}`,
    stateRevision: 1,
  };
}

describe('shared UI state', () => {
  it('publishes copied modes and leader snapshots and resets both', () => {
    const state = new PoUiState();
    const listener = vi.fn();
    const unsubscribe = state.subscribe(listener);
    const modes = [{ source: 'plan', id: 'plan', label: 'PLAN', order: 40, detail: 'read only' }];
    state.setModes(modes);
    modes[0]!.label = 'changed';
    expect(state.getModes()[0]!.label).toBe('PLAN');

    const snapshot: LeaderSnapshot = {
      active: true,
      prefix: ['SPC'],
      label: 'leader',
      options: [{ key: 'p', label: 'plan' }],
      rootOptions: [{ key: 'm', label: 'model' }],
    };
    state.setLeader(snapshot);
    snapshot.prefix.push('p');
    snapshot.options[0]!.label = 'changed';
    snapshot.rootOptions![0]!.label = 'changed';
    const copied = state.getSnapshot();
    expect(copied).toMatchObject({
      prefix: ['SPC'],
      options: [{ label: 'plan' }],
      rootOptions: [{ label: 'model' }],
    });
    copied.options[0]!.label = 'changed again';
    expect(state.getSnapshot().options[0]!.label).toBe('plan');
    expect(listener).toHaveBeenCalledTimes(2);
    state.reset();
    expect(state.getModes()).toEqual([]);
    expect(state.getSnapshot()).toEqual({ active: false, prefix: [], label: '', options: [] });
    expect(listener).toHaveBeenCalledTimes(3);
    unsubscribe();
    state.setModes([]);
    expect(listener).toHaveBeenCalledTimes(3);
  });
});

describe('mode catalog projection', () => {
  it('hides inactive availability and renders active and transitional records', () => {
    const projected = projectModeRecords([
      record({ source: 'voice', id: 'voice-auto', label: 'VOICE', order: 30, activation: 'inactive' }),
      record({ source: 'plan', id: 'plan', label: 'PLAN', order: 40, activation: 'active', detail: 'normal' }),
      record({ source: 'loop', id: 'loop', label: 'LOOP', order: 50, activation: 'activating' }),
      record({ source: 'goal', id: 'goal', label: 'GOAL', order: 100, activation: 'deactivating' }),
    ]);

    expect(projected.map(({ label }) => label)).toEqual(['PLAN', 'LOOP', 'GOAL']);
  });

  it('sorts by order, source, and ID while retaining identical IDs from different owners', () => {
    const projected = projectModeRecords([
      record({ source: 'z-owner', id: 'same', label: 'Z', order: 10, activation: 'active' }),
      record({ source: 'a-owner', id: 'z-id', label: 'A Z', order: 10, activation: 'active' }),
      record({ source: 'a-owner', id: 'same', label: 'A SAME', order: 10, activation: 'active' }),
      record({ source: 'first', id: 'first', label: 'FIRST', order: 1, activation: 'active' }),
    ]);

    expect(projected.map(({ source, id }) => `${source}/${id}`)).toEqual([
      'first/first',
      'a-owner/same',
      'a-owner/z-id',
      'z-owner/same',
    ]);
  });

  it('uses the owner-published label, detail, and color', () => {
    expect(
      projectModeRecords([
        record({
          source: 'owner',
          id: 'mode',
          label: 'OWNER LABEL',
          order: 1,
          activation: 'active',
          detail: 'owner detail',
          color: 'warning',
        }),
      ]),
    ).toEqual([
      {
        source: 'owner',
        id: 'mode',
        label: 'OWNER LABEL',
        order: 1,
        detail: 'owner detail',
        color: 'warning',
      },
    ]);
  });
});
