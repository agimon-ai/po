import { Check } from 'typebox/value';
import { expect, it } from 'vitest';

import {
  ProfileOrganizationSchema,
  WorkspaceCoordinationSchema,
  type AssistantProgress,
} from '../../../src/exports/apiContracts';

it('shares progress windows and revision-bound action references on both owner surfaces', () => {
  const counts = { completedTasks: 2, verifiedRoutineCredits: 1 };
  const progress: AssistantProgress = {
    asOf: 1,
    timeZone: 'UTC',
    coverage: 'partial',
    today: counts,
    thisWeek: counts,
    outstanding: {
      inProgress: 1,
      awaitingReturn: 1,
      overdue: 0,
      actionableBlockers: 0,
      delegationSummaries: [],
      actionRefs: [
        { kind: 'approval', id: 'x', expectedRevision: 1, sessionId: 's', title: 'Review', canResolve: false },
      ],
    },
  };
  const chart = WorkspaceCoordinationSchema.properties.workspaces.items.properties.positions.items.properties.progress;
  // po-assistant-terminology: ignore - existing profile wire key
  const profile = ProfileOrganizationSchema.properties.workspaces.items.properties.bots.items.properties.progress;
  for (const schema of [chart, profile]) {
    expect(Check(schema, progress)).toBe(true);
    expect(Check(schema, { ...progress, today: { ...counts, completedTasks: -1 } })).toBe(false);
    expect(
      Check(schema, {
        ...progress,
        outstanding: { ...progress.outstanding, actionRefs: [{ kind: 'approval', id: 'x' }] },
      }),
    ).toBe(false);
  }
});
