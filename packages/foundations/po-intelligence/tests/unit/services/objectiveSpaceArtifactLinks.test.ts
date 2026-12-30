import type { PoHeadlessSession } from '@agimon-ai/po-core/headless';
import type { IntelligenceAuthorityContext } from '@agimon-ai/po-core/intelligence';
import { describe, expect, it, vi } from 'vitest';

import {
  createObjectiveReceiptIndex,
  createObjectives,
  OBJECTIVE_JOURNAL_TYPE,
  objectiveProfileDigest,
} from '../../../src/services/objectives';
import type { AppliedSelection, ObjectiveArtifactLink } from '../../../src/services/objectives/type';
import {
  createObjectiveSpaceArtifactLinkProducer,
  mountObjectiveSpaceArtifactLinks,
  parseObjectiveArtifactLink,
} from '../../../src/services/spaceArtifactLinks';

function makeAuthority(overrides: Partial<IntelligenceAuthorityContext> = {}): IntelligenceAuthorityContext {
  return {
    principalIssuer: 'https://issuer.example',
    principalSubject: 'alice',
    identityKind: 'hosted',
    constituency: 'personal',
    lane: 'private',
    partitionKey: 'person:alice',
    workspaceId: 'ws-alpha',
    sessionId: 'sess-alpha',
    sessionGeneration: 'gen-1',
    trustedAssistant: true,
    grants: [],
    permittedDestinations: ['session:sess-alpha'],
    authorityFingerprint: 'fp-1',
    ...overrides,
  };
}

function makeJournalSession(
  entries: Array<{ type: string; customType: string; data: unknown }>,
  onScan?: () => void,
): PoHeadlessSession {
  return {
    conversationId: 'conv-1',
    async *entriesNewestFirst(filter?: { type?: string; customType?: string }) {
      onScan?.();
      for (const entry of entries) {
        if (filter?.type && entry.type !== filter.type) continue;
        if (filter?.customType && entry.customType !== filter.customType) continue;
        yield entry;
      }
    },
    appendCustomEntryOnce: vi.fn(async (customType: string, data: unknown, id: string) => {
      entries.unshift({ type: 'custom', customType, data });
      return id;
    }),
  } as unknown as PoHeadlessSession;
}

describe('po-intelligence objective spaceArtifactLinks producer', () => {
  it('strictly validates store-owned objective artifact links and rejects forged/unsafe entries', () => {
    expect(parseObjectiveArtifactLink({ spaceId: 'space-a', path: 'plans/q4.md' })).toEqual({
      spaceId: 'space-a',
      path: 'plans/q4.md',
    });
    expect(parseObjectiveArtifactLink({ spaceId: 'space-a', path: '../escape.md' })).toBeUndefined();
    expect(parseObjectiveArtifactLink({ spaceId: 'space-a', path: 'plans/q4.md', grants: ['admin'] })).toBeUndefined();
    expect(parseObjectiveArtifactLink({ spaceId: 'space-a', path: 'plans/q4.md', kind: 'task' })).toBeUndefined();
  });

  it('emits only store-owned receipt.artifactLinks bound to active profile digest and verified authority', async () => {
    const profileDigest = objectiveProfileDigest('ws-alpha', 'sess-alpha', 'ship-profile');
    const foreignDigest = objectiveProfileDigest('ws-alpha', 'sess-alpha', 'other-profile');
    const applied: AppliedSelection = {
      profileName: 'ship-profile',
      signal: new AbortController().signal,
      settings: {
        objectives: [
          {
            id: 'obj:q4-ship',
            measure: 'shipped',
            unit: 'features',
            target: 3,
            doneCondition: 'space-poison/done.md',
            requiredEvidence: 'space-poison/req.md',
            deadline: '2026-12-31T00:00:00.000Z',
          },
        ],
      },
    };
    const session = makeJournalSession([
      {
        type: 'custom',
        customType: OBJECTIVE_JOURNAL_TYPE,
        data: {
          profile: profileDigest,
          receipt: {
            receiptId: 'r-1',
            recordedAt: 1_700_000_000_000,
            late: false,
            objectiveId: 'obj:q4-ship',
            definitionToken: 'tok-1',
            window: '0:100',
            actual: 1,
            evidenceRef: 'CANARY_FREE_TEXT space-poison/evidence.md',
            runId: 'run-1',
            artifactLinks: [
              { spaceId: 'space-alpha', path: 'plans/q4.md' },
              { spaceId: 'space-alpha', path: 'plans/q4.md' }, // duplicate collapses
              { spaceId: 'space-alpha', path: 'forged.md', grants: ['admin'] } as unknown as ObjectiveArtifactLink,
            ],
          },
        },
      },
      // Foreign profile digest must be ignored.
      {
        type: 'custom',
        customType: OBJECTIVE_JOURNAL_TYPE,
        data: {
          profile: foreignDigest,
          receipt: {
            receiptId: 'r-2',
            recordedAt: 1_700_000_000_001,
            late: false,
            objectiveId: 'obj:q4-ship',
            definitionToken: 'tok-2',
            window: '0:100',
            actual: 1,
            evidenceRef: 'none',
            runId: 'run-2',
            artifactLinks: [{ spaceId: 'space-foreign', path: 'secret.md' }],
          },
        },
      },
      // Inactive objective id must be ignored.
      {
        type: 'custom',
        customType: OBJECTIVE_JOURNAL_TYPE,
        data: {
          profile: profileDigest,
          receipt: {
            receiptId: 'r-3',
            recordedAt: 1_700_000_000_002,
            late: false,
            objectiveId: 'obj:retired',
            definitionToken: 'tok-3',
            window: '0:100',
            actual: 1,
            evidenceRef: 'none',
            runId: 'run-3',
            artifactLinks: [{ spaceId: 'space-alpha', path: 'retired.md' }],
          },
        },
      },
    ]);

    const producer = createObjectiveSpaceArtifactLinkProducer({
      workspaceId: 'ws-alpha',
      sessionId: 'sess-alpha',
      getSession: () => session,
      getApplied: () => applied,
      getVerifiedAuthority: () => makeAuthority(),
    });
    expect(producer.id).toBe('po-network-objectives');

    const signal = new AbortController().signal;
    const links = await producer.list({ authority: makeAuthority(), signal });
    expect(links).toEqual([
      {
        kind: 'objective',
        id: 'obj:q4-ship',
        spaceId: 'space-alpha',
        path: 'plans/q4.md',
      },
    ]);

    // Authority mismatches fail closed.
    expect(await producer.list({ authority: makeAuthority({ sessionId: 'other' }), signal })).toEqual([]);
    expect(await producer.list({ authority: makeAuthority({ sessionGeneration: 'gen-2' }), signal })).toEqual([]);
    expect(await producer.list({ authority: makeAuthority({ partitionKey: 'person:bob' }), signal })).toEqual([]);
    expect(await producer.list({ authority: makeAuthority({ lane: 'organizational', seatId: 's1' }), signal })).toEqual(
      [],
    );
    expect(await producer.list({ authority: makeAuthority(), signal, linkKind: 'task' })).toEqual([]);

    // mountObjectiveSpaceArtifactLinks registers and disposes cleanly.
    const registered: unknown[] = [];
    const disposed: number[] = [];
    const stop = mountObjectiveSpaceArtifactLinks(
      {
        follow(_contract, fn) {
          const cleanup = fn({
            register(p: unknown) {
              registered.push(p);
              return { dispose: () => disposed.push(1) };
            },
          } as never);
          return () => cleanup?.();
        },
      },
      {
        workspaceId: 'ws-alpha',
        sessionId: 'sess-alpha',
        getSession: () => session,
        getApplied: () => applied,
        getVerifiedAuthority: () => makeAuthority(),
      },
    );
    expect(registered).toHaveLength(1);
    stop();
    expect(disposed).toEqual([1]);
  });

  it('shares one ObjectiveReceiptIndex with createObjectives so the journal is hydrated only once', async () => {
    const profileDigest = objectiveProfileDigest('ws-alpha', 'sess-alpha', 'ship-profile');
    let scanCount = 0;
    const applied: AppliedSelection = {
      profileName: 'ship-profile',
      signal: new AbortController().signal,
      settings: {
        objectives: [
          {
            id: 'obj:q4-ship',
            measure: 'shipped',
            unit: 'features',
            target: 3,
            doneCondition: 'done',
            requiredEvidence: 'proof',
            deadline: '2026-12-31T00:00:00.000Z',
          },
        ],
      },
    };
    const entries = [
      {
        type: 'custom',
        customType: OBJECTIVE_JOURNAL_TYPE,
        data: {
          profile: profileDigest,
          receipt: {
            receiptId: 'r-1',
            recordedAt: 1_700_000_000_000,
            late: false,
            objectiveId: 'obj:q4-ship',
            definitionToken: 'tok-1',
            window: '0:100',
            actual: 1,
            evidenceRef: 'ev-1',
            runId: 'run-1',
            artifactLinks: [{ spaceId: 'space-alpha', path: 'plans/q4.md' }],
          },
        },
      },
    ];
    const session = makeJournalSession(entries, () => {
      scanCount += 1;
    });
    const receiptIndex = createObjectiveReceiptIndex();

    const service = createObjectives({
      workspaceId: 'ws-alpha',
      sessionId: 'sess-alpha',
      now: () => 1_700_000_000_500,
      active: () => true,
      session: () => session,
      applied: () => applied,
      onNotificationFailure: vi.fn(),
      receiptIndex,
    });

    const producer = createObjectiveSpaceArtifactLinkProducer({
      workspaceId: 'ws-alpha',
      sessionId: 'sess-alpha',
      getSession: () => session,
      getApplied: () => applied,
      getVerifiedAuthority: () => makeAuthority(),
      receiptIndex,
    });

    const status = await service.status();
    const row = status.objectives[0]!;
    const links1 = await producer.list({ authority: makeAuthority(), signal: new AbortController().signal });
    await service.record({
      objectiveId: row.id,
      definitionToken: row.definitionToken,
      window: row.windowId,
      actual: 1,
      evidenceRef: 'ev-2',
      runId: 'run-2',
    });
    const links2 = await producer.list({ authority: makeAuthority(), signal: new AbortController().signal });

    expect(scanCount).toBe(1);
    expect(links1).toHaveLength(1);
    expect(links2).toHaveLength(1);
  });
});
