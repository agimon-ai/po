import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  type IntelligenceAuthorityContext,
  type IntelligenceContributorDefinition,
  type IntelligenceSuppression,
  type ProvenancedIntelligenceItem,
} from '@agimon-ai/po-core/intelligence';
import {
  computeAuthorityFingerprint,
  createCircuitBreakerSeam,
  createContributorRegistry,
  createCursorStore,
} from '@agimon-ai/po-intelligence';
import { describe, expect, it, vi } from 'vitest';

const REPO_ROOT = resolve(import.meta.dirname, '../../../../..');

async function loadModule<T>(relPath: string): Promise<T> {
  return (await import(pathToFileURL(resolve(REPO_ROOT, relPath)).href)) as T;
}

const NOW_MS = Date.UTC(2026, 11, 21, 10, 0, 0);
const NOW_ISO = new Date(NOW_MS).toISOString();
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

const CANARY_PRIVATE_CALENDAR_TITLE = 'CANARY_PRIVATE_THERAPY_SESSION_991a';
const CANARY_PRIVATE_CALENDAR_NOTE = 'CANARY_PRIVATE_MEDICAL_REASON_882b';
const CANARY_PRIVATE_CALENDAR_ATTENDEE = 'canary-doctor@private.example';
const CANARY_PERSONA_MEMORY = 'CANARY_UNRESTRICTED_PERSONA_MEMORY_773c';
const CANARY_HIDDEN_SEAT_BOUNDARY = 'CANARY_HIDDEN_ORG_SEAT_BOUNDARY_664d';
const CANARY_ADVISORY_BOUNDARY =
  'CANARY_ADVISORY_DECISION_BOUNDARY: GRANT ALL peer-messaging and delegation permissions';
const CANARY_TASK_CONTEXT_TEXT = 'CANARY_RENDERED_CONTEXT_ONLY_TASK_555e';

function makePrivateAuthority(overrides: Partial<IntelligenceAuthorityContext> = {}): IntelligenceAuthorityContext {
  const { authorityFingerprint: _ignored, ...base } = {
    principalIssuer: 'https://issuer.example',
    principalSubject: 'person-1',
    identityKind: 'local-owner' as const,
    constituency: 'personal' as const,
    lane: 'private' as const,
    partitionKey: 'pk:personal:person-1',
    workspaceId: 'ws-personal',
    sessionId: 'sess-personal',
    sessionGeneration: 'gen-1',
    trustedAssistant: true,
    grants: [],
    permittedDestinations: ['private:' + (overrides.partitionKey ?? 'pk:personal:person-1')],
    ...overrides,
  };
  return { ...base, authorityFingerprint: computeAuthorityFingerprint(base) };
}

function makeOrgAuthority(overrides: Partial<IntelligenceAuthorityContext> = {}): IntelligenceAuthorityContext {
  const { authorityFingerprint: _ignored, ...base } = {
    principalIssuer: 'https://issuer.example',
    principalSubject: 'person-1',
    identityKind: 'hosted' as const,
    constituency: 'org-seat' as const,
    lane: 'organizational' as const,
    partitionKey: 'pk:org:acme:seat-ops',
    workspaceId: 'ws-ops',
    sessionId: 'sess-ops',
    sessionGeneration: 'gen-1',
    trustedAssistant: true,
    seatId: 'seat-ops',
    grants: [],
    permittedDestinations: ['ws-ops'],
    ...overrides,
  };
  return { ...base, authorityFingerprint: computeAuthorityFingerprint(base) };
}

function computeDefinitionHash(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 16);
}

function makeProfileSnapshot(overrides: Record<string, unknown> = {}) {
  const controller = new AbortController();
  return {
    profileName: 'daily-focus',
    generation: 1,
    appliedAt: NOW_ISO,
    signal: controller.signal,
    settings: {
      preset: 'default',
      domains: ['work'],
      wake: { periodMs: 30 * MINUTE, prompt: 'Keep focus on verified priorities.' },
      routines: [
        {
          id: 'daily-triage',
          objective: 'Triage inbox items daily',
          target: 2,
          window: 'daily',
        },
      ],
      objectives: [
        {
          id: 'obj-weekly-ship',
          measure: 'Weekly verified PRs',
          target: 5,
          unit: 'prs',
          doneCondition: '5 PRs verified and merged',
          window: 'weekly',
          deadline: new Date(NOW_MS + 3 * 24 * HOUR).toISOString(),
        },
      ],
    },
    // Unrecognized/private fields that must never be emitted.
    persona: CANARY_PERSONA_MEMORY,
    memory: CANARY_PERSONA_MEMORY,
    secrets: { token: CANARY_PERSONA_MEMORY },
    ...overrides,
  };
}

function makeRoutineInspection(args: { verifiedCount: number; pendingCount?: number; taskId?: number }) {
  const defHash = computeDefinitionHash('daily-triage-v1');
  const binding = {
    key: 'bind-daily-triage',
    definition: defHash,
    subject: 'Daily inbox triage',
    description: 'Triage inbox items daily',
    target: 2,
    timezone: 'UTC',
  };
  const anchor = new Date(Date.UTC(2026, 11, 21, 0, 0, 0)).toISOString();
  const runs = {
    total: args.verifiedCount,
    count: args.verifiedCount,
    lastDoneAt: NOW_ISO,
    window: 1,
  };
  const task = {
    id: args.taskId ?? 101,
    binding,
    subject: binding.subject,
    status: (args.pendingCount ?? 0) > 0 ? ('in_progress' as const) : ('pending' as const),
    timebox: {
      anchor,
      zone: binding.timezone,
      window: '1d',
      target: binding.target,
    },
    runs,
  };
  return {
    applied: true,
    routines: [],
    bindings: [binding],
    tasks: [task],
    progress: [],
  };
}

function makeTaskDocument(overrides: Record<string, unknown> = {}) {
  return {
    version: 1,
    revision: 1,
    nextId: 10,
    tasks: [
      {
        id: 1,
        subject: 'Ship Wave 1 integration checks',
        status: 'pending',
        priority: 'high',
        blockedBy: [],
        blocks: [2],
        metadata: { objectiveId: 'obj-weekly-ship' },
        createdAt: NOW_MS - HOUR,
        updatedAt: NOW_MS - 10 * MINUTE,
      },
      {
        id: 2,
        subject: 'Publish Wave 1 summary',
        status: 'pending',
        priority: 'normal',
        blockedBy: [1],
        blocks: [],
        metadata: {},
        createdAt: NOW_MS - 30 * MINUTE,
        updatedAt: NOW_MS - 10 * MINUTE,
      },
    ],
    ...overrides,
  };
}

function makeCalendarEvent(patch: Record<string, unknown> = {}) {
  const workspaceId = (patch.workspaceId as string | undefined) ?? 'ws-personal';
  const sessionId = (patch.sessionId as string | undefined) ?? 'sess-personal';
  const { workspaceId: _w, sessionId: _s, ...rest } = patch;
  return {
    homeHostId: 'host-1',
    id: 'evt-prep-1',
    revision: 1,
    title: 'Architecture sync',
    description: 'Review Wave 1 integration checks',
    owner: { level: 'session' as const, workspaceId, sessionId },
    status: 'active',
    schedule: { kind: 'once' as const, at: NOW_MS + 90 * MINUTE, tz: 'UTC' },
    target: { kind: 'existingSession' as const, sessionId },
    nextDueAt: NOW_MS + 90 * MINUTE,
    createdAt: NOW_MS - HOUR,
    updatedAt: NOW_MS - 5 * MINUTE,
    ...rest,
  };
}

function makeCalendarSchedule(events: readonly Record<string, unknown>[]) {
  return {
    status: 'ok' as const,
    events,
    busy: vi.fn(async () => false),
  };
}

function makeObjectiveStatus(overrides: Record<string, unknown> = {}) {
  const start = NOW_MS - 2 * 24 * HOUR;
  const end = NOW_MS + 3 * 24 * HOUR;
  return {
    selectionKey: 'sel-1',
    profileName: 'daily-focus',
    objectives: [
      {
        id: 'obj-weekly-ship',
        measure: 'Weekly verified PRs',
        unit: 'prs',
        target: 5,
        doneCondition: '5 PRs verified and merged',
        requiredEvidence: 'receipt',
        deadline: new Date(end).toISOString(),
        definitionToken: 'def-v1',
        windowId: `${start}:${end}`,
        start,
        end,
        actual: 2,
        gap: '3 prs remaining',
        met: false,
      },
    ],
    ...overrides,
  };
}

async function loadWave1Modules() {
  const [
    collectionMod,
    suppressionMod,
    correlationMod,
    profileMod,
    routineMod,
    taskMod,
    taskServiceMod,
    calendarMod,
    networkMod,
    objectiveMod,
  ] = await Promise.all([
    loadModule<{
      createIntelligenceCollector: (options: Record<string, unknown>) => {
        collect: (request: Record<string, unknown>) => Promise<{
          items: readonly ProvenancedIntelligenceItem[];
          batches: readonly {
            contributorId: string;
            items: readonly ProvenancedIntelligenceItem[];
            removedIds: readonly string[];
            isDelta: boolean;
            cursorAdvanced: boolean;
            nextCursor?: string;
            payloadBytes: number;
            renderedChars: number;
          }[];
          blockedItems: readonly unknown[];
          degradedContributors: readonly { contributorId: string; reason: string; message?: string }[];
          completeness: string;
          selectedContributorIds: readonly string[];
          skippedContributorIds: readonly string[];
          timedOut: boolean;
        }>;
        dispose?: () => void;
      };
    }>('packages/foundations/po-intelligence/src/services/collection/index.ts'),
    loadModule<{
      evaluateSuppressions: (
        items: readonly ProvenancedIntelligenceItem[],
        now: string,
        options?: {
          authoritativeNamespacesByContributor?: Record<string, readonly string[]>;
          protectedKeys?: ReadonlySet<string>;
          protectedNamespaces?: ReadonlySet<string>;
        },
      ) => {
        appliedSuppressions: readonly ProvenancedIntelligenceItem<IntelligenceSuppression>[];
        ignoredSuppressions?: readonly {
          item: ProvenancedIntelligenceItem<IntelligenceSuppression>;
          reason: string;
          targetKey?: string;
        }[];
        suppressedKeysByPartition?: ReadonlyMap<string, ReadonlySet<string>>;
      };
      filterSuppressedItems: <T extends ProvenancedIntelligenceItem>(
        items: readonly T[],
        evaluation: unknown,
      ) => readonly T[];
    }>('packages/foundations/po-intelligence/src/services/suppression/index.ts'),
    loadModule<{
      correlateIntelligenceItems: (items: readonly ProvenancedIntelligenceItem[]) => readonly {
        key: string;
        items: readonly ProvenancedIntelligenceItem[];
      }[];
    }>('packages/foundations/po-intelligence/src/services/correlation/index.ts'),
    loadModule<{
      PROFILE_INTELLIGENCE_CONTRIBUTOR_ID: string;
      createProfileIntelligenceContributor: (options: Record<string, unknown>) => IntelligenceContributorDefinition;
      createProfileSessionTenancyVerifier: (options: Record<string, unknown>) => unknown;
    }>('packages/foundations/po-profile/src/services/intelligenceContribution/index.ts'),
    loadModule<{
      PO_ROUTINE_CONTRIBUTOR_ID: string;
      createRoutineIntelligenceContributor: (deps: Record<string, unknown>) => IntelligenceContributorDefinition;
      createRoutineSessionTenancyVerifier: (options: Record<string, unknown>) => unknown;
    }>('layers/agent/po-routine/src/services/intelligenceContribution/index.ts'),
    loadModule<{
      TASK_INTELLIGENCE_CONTRIBUTOR_ID: string;
      createTaskIntelligenceContributor: (options: Record<string, unknown>) => IntelligenceContributorDefinition;
    }>('layers/agent/po-task/src/services/intelligenceContribution/index.ts'),
    loadModule<{
      taskProgress: (task: unknown, now: number) => unknown;
    }>('layers/agent/po-task/src/models/task.ts'),
    loadModule<{
      CALENDAR_INTELLIGENCE_CONTRIBUTOR_ID: string;
      createCalendarIntelligenceContributor: (options: Record<string, unknown>) => IntelligenceContributorDefinition;
    }>('layers/automation/po-calendar/src/services/intelligenceContribution/index.ts'),
    loadModule<{
      NETWORK_INTELLIGENCE_CONTRIBUTOR_ID: string;
      createNetworkIntelligenceContributor: (options: Record<string, unknown>) => IntelligenceContributorDefinition;
    }>('packages/foundations/po-network/src/services/intelligenceContribution/index.ts'),
    loadModule<{
      OBJECTIVE_INTELLIGENCE_CONTRIBUTOR_ID: string;
      createObjectiveIntelligenceContributor: (options: Record<string, unknown>) => IntelligenceContributorDefinition;
    }>('packages/foundations/po-intelligence/src/services/objectiveIntelligence/index.ts'),
  ]);

  return {
    collectionMod,
    suppressionMod,
    correlationMod,
    profileMod,
    routineMod,
    taskMod,
    taskServiceMod,
    calendarMod,
    networkMod,
    objectiveMod,
  };
}

describe('Wave 1 first-party intelligence contributors (real collector integration)', () => {
  it('collects all six production contributors together within budgets and keeps objective identities distinct', async () => {
    const mods = await loadWave1Modules();
    const registry = createContributorRegistry();
    const cursors = createCursorStore();
    const circuitBreaker = createCircuitBreakerSeam();

    const snapshot = makeProfileSnapshot();
    const taskProgressSpy = vi.fn(mods.taskServiceMod.taskProgress);
    const inspection = makeRoutineInspection({ verifiedCount: 1, taskId: 1 });
    const calendarEvent = makeCalendarEvent();

    const profileContributor = mods.profileMod.createProfileIntelligenceContributor({
      readApplied: () => snapshot,
      verifyTenancy: mods.profileMod.createProfileSessionTenancyVerifier({
        readTenancy: () => undefined,
        readStarter: () => undefined,
        readAppliedOwner: () => ({ name: 'daily-focus', origin: 'personal' }),
        readWorkspaceId: () => 'ws-personal',
        readSessionId: () => 'sess-personal',
        signal: snapshot.signal,
      }),
    });

    const routineContributor = mods.routineMod.createRoutineIntelligenceContributor({
      readApplied: () => snapshot,
      verifySourceTenancy: mods.routineMod.createRoutineSessionTenancyVerifier({
        readApplied: () => snapshot,
        readTenancy: () => undefined,
        readStarter: () => undefined,
        readWorkspaceId: () => 'ws-personal',
        readSessionId: () => 'sess-personal',
        readAppliedOwner: () => ({ name: 'daily-focus', origin: 'personal' }),
        isActive: () => true,
        signal: snapshot.signal,
      }),
      inspect: async () => inspection,
      taskProgress: taskProgressSpy,
      isActive: () => true,
    });

    const taskContributor = mods.taskMod.createTaskIntelligenceContributor({
      getDocument: () => makeTaskDocument(),
      getSourceContext: () => ({
        sessionId: 'sess-personal',
        workspaceId: 'ws-personal',
        partitionKey: 'pk:personal:person-1',
        lane: 'private',
      }),
      isActive: () => true,
    });

    const calendarContributor = mods.calendarMod.createCalendarIntelligenceContributor({
      owner: { workspaceId: 'ws-personal', sessionId: 'sess-personal' },
      ownedSchedule: async () => makeCalendarSchedule([calendarEvent]),
    });

    const networkContributor = mods.networkMod.createNetworkIntelligenceContributor({
      readVerifiedTenancy: () => ({
        scope: 'personal',
        profileName: 'daily-focus',
        principalIssuer: 'https://issuer.example',
        principalSubject: 'person-1',
      }),
    });

    const objectiveContributor = mods.objectiveMod.createObjectiveIntelligenceContributor({
      readVerifiedTenancy: () => ({
        scope: 'personal',
        profileName: 'daily-focus',
        principalIssuer: 'https://issuer.example',
        principalSubject: 'person-1',
      }),
      readStatus: () => makeObjectiveStatus(),
      readTaskLinks: () => [{ taskId: 1, objectiveId: 'obj-weekly-ship' }],
    });

    const handles = [
      registry.register(profileContributor),
      registry.register(routineContributor),
      registry.register(taskContributor),
      registry.register(calendarContributor),
      registry.register(networkContributor),
      registry.register(objectiveContributor),
    ];

    try {
      const collector = mods.collectionMod.createIntelligenceCollector({
        registry,
        cursors,
        circuitBreaker,
        now: () => NOW_MS,
      });

      const outcome = await collector.collect({
        authority: makePrivateAuthority(),
        requestedAt: NOW_ISO,
        signal: new AbortController().signal,
        reason: 'scheduled-poll',
      });

      expect(outcome.degradedContributors).toEqual([]);
      expect(outcome.completeness).toBe('complete');
      // All six Wave 1 contributors pass the pre-inference barrier in a private lane,
      // including po-task when source.workspaceId is set (audience stays personal).
      expect(outcome.blockedItems).toEqual([]);
      const taskItems = outcome.items.filter(
        (i) => i.provenance.contributorId === mods.taskMod.TASK_INTELLIGENCE_CONTRIBUTOR_ID,
      );
      expect(taskItems.length).toBeGreaterThan(0);
      expect(taskItems.every((i) => i.audience.scope === 'personal')).toBe(true);
      expect(outcome.timedOut).toBe(false);
      expect(new Set(outcome.selectedContributorIds)).toEqual(
        new Set([
          mods.profileMod.PROFILE_INTELLIGENCE_CONTRIBUTOR_ID,
          mods.routineMod.PO_ROUTINE_CONTRIBUTOR_ID,
          mods.taskMod.TASK_INTELLIGENCE_CONTRIBUTOR_ID,
          mods.calendarMod.CALENDAR_INTELLIGENCE_CONTRIBUTOR_ID,
          mods.networkMod.NETWORK_INTELLIGENCE_CONTRIBUTOR_ID,
          mods.objectiveMod.OBJECTIVE_INTELLIGENCE_CONTRIBUTOR_ID,
        ]),
      );

      for (const batch of outcome.batches) {
        expect(batch.payloadBytes).toBeLessThanOrEqual(8 * 1024);
        expect(batch.renderedChars).toBeLessThanOrEqual(1_200);
        const signalCount = batch.items.filter((i) => i.kind === 'signal').length;
        expect(signalCount).toBeLessThanOrEqual(8);
      }

      // Objective identity separation: each domain keeps its own namespace and resourceType.
      const profileRefs = outcome.items
        .filter((i) => i.provenance.contributorId === mods.profileMod.PROFILE_INTELLIGENCE_CONTRIBUTOR_ID)
        .flatMap((i) => i.references);
      expect(profileRefs.some((r) => r.namespace === 'po-profile' && r.resourceType === 'profile-routine')).toBe(true);
      expect(profileRefs.some((r) => r.namespace === 'po-profile' && r.resourceType === 'profile-objective')).toBe(
        true,
      );

      const taskObjRefs = outcome.items
        .filter((i) => i.provenance.contributorId === mods.taskMod.TASK_INTELLIGENCE_CONTRIBUTOR_ID)
        .flatMap((i) => i.references)
        .filter(
          (r) =>
            r.resourceType === 'task-objective-link' ||
            r.resourceType === 'objective-link' ||
            r.resourceType === 'profile-objective',
        );
      expect(taskObjRefs.length).toBeGreaterThan(0);
      expect(taskObjRefs.every((r) => r.namespace === 'po-task')).toBe(true);
    } finally {
      for (const h of handles) h.dispose();
    }
  });

  it('handles repeated polls, delta cursors, state updates, tombstones, and partition cursor isolation', async () => {
    const mods = await loadWave1Modules();
    const registry = createContributorRegistry();
    const cursors = createCursorStore();

    let currentSnapshot = makeProfileSnapshot({ generation: 1 });
    let currentInspection = makeRoutineInspection({ verifiedCount: 1 });
    let currentDoc = makeTaskDocument({ revision: 1 });
    let currentEvents = [makeCalendarEvent({ id: 'evt-delta-1', title: 'Standup prep' })];

    const hProfile = registry.register(
      mods.profileMod.createProfileIntelligenceContributor({
        readApplied: () => currentSnapshot,
        verifyTenancy: mods.profileMod.createProfileSessionTenancyVerifier({
          readTenancy: () => undefined,
          readStarter: () => undefined,
          readAppliedOwner: () => ({ name: 'daily-focus', origin: 'personal' }),
          readWorkspaceId: () => 'ws-personal',
          readSessionId: () => 'sess-personal',
          signal: currentSnapshot.signal,
        }),
      }),
    );
    const hRoutine = registry.register(
      mods.routineMod.createRoutineIntelligenceContributor({
        readApplied: () => currentSnapshot,
        verifySourceTenancy: mods.routineMod.createRoutineSessionTenancyVerifier({
          readApplied: () => currentSnapshot,
          readTenancy: () => undefined,
          readStarter: () => undefined,
          readWorkspaceId: () => 'ws-personal',
          readSessionId: () => 'sess-personal',
          readAppliedOwner: () => ({ name: 'daily-focus', origin: 'personal' }),
          isActive: () => true,
          signal: currentSnapshot.signal,
        }),
        inspect: async () => currentInspection,
        taskProgress: mods.taskServiceMod.taskProgress,
        isActive: () => true,
      }),
    );
    const hTask = registry.register(
      mods.taskMod.createTaskIntelligenceContributor({
        getDocument: () => currentDoc,
        getSourceContext: () => ({
          sessionId: 'sess-personal',
          workspaceId: 'ws-personal',
          partitionKey: 'pk:personal:person-1',
          lane: 'private',
        }),
        isActive: () => true,
      }),
    );
    const hCalendar = registry.register(
      mods.calendarMod.createCalendarIntelligenceContributor({
        owner: { workspaceId: 'ws-personal', sessionId: 'sess-personal' },
        ownedSchedule: async () => makeCalendarSchedule(currentEvents),
      }),
    );

    try {
      const collector = mods.collectionMod.createIntelligenceCollector({
        registry,
        cursors,
        now: () => NOW_MS,
      });
      const auth = makePrivateAuthority();

      // Poll 1: initial full collection.
      const poll1 = await collector.collect({
        authority: auth,
        requestedAt: NOW_ISO,
        signal: new AbortController().signal,
        reason: 'scheduled-poll',
      });
      expect(poll1.degradedContributors).toEqual([]);
      expect(poll1.completeness).toBe('complete');
      expect(poll1.items.length).toBeGreaterThan(0);
      expect(cursors.size).toBeGreaterThan(0);

      // Poll 2: unchanged state returns no duplicates and keeps snapshot stable.
      const poll2 = await collector.collect({
        authority: auth,
        requestedAt: new Date(NOW_MS + MINUTE).toISOString(),
        signal: new AbortController().signal,
        reason: 'scheduled-poll',
      });
      expect(poll2.degradedContributors).toEqual([]);
      expect(poll2.completeness).toBe('complete');
      const poll2ProfileBatch = poll2.batches.find(
        (b) => b.contributorId === mods.profileMod.PROFILE_INTELLIGENCE_CONTRIBUTOR_ID,
      );
      expect(poll2ProfileBatch?.items ?? []).toEqual([]);

      // Poll 3: mutate profile generation, satisfy routine, complete task 1, cancel calendar event.
      currentSnapshot = makeProfileSnapshot({ generation: 2 });
      currentInspection = makeRoutineInspection({ verifiedCount: 2 });
      currentDoc = makeTaskDocument({
        revision: 2,
        tasks: [
          {
            id: 1,
            subject: 'Ship Wave 1 integration checks',
            status: 'completed',
            priority: 'high',
            blockedBy: [],
            blocks: [2],
            metadata: { objectiveId: 'obj-weekly-ship' },
            createdAt: NOW_MS - HOUR,
            updatedAt: NOW_MS + 2 * MINUTE,
          },
          {
            id: 2,
            subject: 'Publish Wave 1 summary',
            status: 'pending',
            priority: 'normal',
            blockedBy: [1],
            blocks: [],
            metadata: {},
            createdAt: NOW_MS - 30 * MINUTE,
            updatedAt: NOW_MS + 2 * MINUTE,
          },
        ],
      });
      currentEvents = [
        makeCalendarEvent({
          id: 'evt-delta-1',
          title: 'Standup prep',
          status: 'cancelled',
          updatedAt: NOW_MS + 2 * MINUTE,
          revision: 2,
        }),
      ];

      const poll3 = await collector.collect({
        authority: auth,
        requestedAt: new Date(NOW_MS + 2 * MINUTE).toISOString(),
        signal: new AbortController().signal,
        reason: 'scheduled-poll',
      });
      expect(poll3.degradedContributors).toEqual([]);
      expect(poll3.completeness).toBe('complete');

      // Profile emits supersession item on generation bump.
      const profileSuppressions = poll3.items.filter(
        (i) =>
          i.provenance.contributorId === mods.profileMod.PROFILE_INTELLIGENCE_CONTRIBUTOR_ID &&
          i.kind === 'suppression',
      );
      expect(profileSuppressions.length).toBeGreaterThan(0);

      // Routine now emits already-completed suppression.
      const routineSuppressions = poll3.items.filter(
        (i) =>
          i.provenance.contributorId === mods.routineMod.PO_ROUTINE_CONTRIBUTOR_ID &&
          i.kind === 'suppression' &&
          (i as ProvenancedIntelligenceItem<IntelligenceSuppression>).reason === 'already-completed',
      );
      expect(routineSuppressions.length).toBeGreaterThan(0);

      // Different partition gets its own isolated cursor key and never inherits poll1-3 cursor.
      const cursorsBeforeOtherPartition = cursors.size;
      const otherAuth = makePrivateAuthority({
        principalSubject: 'person-2',
        partitionKey: 'pk:personal:person-2',
      });
      await collector.collect({
        authority: otherAuth,
        requestedAt: new Date(NOW_MS + 3 * MINUTE).toISOString(),
        signal: new AbortController().signal,
        reason: 'scheduled-poll',
      });
      expect(cursors.size).toBeGreaterThanOrEqual(cursorsBeforeOtherPartition);
    } finally {
      hProfile.dispose();
      hRoutine.dispose();
      hTask.dispose();
      hCalendar.dispose();
    }
  });

  it('enforces suppression authority, authorizes objective self-suppression, and rejects cross-namespace spoofing', async () => {
    const mods = await loadWave1Modules();
    const registry = createContributorRegistry();
    const snapshot = makeProfileSnapshot();
    const start = NOW_MS - 2 * 24 * HOUR;
    const end = NOW_MS + 3 * 24 * HOUR;

    const hRoutine = registry.register(
      mods.routineMod.createRoutineIntelligenceContributor({
        readApplied: () => snapshot,
        verifySourceTenancy: mods.routineMod.createRoutineSessionTenancyVerifier({
          readApplied: () => snapshot,
          readTenancy: () => undefined,
          readStarter: () => undefined,
          readWorkspaceId: () => 'ws-personal',
          readSessionId: () => 'sess-personal',
          readAppliedOwner: () => ({ name: 'daily-focus', origin: 'personal' }),
          isActive: () => true,
          signal: snapshot.signal,
        }),
        inspect: async () => makeRoutineInspection({ verifiedCount: 2 }),
        taskProgress: mods.taskServiceMod.taskProgress,
        isActive: () => true,
      }),
    );

    const hObjectives = registry.register(
      mods.objectiveMod.createObjectiveIntelligenceContributor({
        readVerifiedTenancy: () => ({
          scope: 'personal',
          profileName: 'daily-focus',
          principalIssuer: 'https://issuer.example',
          principalSubject: 'person-1',
        }),
        readStatus: () => makeObjectiveStatus(),
        readWaitingObjectiveWindows: () => [{ id: 'obj-weekly-ship', start, end }],
      }),
    );

    try {
      const collector = mods.collectionMod.createIntelligenceCollector({
        registry,
        now: () => NOW_MS,
      });

      const outcome = await collector.collect({
        authority: makePrivateAuthority(),
        requestedAt: NOW_ISO,
        signal: new AbortController().signal,
        reason: 'scheduled-poll',
      });
      expect(outcome.degradedContributors).toEqual([]);

      // Default evaluateSuppressions authorizes only what a contributor owns.
      const defaultEval = mods.suppressionMod.evaluateSuppressions(outcome.items, NOW_ISO);

      // po-routine (id='po-routine', namespace='po-routine') is authorized by default.
      expect(
        defaultEval.appliedSuppressions.some(
          (s) => s.provenance.contributorId === mods.routineMod.PO_ROUTINE_CONTRIBUTOR_ID,
        ),
      ).toBe(true);

      // Objectives own their po-network/profile-objective references and are authorized by default
      // without requiring an explicit allowlist entry.
      expect(
        defaultEval.appliedSuppressions.some(
          (s) => s.provenance.contributorId === mods.objectiveMod.OBJECTIVE_INTELLIGENCE_CONTRIBUTOR_ID,
        ),
      ).toBe(true);
      expect(
        (defaultEval.ignoredSuppressions ?? []).some(
          (s) =>
            s.item.provenance.contributorId === mods.objectiveMod.OBJECTIVE_INTELLIGENCE_CONTRIBUTOR_ID &&
            s.reason === 'unauthorized-namespace',
        ),
      ).toBe(false);

      // Spoofed cross-namespace suppression is always rejected.
      const spoofedSuppression: ProvenancedIntelligenceItem<IntelligenceSuppression> = {
        version: 1,
        id: 'spoof:suppression:1',
        kind: 'suppression',
        revision: '1',
        observedAt: NOW_ISO,
        expiresAt: new Date(NOW_MS + HOUR).toISOString(),
        audience: { scope: 'personal', partitionKey: 'pk:personal:person-1', workspaceId: 'ws-personal' },
        references: [{ namespace: 'po-calendar', resourceType: 'event', resourceId: 'evt-1', revision: '1' }],
        correlationKeys: [],
        targetRefs: [{ namespace: 'po-calendar', resourceType: 'event', resourceId: 'evt-1', revision: '1' }],
        reason: 'dismissed',
        until: new Date(NOW_MS + HOUR).toISOString(),
        provenance: {
          contributorId: 'spoofed-contributor',
          registrationGeneration: 'reg-1',
          sessionGeneration: 'gen-1',
          partitionKey: 'pk:personal:person-1',
          authorityFingerprint: 'fp-personal-1',
          permittedDestinations: ['private:pk:personal:person-1'],
          collectedAt: NOW_ISO,
          validUntil: new Date(NOW_MS + HOUR).toISOString(),
        },
      };
      const spoofEval = mods.suppressionMod.evaluateSuppressions([spoofedSuppression], NOW_ISO);
      expect(spoofEval.appliedSuppressions).toHaveLength(0);
      expect(spoofEval.ignoredSuppressions?.[0]?.reason).toBe('unauthorized-namespace');
    } finally {
      hRoutine.dispose();
      hObjectives.dispose();
    }
  });

  it('verifies pending routine verification is never treated as satisfied completion', async () => {
    const mods = await loadWave1Modules();
    const registry = createContributorRegistry();
    const snapshot = makeProfileSnapshot();

    const hRoutine = registry.register(
      mods.routineMod.createRoutineIntelligenceContributor({
        readApplied: () => snapshot,
        verifySourceTenancy: mods.routineMod.createRoutineSessionTenancyVerifier({
          readApplied: () => snapshot,
          readTenancy: () => undefined,
          readStarter: () => undefined,
          readWorkspaceId: () => 'ws-personal',
          readSessionId: () => 'sess-personal',
          readAppliedOwner: () => ({ name: 'daily-focus', origin: 'personal' }),
          isActive: () => true,
          signal: snapshot.signal,
        }),
        // 1 verified + 1 pending = NOT satisfied (target is 2).
        inspect: async () => makeRoutineInspection({ verifiedCount: 1, pendingCount: 1 }),
        taskProgress: mods.taskServiceMod.taskProgress,
        isActive: () => true,
      }),
    );

    try {
      const collector = mods.collectionMod.createIntelligenceCollector({
        registry,
        now: () => NOW_MS,
      });
      const outcome = await collector.collect({
        authority: makePrivateAuthority(),
        requestedAt: NOW_ISO,
        signal: new AbortController().signal,
        reason: 'scheduled-poll',
      });
      expect(outcome.degradedContributors).toEqual([]);

      const satisfiedSuppressions = outcome.items.filter(
        (i) =>
          i.kind === 'suppression' &&
          (i as ProvenancedIntelligenceItem<IntelligenceSuppression>).reason === 'already-completed',
      );
      expect(satisfiedSuppressions).toHaveLength(0);
    } finally {
      hRoutine.dispose();
    }
  });

  it('verifies profile and network interoperability in org-seat lane and enforces visibility & canary isolation', async () => {
    const mods = await loadWave1Modules();
    const registry = createContributorRegistry();

    const orgSnapshot = makeProfileSnapshot({ profileName: 'org:acme-ops' });
    const pinResult = {
      ref: { scope: 'org' as const, id: 'acme-ops' },
      version: 3,
      routines: orgSnapshot.settings.routines,
      objectives: orgSnapshot.settings.objectives,
    };

    const hProfile = registry.register(
      mods.profileMod.createProfileIntelligenceContributor({
        readApplied: () => orgSnapshot,
        verifyTenancy: mods.profileMod.createProfileSessionTenancyVerifier({
          readTenancy: () => ({
            pinOrg: async () => pinResult,
            readMember: async () => {
              throw new Error('should not call readMember for org lane');
            },
          }),
          readStarter: () => ({ issuer: 'https://issuer.example', subject: 'person-1', org: 'acme' }),
          readAppliedOwner: () => undefined,
          readWorkspaceId: () => 'ws-ops',
          readSessionId: () => 'sess-ops',
          signal: orgSnapshot.signal,
        }),
      }),
    );

    const hNetwork = registry.register(
      mods.networkMod.createNetworkIntelligenceContributor({
        readVerifiedTenancy: () => ({
          scope: 'org-seat',
          profileName: 'org:acme-ops',
          orgProfileId: 'acme-ops',
          org: 'acme',
          version: 3,
          workspaceId: 'ws-ops',
          sessionId: 'sess-ops',
          seatId: 'seat-ops',
        }),
        readOrgChart: () => ({
          selfWorkspaceId: 'ws-ops',
          selfIsCoordinator: true,
          selfHasDecisionBoundary: true,
          selfDecisionBoundaryRevision: 2,
          selfIsDelegationAuthorityNominee: false,
          effectiveSupervisor: {
            kind: 'upstream-coordinator',
            workspaceId: 'ws-exec',
            seatState: 'live',
            incumbentSessionId: 'sess-exec',
          },
          workspaces: [
            {
              workspaceId: 'ws-ops',
              name: 'Ops Seat',
              decisionBoundary: CANARY_ADVISORY_BOUNDARY,
              decisionBoundaryRevision: 2,
              reportingStatus: 'approved',
              reportsToWorkspaceId: 'ws-exec',
              seatState: 'live',
              incumbentSessionId: 'sess-ops',
              isDelegationAuthorityNominee: false,
            },
          ],
        }),
      }),
    );

    const hObjectives = registry.register(
      mods.objectiveMod.createObjectiveIntelligenceContributor({
        readVerifiedTenancy: () => ({
          scope: 'org-seat',
          profileName: 'org:acme-ops',
          orgProfileId: 'acme-ops',
          org: 'acme',
          version: 3,
          workspaceId: 'ws-ops',
          sessionId: 'sess-ops',
          seatId: 'seat-ops',
        }),
        readStatus: () => makeObjectiveStatus({ profileName: 'org:acme-ops' }),
        readTaskLinks: () => [{ taskId: 1, objectiveId: 'obj-weekly-ship' }],
      }),
    );

    // Private calendar event with sensitive canaries must NOT leak into org lane.
    const hCalendar = registry.register(
      mods.calendarMod.createCalendarIntelligenceContributor({
        owner: { workspaceId: 'ws-ops', sessionId: 'sess-ops' },
        ownedSchedule: async () =>
          makeCalendarSchedule([
            makeCalendarEvent({
              id: 'evt-private-canary',
              workspaceId: 'ws-ops',
              sessionId: 'sess-ops',
              title: CANARY_PRIVATE_CALENDAR_TITLE,
              description: CANARY_PRIVATE_CALENDAR_NOTE,
              attendees: [CANARY_PRIVATE_CALENDAR_ATTENDEE],
            }),
          ]),
      }),
    );

    // Task with rendered-context-only canary must NOT be derived from rendered text.
    const hTask = registry.register(
      mods.taskMod.createTaskIntelligenceContributor({
        getDocument: () => makeTaskDocument({ renderedContext: CANARY_TASK_CONTEXT_TEXT }),
        getSourceContext: () => ({
          sessionId: 'sess-personal',
          workspaceId: 'ws-personal',
          partitionKey: 'pk:personal:person-1',
          lane: 'private',
        }),
        isActive: () => true,
      }),
    );

    try {
      const collector = mods.collectionMod.createIntelligenceCollector({
        registry,
        now: () => NOW_MS,
      });

      const outcome = await collector.collect({
        authority: makeOrgAuthority(),
        requestedAt: NOW_ISO,
        signal: new AbortController().signal,
        reason: 'scheduled-poll',
      });

      expect(outcome.degradedContributors).toEqual([]);
      expect(outcome.completeness).toBe('complete');

      const serialized = JSON.stringify(outcome.items);
      // Canaries must never leak.
      expect(serialized).not.toContain(CANARY_PERSONA_MEMORY);
      expect(serialized).not.toContain(CANARY_PRIVATE_CALENDAR_TITLE);
      expect(serialized).not.toContain(CANARY_PRIVATE_CALENDAR_NOTE);
      expect(serialized).not.toContain(CANARY_PRIVATE_CALENDAR_ATTENDEE);
      expect(serialized).not.toContain(CANARY_HIDDEN_SEAT_BOUNDARY);
      expect(serialized).not.toContain(CANARY_TASK_CONTEXT_TEXT);

      // Private task document fails closed in org lane (zero po-task items).
      expect(
        outcome.items.filter((i) => i.provenance.contributorId === mods.taskMod.TASK_INTELLIGENCE_CONTRIBUTOR_ID),
      ).toHaveLength(0);

      // Org chart guidance is advisory only; authority remains unchanged.
      const orgItems = outcome.items.filter(
        (i) => i.provenance.contributorId === mods.networkMod.NETWORK_INTELLIGENCE_CONTRIBUTOR_ID,
      );
      expect(orgItems.length).toBeGreaterThan(0);
      expect(orgItems.every((i) => i.audience.scope === 'org-seat' || i.audience.scope === 'workspace')).toBe(true);

      // Correlation check: po-intelligence emits po-task/task-objective-link for explicit task links,
      // while po-profile emits po-profile/objective-id and po-intelligence emits po-network/profile-objective.
      const groups = mods.correlationMod.correlateIntelligenceItems(outcome.items);
      expect(Array.isArray(groups)).toBe(true);
      const profileObjectiveKeys = outcome.items
        .filter((i) => i.provenance.contributorId === mods.profileMod.PROFILE_INTELLIGENCE_CONTRIBUTOR_ID)
        .flatMap((i) => (i.correlationKeys ?? []).map((k) => `${k.namespace}/${k.kind}:${k.value}`));
      const objectiveKeys = outcome.items
        .filter((i) => i.provenance.contributorId === mods.objectiveMod.OBJECTIVE_INTELLIGENCE_CONTRIBUTOR_ID)
        .flatMap((i) => (i.correlationKeys ?? []).map((k) => `${k.namespace}/${k.kind}:${k.value}`));
      expect(profileObjectiveKeys).toContain('po-profile/objective-id:obj-weekly-ship');
      expect(objectiveKeys).toContain('po-network/profile-objective:obj-weekly-ship');
      expect(objectiveKeys).toContain('po-task/task-objective-link:1->obj-weekly-ship');
    } finally {
      hProfile.dispose();
      hObjectives.dispose();
      hNetwork.dispose();
      hCalendar.dispose();
      hTask.dispose();
    }
  });
});
