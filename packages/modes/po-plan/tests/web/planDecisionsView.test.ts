import { describe, expect, it } from 'vitest';

import {
  correctionInput,
  draftFor,
  isDraftComplete,
  madeOnEarlierRevision,
  supersededDecisions,
} from '../../src/extensions/workspaces/sessions/(frontend)/fill/_lib/planDecisions';
import type { PlanDecision, PlanDecisionsView } from '../../src/types/planDecisions';

const record = (id: string, revision: string, extra: Partial<PlanDecision> = {}): PlanDecision => ({
  id,
  topic: `topic ${id}`,
  decision: `decision ${id}`,
  rationale: `rationale ${id}`,
  author: 'agent',
  revision,
  recordedAt: '2024-05-14T09:00:00.000Z',
  ...extra,
});

describe('plan decisions view logic', () => {
  it('lists superseded records newest first and leaves active ones out', () => {
    const d1 = record('d1', 'a');
    const d2 = record('d2', 'a');
    const d3 = record('d3', 'b', { supersedesId: 'd1' });
    const d4 = record('d4', 'b', { supersedesId: 'd2' });
    const view: PlanDecisionsView = { decisions: [d1, d2, d3, d4], active: [d3, d4], revision: 'b' };
    expect(supersededDecisions(view).map((entry) => entry.id)).toEqual(['d2', 'd1']);
    expect(view.decisions.map((entry) => entry.id)).toEqual(['d1', 'd2', 'd3', 'd4']);
  });

  it('marks a record made on an earlier plan revision', () => {
    expect(madeOnEarlierRevision(record('d1', 'a'), 'b')).toBe(true);
    expect(madeOnEarlierRevision(record('d1', 'b'), 'b')).toBe(false);
    expect(madeOnEarlierRevision(record('d1', 'a'), '')).toBe(false);
  });

  it('prefills only the topic and posts a superseding record', () => {
    const draft = draftFor(record('d2', 'a'));
    expect(draft).toEqual({ supersedesId: 'd2', topic: 'topic d2', decision: '', rationale: '' });
    expect(isDraftComplete(draft)).toBe(false);
    const filled = { ...draft, decision: ' use x ', rationale: ' because ' };
    expect(isDraftComplete(filled)).toBe(true);
    expect(correctionInput(filled)).toEqual({
      topic: 'topic d2',
      decision: 'use x',
      rationale: 'because',
      supersedesId: 'd2',
    });
  });
});
