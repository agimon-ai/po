import { describe, expect, it } from 'vitest';

import {
  evaluateSoakGate,
  evaluateSoakLadder,
  validateDualLaneReport,
  type DualLaneProcessSample,
  type DualLaneRunRecord,
  type DualLaneSoakReport,
} from './dualLaneEvidence';
import { DEFAULT_INJECTED_FAULTS, runDualLaneSoakSmoke } from './dualLaneHarness';

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
const MIB = 1024 * 1024;

function makeSample(overrides: Partial<DualLaneProcessSample> = {}): DualLaneProcessSample {
  return {
    elapsedMs: 0,
    presentationPid: 1001,
    workerPid: 2001,
    workerGeneration: 1,
    presentationRssBytes: 120 * MIB,
    presentationHeapUsedBytes: 50 * MIB,
    presentationActiveResources: 12,
    workerRssBytes: 80 * MIB,
    workerHeapUsedBytes: 30 * MIB,
    workerActiveResources: 8,
    workerEventLoopP99Ms: 1.5,
    fileDescriptors: 20,
    watchers: 10,
    listeners: 10,
    activeSubscriptions: 2,
    ...overrides,
  };
}

function makeSyntheticReport(overrides: {
  durationMs: number;
  stableBaseline?: Partial<DualLaneProcessSample>;
  stableSettled?: Partial<DualLaneProcessSample>;
  stableOverrides?: Partial<DualLaneRunRecord>;
  faultOverrides?: Partial<DualLaneRunRecord>;
  archive?: Partial<DualLaneSoakReport['archive']>;
}): DualLaneSoakReport {
  const baseline = makeSample({ elapsedMs: 0, ...overrides.stableBaseline });
  const settled = makeSample({ elapsedMs: overrides.durationMs, ...overrides.stableSettled });
  const faultBaseline = makeSample({ elapsedMs: 0, workerPid: 3001 });
  const faultSettled = makeSample({ elapsedMs: overrides.durationMs, workerPid: 3002, workerGeneration: 2 });

  return {
    schemaVersion: 1,
    harness: 'phase8_dual_lane_soak',
    capturedAt: '2026-12-20T00:00:00.000Z',
    mode: 'endurance',
    workloadParams: {
      cycles: 100,
      warmupCycles: 10,
      reconnectBurstSize: 6,
      faults: [...DEFAULT_INJECTED_FAULTS],
    },
    archive: {
      rawTelemetryArchived: true,
      workloadParamsRecorded: true,
      restartRecoveryLedgerComplete: true,
      ...overrides.archive,
    },
    limitations: [],
    lanes: {
      stable_worker: {
        lane: 'stable_worker',
        measurementMode: 'isolated_dual_process_loopback_fixture',
        durationMs: overrides.durationMs,
        cycles: 100,
        operations: 110,
        errors: 0,
        unplannedPresentationRestarts: 0,
        workerPidChanges: 0,
        initialWorkerPid: 2001,
        finalWorkerPid: 2001,
        initialPresentationPid: 1001,
        finalPresentationPid: 1001,
        baselineLatencyMs: { count: 10, p50Ms: 2, p95Ms: 5, maxMs: 6 },
        latencyMs: { count: 100, p50Ms: 2, p95Ms: 5.2, maxMs: 7 },
        warmedBaseline: baseline,
        settledSample: settled,
        samples: [baseline, settled],
        audit: {
          budgetOvershoots: 0,
          leakedPermits: 0,
          orphanOwnedChildren: 0,
          credentialFilesRemaining: 0,
        },
        recoveryLedger: [],
        isolatedWorkspaceRemoved: true,
        notes: [],
        ...overrides.stableOverrides,
      },
      fault_and_reload: {
        lane: 'fault_and_reload',
        measurementMode: 'isolated_dual_process_loopback_fixture',
        durationMs: overrides.durationMs,
        cycles: 100,
        operations: 120,
        errors: 0,
        unplannedPresentationRestarts: 0,
        workerPidChanges: 1,
        initialWorkerPid: 3001,
        finalWorkerPid: 3002,
        initialPresentationPid: 1001,
        finalPresentationPid: 1001,
        baselineLatencyMs: { count: 10, p50Ms: 2, p95Ms: 5, maxMs: 6 },
        latencyMs: { count: 100, p50Ms: 2.2, p95Ms: 5.5, maxMs: 8 },
        warmedBaseline: faultBaseline,
        settledSample: faultSettled,
        samples: [faultBaseline, faultSettled],
        audit: {
          budgetOvershoots: 0,
          leakedPermits: 0,
          orphanOwnedChildren: 0,
          credentialFilesRemaining: 0,
        },
        recoveryLedger: DEFAULT_INJECTED_FAULTS.map((faultKind) => ({
          faultKind,
          injectedAtElapsedMs: 1000,
          recoveryMs: 25,
          recovered: true,
          presentationAvailable: true,
          workerGenerationBefore: 1,
          workerGenerationAfter: 2,
          withinBudget: true,
        })),
        isolatedWorkspaceRemoved: true,
        notes: [],
        ...overrides.faultOverrides,
      },
    },
  };
}

describe('Phase 8 dual-lane soak harness (short synthetic smoke)', () => {
  it('runs stable-worker and fault-and-reload lanes cleanly without claiming long gates', async () => {
    const report = await runDualLaneSoakSmoke({
      cycles: 3,
      warmupCycles: 2,
      reconnectBurstSize: 4,
    });

    const ladder = evaluateSoakLadder(report);
    expect(ladder.valid).toBe(true);
    expect(ladder.validationErrors).toEqual([]);
    expect(ladder.multiMonthCertified).toBe(false);

    const smoke = ladder.gates.find((entry) => entry.gate === 'smoke');
    expect(smoke?.failures).toEqual([]);
    expect(smoke?.status).toBe('pass');

    for (const gateId of [
      'ci_stress',
      'nightly_soak',
      'release_candidate',
      'extended_canary_7d',
      'extended_canary_30d',
      'multi_month_certification',
    ] as const) {
      const gate = ladder.gates.find((entry) => entry.gate === gateId);
      expect(gate?.status).toBe('insufficient_duration');
    }

    const stable = report.lanes.stable_worker;
    expect(stable.workerPidChanges).toBe(0);
    expect(stable.initialWorkerPid).toBe(stable.finalWorkerPid);
    expect(stable.initialWorkerPid).not.toBe(stable.initialPresentationPid);
    expect(stable.settledSample.workerGeneration).toBe(1);
    expect(stable.isolatedWorkspaceRemoved).toBe(true);
    expect(stable.audit).toEqual({
      budgetOvershoots: 0,
      leakedPermits: 0,
      orphanOwnedChildren: 0,
      credentialFilesRemaining: 0,
    });

    const fault = report.lanes.fault_and_reload;
    expect(fault.workerPidChanges).toBeGreaterThanOrEqual(1);
    expect(fault.initialPresentationPid).toBe(fault.finalPresentationPid);
    expect(fault.unplannedPresentationRestarts).toBe(0);
    expect(fault.recoveryLedger.map((entry) => entry.faultKind)).toEqual([...DEFAULT_INJECTED_FAULTS]);
    expect(fault.recoveryLedger.every((entry) => entry.recovered && entry.presentationAvailable)).toBe(true);
    expect(fault.isolatedWorkspaceRemoved).toBe(true);
    expect(fault.audit).toEqual({
      budgetOvershoots: 0,
      leakedPermits: 0,
      orphanOwnedChildren: 0,
      credentialFilesRemaining: 0,
    });
  }, 30_000);
});

describe('Phase 8 dual-lane soak evidence evaluator', () => {
  it('fails CI stress on budget overshoots, leaked permits, orphan children, or leftover credential files', () => {
    const report = makeSyntheticReport({
      durationMs: 30 * 60_000,
      stableOverrides: {
        audit: {
          budgetOvershoots: 1,
          leakedPermits: 2,
          orphanOwnedChildren: 1,
          credentialFilesRemaining: 3,
        },
      },
    });
    const gate = evaluateSoakGate(report, 'ci_stress');
    expect(gate.status).toBe('fail');
    expect(gate.failures).toEqual(
      expect.arrayContaining([
        'stable_worker: budgetOvershoots=1',
        'stable_worker: leakedPermits=2',
        'stable_worker: orphanOwnedChildren=1',
        'stable_worker: credentialFilesRemaining=3',
      ]),
    );
  });

  it('enforces nightly soak handle settle tolerance (5% or 5 handles)', () => {
    const within = makeSyntheticReport({
      durationMs: 24 * HOUR_MS,
      stableBaseline: { watchers: 10 },
      stableSettled: { watchers: 15 },
    });
    expect(evaluateSoakGate(within, 'nightly_soak').status).toBe('pass');

    const exceeded = makeSyntheticReport({
      durationMs: 24 * HOUR_MS,
      stableBaseline: { watchers: 10 },
      stableSettled: { watchers: 16 },
    });
    const gate = evaluateSoakGate(exceeded, 'nightly_soak');
    expect(gate.status).toBe('fail');
    expect(gate.failures.some((line) => line.includes('watchers grew from 10 to 16'))).toBe(true);
  });

  it('evaluates release candidate heap trend, window growth warning, RSS cap, P95 latency, and restart check', () => {
    const healthy = makeSyntheticReport({ durationMs: 72 * HOUR_MS });
    expect(evaluateSoakGate(healthy, 'release_candidate').status).toBe('pass');

    const watchWindow = makeSyntheticReport({
      durationMs: 72 * HOUR_MS,
      stableBaseline: { workerHeapUsedBytes: 30 * MIB },
      stableSettled: { workerHeapUsedBytes: 32 * MIB },
      stableOverrides: {
        latencyMs: { count: 100, p50Ms: 2.4, p95Ms: 5.8, maxMs: 8 },
      },
    });
    const watchGate = evaluateSoakGate(watchWindow, 'release_candidate');
    expect(watchGate.status).toBe('investigate');
    expect(watchGate.warnings.length).toBeGreaterThanOrEqual(2);

    const badRc = makeSyntheticReport({
      durationMs: 72 * HOUR_MS,
      stableBaseline: { workerHeapUsedBytes: 30 * MIB, workerRssBytes: 80 * MIB },
      stableSettled: { workerHeapUsedBytes: 40 * MIB, workerRssBytes: 100 * MIB },
      stableOverrides: {
        unplannedPresentationRestarts: 1,
        latencyMs: { count: 100, p50Ms: 4, p95Ms: 7, maxMs: 9 },
      },
    });
    const badGate = evaluateSoakGate(badRc, 'release_candidate');
    expect(badGate.status).toBe('fail');
    expect(badGate.failures.length).toBeGreaterThanOrEqual(4);
  });

  it('rejects synthetic time, partial fault ledgers and inflated durations', () => {
    const report = makeSyntheticReport({ durationMs: 90 * DAY_MS });
    expect(evaluateSoakLadder({ ...report, mode: 'synthetic_smoke' }).multiMonthCertified).toBe(false);
    const partial = report.lanes.fault_and_reload.recoveryLedger.slice(0, 1);
    const incomplete = makeSyntheticReport({ durationMs: 90 * DAY_MS, faultOverrides: { recoveryLedger: partial } });
    expect(evaluateSoakLadder(incomplete).multiMonthCertified).toBe(false);
    const inflated = makeSyntheticReport({ durationMs: 90 * DAY_MS, stableSettled: { elapsedMs: 100 } });
    expect(evaluateSoakLadder(inflated).multiMonthCertified).toBe(false);
  });

  it('certifies multi-month only at 90 days with complete archive metadata', () => {
    const shortArchive = makeSyntheticReport({ durationMs: 89 * DAY_MS });
    const shortLadder = evaluateSoakLadder(shortArchive);
    expect(shortLadder.multiMonthCertified).toBe(false);
    expect(shortLadder.gates.find((g) => g.gate === 'multi_month_certification')?.status).toBe('insufficient_duration');

    const missingArchive = makeSyntheticReport({
      durationMs: 90 * DAY_MS,
      archive: { rawTelemetryArchived: false },
    });
    const missingLadder = evaluateSoakLadder(missingArchive);
    expect(missingLadder.multiMonthCertified).toBe(false);
    expect(missingLadder.gates.find((g) => g.gate === 'multi_month_certification')?.status).toBe('fail');

    const complete = makeSyntheticReport({ durationMs: 90 * DAY_MS });
    const completeLadder = evaluateSoakLadder(complete);
    expect(completeLadder.multiMonthCertified).toBe(true);
    expect(completeLadder.gates.find((g) => g.gate === 'multi_month_certification')?.status).toBe('pass');
  });

  it('rejects prohibited PII keys during report validation', () => {
    const polluted = makeSyntheticReport({ durationMs: 1000 }) as unknown as Record<string, unknown>;
    polluted.token = 'must-never-appear';
    const errors = validateDualLaneReport(polluted as unknown as DualLaneSoakReport);
    expect(errors.some((line) => line.includes('prohibited PII keys'))).toBe(true);
  });

  it('rejects single-process spoofed reports, non-monotonic samples, and invalid recoveryMs', () => {
    const spoofed = makeSyntheticReport({
      durationMs: 90 * DAY_MS,
      stableOverrides: { initialWorkerPid: 1001, finalWorkerPid: 1001 },
    });
    expect(validateDualLaneReport(spoofed).some((line) => line.includes('PIDs must be distinct'))).toBe(true);
    expect(evaluateSoakLadder(spoofed).multiMonthCertified).toBe(false);

    const nonMonotonic = makeSyntheticReport({
      durationMs: 1000,
      stableOverrides: {
        samples: [makeSample({ elapsedMs: 500 }), makeSample({ elapsedMs: 250 })],
      },
    });
    expect(validateDualLaneReport(nonMonotonic).some((line) => line.includes('not monotonic'))).toBe(true);

    const badRecovery = makeSyntheticReport({
      durationMs: 1000,
      faultOverrides: {
        recoveryLedger: [
          {
            faultKind: 'worker_hang',
            injectedAtElapsedMs: 10,
            recoveryMs: -5,
            recovered: true,
            presentationAvailable: true,
            workerGenerationBefore: 1,
            workerGenerationAfter: 1,
            withinBudget: true,
          },
        ],
      },
    });
    expect(validateDualLaneReport(badRecovery).some((line) => line.includes('invalid recoveryMs'))).toBe(true);
    expect(evaluateSoakGate(badRecovery, 'smoke').status).toBe('fail');
  });

  it('fails when package_reload does not replace worker PID/generation or presentation PID drifts', () => {
    const noReload = makeSyntheticReport({
      durationMs: 30 * 60_000,
      faultOverrides: {
        workerPidChanges: 0,
        finalWorkerPid: 3001,
        settledSample: makeSample({ elapsedMs: 30 * 60_000, workerPid: 3001, workerGeneration: 1 }),
      },
    });
    const reloadGate = evaluateSoakGate(noReload, 'ci_stress');
    expect(reloadGate.status).toBe('fail');
    expect(reloadGate.failures.some((line) => line.includes('package_reload did not replace'))).toBe(true);

    const driftedPresentation = makeSyntheticReport({
      durationMs: 30 * 60_000,
      faultOverrides: { finalPresentationPid: 9999 },
    });
    const driftGate = evaluateSoakGate(driftedPresentation, 'ci_stress');
    expect(driftGate.status).toBe('fail');
    expect(driftGate.failures.some((line) => line.includes('presentation PID changed unexpectedly'))).toBe(true);
  });
});
