import {
  PO_INTELLIGENCE_CONTRACT,
  validateIntelligenceDeltaBatch,
  type IntelligenceAuthorityContext,
  type PoIntelligenceService,
} from '@agimon-ai/po-core/intelligence';
import { describe, expect, it, vi } from 'vitest';

import {
  createGitIntelligenceContributor,
  GIT_INTELLIGENCE_CONTRIBUTOR_ID,
  GIT_INTELLIGENCE_INSPECTION_OPERATION,
  GIT_INTELLIGENCE_NAMESPACE,
  GIT_MAX_SIGNALS,
  mountGitIntelligence,
} from '../../../src/services/intelligenceContribution';
import type { WorktreeInspectionEntry, WorktreeInspectionResult } from '../../../src/services/worktreeInspection';

const authority = (overrides: Partial<IntelligenceAuthorityContext> = {}): IntelligenceAuthorityContext => ({
  principalIssuer: 'local',
  principalSubject: 'owner',
  identityKind: 'local-owner',
  constituency: 'personal',
  lane: 'private',
  partitionKey: 'personal:owner',
  sessionId: 'session-a',
  sessionGeneration: 'gen-1',
  trustedAssistant: false,
  grants: [],
  permittedDestinations: ['session-a'],
  authorityFingerprint: 'fp-1',
  ...overrides,
});

const entry = (overrides: Partial<WorktreeInspectionEntry> = {}): WorktreeInspectionEntry => ({
  id: 'wt-1',
  branch: 'feat/review',
  baseRef: 'origin/main',
  status: 'running',
  relationship: 'parent',
  hasChanges: true,
  dirtyCount: 3,
  dirtyFiles: ['src/a.ts', 'src/b.ts', 'src/c.ts'],
  ...overrides,
});

describe('po-git intelligenceContribution', () => {
  it('emits valid changes-ready signal, clean suppression, and declarative worktrees.inspect metadata', async () => {
    const inspect = vi.fn(async (): Promise<WorktreeInspectionResult> => ({
      available: true,
      worktrees: [
        entry({ id: 'wt-dirty', hasChanges: true, dirtyCount: 2, dirtyFiles: ['a.ts', 'b.ts'] }),
        entry({ id: 'wt-clean', hasChanges: false, dirtyCount: 0, dirtyFiles: [], status: 'running' }),
        entry({ id: 'wt-orphan', hasChanges: false, dirtyCount: 0, dirtyFiles: [], status: 'orphaned' }),
        entry({
          id: 'wt-setup',
          hasChanges: false,
          dirtyCount: 0,
          dirtyFiles: [],
          status: 'running',
          setupStage: 'unconfirmed',
        }),
      ],
    }));

    const contributor = createGitIntelligenceContributor({ sessionId: 'session-a', inspect });
    expect(contributor.id).toBe(GIT_INTELLIGENCE_CONTRIBUTOR_ID);
    expect(contributor.inspections?.[0]?.namespace).toBe(GIT_INTELLIGENCE_NAMESPACE);
    expect(contributor.inspections?.[0]?.operation).toBe(GIT_INTELLIGENCE_INSPECTION_OPERATION);

    const batch = await contributor.collect({
      authority: authority(),
      now: '2026-12-21T00:00:00.000Z',
      signal: new AbortController().signal,
    });

    expect(validateIntelligenceDeltaBatch(batch)).toMatchObject({ ok: true });
    const signals = batch.items.filter((item) => item.kind === 'signal');
    const suppressions = batch.items.filter((item) => item.kind === 'suppression');
    const inspections = batch.items.filter((item) => item.kind === 'inspection');

    expect(signals.map((item) => item.id)).toEqual([
      'worktree:wt-dirty:changes-ready',
      'worktree:wt-orphan:orphaned',
      'worktree:wt-setup:setup-attention',
    ]);
    expect(suppressions.map((item) => item.id)).toEqual(['worktree:wt-clean:clean-active']);
    expect(inspections).toHaveLength(1);
    expect(inspections[0]?.namespace).toBe('worktrees');
    expect(inspections[0]?.operation).toBe('inspect');
  });

  it('fails closed on mismatched session authority or missing org seatId before inspecting', async () => {
    const inspect = vi.fn(async (): Promise<WorktreeInspectionResult> => ({ available: true, worktrees: [entry()] }));
    const contributor = createGitIntelligenceContributor({ sessionId: 'session-a', inspect });

    const wrongSession = await contributor.collect({
      authority: authority({ sessionId: 'session-b' }),
      now: '2026-12-21T00:00:00.000Z',
      signal: new AbortController().signal,
    });
    expect(wrongSession.items).toEqual([]);
    expect(inspect).not.toHaveBeenCalled();

    const missingSeat = await contributor.collect({
      authority: authority({ constituency: 'org-seat', lane: 'organizational', seatId: undefined }),
      now: '2026-12-21T00:00:00.000Z',
      signal: new AbortController().signal,
    });
    expect(missingSeat.items).toEqual([]);
    expect(inspect).not.toHaveBeenCalled();
  });

  it('emits delta removedIds when worktrees disappear or become unavailable', async () => {
    let available = true;
    const inspect = vi.fn(async (): Promise<WorktreeInspectionResult> =>
      available
        ? { available: true, worktrees: [entry({ id: 'wt-1' })] }
        : { available: false, reason: 'unavailable', worktrees: [] },
    );
    const contributor = createGitIntelligenceContributor({ sessionId: 'session-a', inspect });

    const first = await contributor.collect({
      authority: authority(),
      now: '2026-12-21T00:00:00.000Z',
      signal: new AbortController().signal,
    });
    expect(first.items.length).toBeGreaterThan(0);

    available = false;
    const second = await contributor.collect({
      authority: authority(),
      cursor: first.nextCursor,
      now: '2026-12-21T00:01:00.000Z',
      signal: new AbortController().signal,
    });
    expect(second.items).toEqual([]);
    expect(second.isDelta).toBe(true);
    expect(second.removedIds).toEqual(first.items.map((item) => item.id).sort());
  });

  it('caps emitted signals to GIT_MAX_SIGNALS', async () => {
    const inspect = vi.fn(async (): Promise<WorktreeInspectionResult> => ({
      available: true,
      worktrees: Array.from({ length: GIT_MAX_SIGNALS + 4 }, (_, i) => entry({ id: `wt-${i}` })),
    }));
    const contributor = createGitIntelligenceContributor({ sessionId: 'session-a', inspect });
    const batch = await contributor.collect({
      authority: authority(),
      now: '2026-12-21T00:00:00.000Z',
      signal: new AbortController().signal,
    });
    expect(validateIntelligenceDeltaBatch(batch)).toMatchObject({ ok: true });
    expect(batch.items.filter((item) => item.kind === 'signal')).toHaveLength(GIT_MAX_SIGNALS);
  });

  it('mounts and disposes cleanly via PO_INTELLIGENCE_CONTRACT', () => {
    const dispose = vi.fn();
    const register = vi.fn(() => ({ id: 'po-git', generation: '1', dispose }));
    const service: PoIntelligenceService = { generation: '1', register, describe: () => [] };
    let stopCallback: (() => void) | undefined;
    const follow = vi.fn((contract: unknown, onReady: (svc: PoIntelligenceService) => () => void) => {
      expect(contract).toBe(PO_INTELLIGENCE_CONTRACT);
      stopCallback = onReady(service);
      return () => {
        stopCallback?.();
      };
    });

    const controller = new AbortController();
    const unmount = mountGitIntelligence(
      { scope: { follow: follow as never }, signal: controller.signal },
      { sessionId: 'session-a', inspect: async () => ({ available: true, worktrees: [] }) },
    );
    expect(register).toHaveBeenCalledTimes(1);
    unmount();
    expect(dispose).toHaveBeenCalledTimes(1);
  });
});
