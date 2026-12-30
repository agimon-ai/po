import { describe, expect, it } from 'vitest';

import type { ModeCatalogSnapshot } from '../../src/exports';
import { projectModes } from '../../src/services/projection';

const SNAPSHOT: ModeCatalogSnapshot = {
  hostGeneration: 'host-1',
  revision: 7,
  modes: [
    {
      descriptor: {
        source: '@agimon-ai/plan',
        id: 'plan',
        label: 'Plan',
        description: 'Read-only planning.',
        order: 20,
        actions: [
          {
            id: 'activate',
            label: 'Activate',
            description: 'On.',
            contexts: ['tui', 'headless'],
            parameters: [{ name: 'flavor', label: 'Flavor', kind: 'string', required: true }],
          },
          { id: 'menu', label: 'Menu', description: 'TUI only.', contexts: ['tui'], parameters: [] },
        ],
      },
      state: { activation: 'active', condition: 'ready', detail: 'fable', actions: [] },
      ownerGeneration: 'g',
      registrationId: 'r',
      stateRevision: 3,
    },
    {
      descriptor: {
        source: '@agimon-ai/help',
        id: 'help',
        label: 'Help',
        description: 'Package help.',
        order: 10,
        actions: [{ id: 'toggle', label: 'Toggle', description: 'Flip.', contexts: ['headless'], parameters: [] }],
      },
      state: {
        activation: 'inactive',
        condition: 'ready',
        actions: [{ id: 'toggle', enabled: false, disabledReason: 'busy' }],
      },
      ownerGeneration: 'g',
      registrationId: 'r2',
      stateRevision: 1,
    },
  ],
};

describe('projectModes', () => {
  it('keeps only what a client renders, in leader order, with session-kind actions', () => {
    const projection = projectModes(SNAPSHOT, 'headless');
    expect(projection).toEqual({
      version: 1,
      revision: 7,
      modes: [
        {
          id: 'help',
          label: 'Help',
          description: 'Package help.',
          order: 10,
          activation: 'inactive',
          condition: 'ready',
          actions: [
            {
              id: 'toggle',
              label: 'Toggle',
              description: 'Flip.',
              enabled: false,
              disabledReason: 'busy',
              needsInput: false,
            },
          ],
        },
        {
          id: 'plan',
          label: 'Plan',
          description: 'Read-only planning.',
          order: 20,
          activation: 'active',
          condition: 'ready',
          detail: 'fable',
          actions: [{ id: 'activate', label: 'Activate', description: 'On.', enabled: true, needsInput: true }],
        },
      ],
    });
  });

  it('includes tui-only actions for a tui session', () => {
    const plan = projectModes(SNAPSHOT, 'tui').modes.find((mode) => mode.id === 'plan');
    expect(plan?.actions.map((action) => action.id)).toEqual(['activate', 'menu']);
  });
});

it('projects both languages without rewriting the catalog or stored model detail', () => {
  const snapshot = structuredClone(SNAPSHOT);
  snapshot.modes[0]!.descriptor.labelKey = 'mode.plan.plan';
  snapshot.modes[0]!.descriptor.actions[0]!.labelKey = 'mode.plan.activate';
  const original = structuredClone(snapshot);
  const t = (key: string, fallback: string) =>
    ({ 'mode.plan.plan': '计划', 'mode.plan.activate': '启用' } as Record<string, string>)[key] ?? fallback;
  expect(projectModes(snapshot, 'headless', t).modes[1]).toMatchObject({
    id: 'plan',
    label: '计划',
    detail: 'fable',
    actions: [{ id: 'activate', label: '启用', description: 'On.', enabled: true, needsInput: true }],
  });
  expect(projectModes(snapshot, 'headless').modes[1]?.label).toBe('Plan');
  expect(snapshot).toEqual(original);
  expect(projectModes(SNAPSHOT, 'headless', t).modes[1]?.label).toBe('Plan');
});
