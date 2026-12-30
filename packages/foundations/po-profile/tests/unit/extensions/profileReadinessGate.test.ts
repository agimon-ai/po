import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { PoHeadlessExecutionContext, PoHeadlessHook } from '@agimon-ai/po-core/headless';
import { PO_SESSION_LIFECYCLE_CONTRACT, type PoSessionLifecycle } from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, describe, expect, it, vi } from 'vitest';

import sessionStart from '../../../src/extensions/workspaces/sessions/(backend)/hook/sessionStart.server';
import { PROFILE_INITIAL_OUTCOME_CONTRACT } from '../../../src/services/profileResolution';
import type { InitialProfileOutcome } from '../../../src/services/profileResolution/type';
import { buildSessionContribution, mountSessionRoot, testHost, TestScope } from '../../support/routeHarness';

type GateFn = (signal: AbortSignal) => void | Promise<void>;

function createFakeLifecycle(): {
  readonly lifecycle: PoSessionLifecycle;
  readonly gates: Map<string, GateFn>;
} {
  const gates = new Map<string, GateFn>();
  const lifecycle: PoSessionLifecycle = {
    snapshot: () => undefined,
    subscribe: () => () => undefined,
    registerGate(id, ready) {
      if (gates.has(id)) throw new Error(`Session startup gate '${id}' is already registered.`);
      gates.set(id, ready);
      return () => {
        if (gates.get(id) === ready) gates.delete(id);
      };
    },
  };
  return { lifecycle, gates };
}

function requiredOutcome(profileId = 'work'): InitialProfileOutcome {
  return {
    required: true,
    intent: { kind: 'named', name: profileId },
    resolvedProfile: profileId,
  };
}

function executionContext(repoRoot: string, profileId = 'work'): PoHeadlessExecutionContext {
  return {
    cwd: repoRoot,
    repoRoot,
    sessionId: 'readiness-gate-test',
    environment: { HOME: repoRoot },
    client: { notify: vi.fn(), request: vi.fn(), setStatus: vi.fn() },
    session: {
      entries: () => [],
      entriesNewestFirst: async function* () {
        yield* [];
      },
      appendCustomEntry: vi.fn(),
      prompt: vi.fn(),
      abort: vi.fn(),
      compact: vi.fn(),
      activity: vi.fn(async () => ({ hasPendingMessages: false, isIdle: true })),
    },
    selection: {
      preset: 'copilot',
      activeLayers: [],
      domains: [],
      state: {},
      profile: profileId,
    },
    signal: new AbortController().signal,
  } as unknown as PoHeadlessExecutionContext;
}

const roots: string[] = [];

afterEach(async () => {
  for (const dir of roots.splice(0)) await fs.rm(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

async function mountWithLifecycle(initialLifecycle: PoSessionLifecycle) {
  const repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'po-profile-readiness-'));
  roots.push(repoRoot);
  const scope = new TestScope('session');
  scope.provide(PROFILE_INITIAL_OUTCOME_CONTRACT, requiredOutcome('work'));
  scope.provide(PO_SESSION_LIFECYCLE_CONTRACT, initialLifecycle);
  const agent = {
    context: {
      environment: { HOME: repoRoot },
      repoRoot,
      sessionId: 'readiness-gate-test',
      selection: { state: {}, profile: 'work' },
    },
    registerInitialSelectionResolver: () => () => undefined,
    subscribeSelection: () => () => undefined,
  };
  const mounted = await mountSessionRoot({
    agent,
    host: testHost('session', { homeDirectory: repoRoot }),
    scope,
    fs: createNodePlatform().env(repoRoot),
  });
  const hook = await buildSessionContribution<
    Omit<PoHeadlessHook<'session_start'>, 'event'> & { event?: 'session_start' }
  >(sessionStart, mounted.value);
  return { repoRoot, scope, mounted, hook };
}

describe('po/profile-readiness startup gate', () => {
  it('replaces the root follow gate cleanly when sessionStart runs and on repeated invocation', async () => {
    const first = createFakeLifecycle();
    const { repoRoot, mounted, hook } = await mountWithLifecycle(first.lifecycle);
    try {
      expect(first.gates.has('po/profile-readiness')).toBe(true);
      const rootGate = first.gates.get('po/profile-readiness');

      await hook.handle({}, executionContext(repoRoot));
      expect(first.gates.has('po/profile-readiness')).toBe(true);
      const hookGate = first.gates.get('po/profile-readiness');
      expect(hookGate).not.toBe(rootGate);

      // Re-running sessionStart on the same lifecycle replaces its own gate cleanly.
      await hook.handle({}, executionContext(repoRoot));
      expect(first.gates.has('po/profile-readiness')).toBe(true);
      expect(first.gates.get('po/profile-readiness')).not.toBe(hookGate);
    } finally {
      await mounted.dispose();
    }
    expect(first.gates.has('po/profile-readiness')).toBe(false);
  });

  it('disposes the replaced gate and registers on the new lifecycle when PO_SESSION_LIFECYCLE_CONTRACT is rebound', async () => {
    const first = createFakeLifecycle();
    const second = createFakeLifecycle();
    const { repoRoot, scope, mounted, hook } = await mountWithLifecycle(first.lifecycle);
    try {
      await hook.handle({}, executionContext(repoRoot));
      expect(first.gates.has('po/profile-readiness')).toBe(true);

      // Reactivation / rebind swaps the lifecycle contract to a fresh attempt view.
      scope.provide(PO_SESSION_LIFECYCLE_CONTRACT, second.lifecycle);
      expect(first.gates.has('po/profile-readiness')).toBe(false);
      expect(second.gates.has('po/profile-readiness')).toBe(true);

      // sessionStart on the new lifecycle also replaces cleanly.
      await hook.handle({}, executionContext(repoRoot));
      expect(second.gates.has('po/profile-readiness')).toBe(true);
    } finally {
      await mounted.dispose();
    }
    expect(second.gates.has('po/profile-readiness')).toBe(false);
  });

  it('still rejects when an independent owner already holds po/profile-readiness', async () => {
    const first = createFakeLifecycle();
    const { repoRoot, mounted, hook } = await mountWithLifecycle(first.lifecycle);
    try {
      // Simulate an independent owner holding the gate directly in the lifecycle map.
      const independentGate: GateFn = vi.fn();
      first.gates.clear();
      first.lifecycle.registerGate('po/profile-readiness', independentGate);

      await expect(hook.handle({}, executionContext(repoRoot))).rejects.toThrow(
        "Session startup gate 'po/profile-readiness' is already registered.",
      );
      expect(first.gates.get('po/profile-readiness')).toBe(independentGate);
    } finally {
      await mounted.dispose();
    }
  });
});
