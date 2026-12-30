import { describe, expect, it } from 'vitest';

import type { SessionSummary } from '../../src/types/hub';
import {
  assistantLabels,
  assistantName,
  isAssistantSummary,
  sessionDisplayName,
} from '../../src/web/lib/assistantIdentity';

const summary = (over: Partial<SessionSummary> = {}): SessionSummary => ({
  id: 's',
  name: 'Pipeline review',
  cwd: '/w',
  createdAt: '2026-12-22T00:00:00.000Z',
  updatedAt: '2026-12-22T00:00:00.000Z',
  phase: 'idle',
  phaseSince: '2026-12-22T00:00:00.000Z',
  attach: 'attached',
  pendingMessageCount: 0,
  everPrompted: true,
  awaitingInput: false,
  ...over,
});
const director = { id: 'p1', title: 'Director of Sales' };

describe('assistant identity', () => {
  it('prefers display name, then persona name, then profile name, then session title', () => {
    const profile = { name: 'mira-sales', displayName: 'Mira' };
    const identity = { personaName: 'Mira the Closer' };
    expect(assistantName(summary({ bot: {}, profile, identity }))).toBe('Mira');
    expect(assistantName(summary({ bot: {}, profile: { name: 'mira-sales' }, identity }))).toBe('Mira the Closer');
    expect(assistantName(summary({ bot: {}, profile: { name: 'mira-sales' } }))).toBe('mira-sales');
    expect(assistantName(summary({ bot: {}, profile: { name: 'mira-sales', displayName: ' ' } }))).toBe('mira-sales');
    expect(assistantName(summary({ bot: {} }))).toBe('Pipeline review');
  });

  it('shows the position, or what kind of assistant it is, and leaves ordinary sessions alone', () => {
    const labels = assistantLabels([
      { id: 'a', summary: summary({ bot: {}, identity: { position: director } }) },
      { id: 'b', summary: summary({ bot: {}, name: 'b' }) },
      { id: 'c', summary: summary({ sessionProvenance: 'coordinator', name: 'c' }) },
      { id: 'd', summary: summary({ profile: { name: 'generalist' } }) },
    ]);
    expect(labels.get('a')?.role).toBe('Director of Sales');
    expect(labels.get('b')?.role).toBe('Assistant');
    expect(labels.get('c')?.role).toBe('Coordinator');
    expect(labels.has('d')).toBe(false);
    expect(sessionDisplayName(summary({ profile: { name: 'generalist' } }))).toBe('Pipeline review');
  });

  it('treats a session whose assistant marker a restricted viewer cannot see as ordinary', () => {
    expect(isAssistantSummary(summary())).toBe(false);
  });

  it('omits a repeated assistant name from the role and session qualifier only for matching titles', () => {
    const profile = { name: 'mira', displayName: 'Mira' };
    const position = { ...director, title: 'Mira · Director of Sales' };
    const mira = (name: string) => summary({ name, profile, identity: { position } });
    const labels = assistantLabels([
      { id: 'a', summary: mira('Mira') },
      { id: 'b', summary: mira(' Mira ') },
      { id: 'c', summary: mira('Pipeline review') },
    ]);
    expect(labels.get('a')).toEqual({ name: 'Mira', role: 'Director of Sales' });
    expect(labels.get('b')?.role).toBe('Director of Sales');
    expect(labels.get('c')?.role).toBe('Mira · Director of Sales');
  });
  it('adds the workspace, then the session title, only to assistants that would read the same', () => {
    const profile = { name: 'mira', displayName: 'Mira' };
    const mira = (name: string) => summary({ bot: {}, name, profile, identity: { position: director } });
    const labels = assistantLabels([
      { id: 'a', summary: mira('North'), workspace: 'Sales' },
      { id: 'b', summary: mira('South'), workspace: 'Sales' },
      { id: 'c', summary: mira('West'), workspace: 'Support' },
      { id: 'd', summary: summary({ bot: {}, profile: { name: 'ada', displayName: 'Ada' } }), workspace: 'Sales' },
    ]);
    expect(labels.get('a')?.role).toBe('Director of Sales · Sales · North');
    expect(labels.get('b')?.role).toBe('Director of Sales · Sales · South');
    expect(labels.get('c')?.role).toBe('Director of Sales · Support');
    expect(labels.get('d')).toEqual({ name: 'Ada', role: 'Assistant' });
  });
});
