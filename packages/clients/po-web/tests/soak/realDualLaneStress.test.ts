import { describe, expect, it } from 'vitest';

import { DEFAULT_REAL_STRESS_FAULTS, runRealDualLaneStress, type RealStressFaultKind } from './realDualLaneStress';

function parsePositiveIntEnv(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(Math.max(parsed, min), max);
}

function parseFaultsEnv(name: string): RealStressFaultKind[] {
  const raw = process.env[name]?.trim();
  if (!raw) return [...DEFAULT_REAL_STRESS_FAULTS];
  const allowed = new Set<string>(DEFAULT_REAL_STRESS_FAULTS);
  const selected = raw
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry): entry is RealStressFaultKind => allowed.has(entry));
  return selected.length > 0 ? selected : [...DEFAULT_REAL_STRESS_FAULTS];
}

const targetDurationMs = parsePositiveIntEnv('PO_WEB_STRESS_DURATION_MS', 6_000, 2_000, 48 * 60 * 60_000);
const testTimeoutMs = Math.max(60_000, targetDurationMs + 180_000);

describe('real dual-lane local stress runner', () => {
  it.runIf(process.env.PO_WEB_REAL_DUAL_LANE_STRESS === '1')(
    'runs timed dual-lane stress with disposable Chromium, real Po Web presentation, stable listener across worker replacement, real counters, and cleanup',
    async ({ annotate }) => {
      const sampleIntervalMs = parsePositiveIntEnv('PO_WEB_STRESS_SAMPLE_INTERVAL_MS', 10_000, 500, 300_000);
      const faultIntervalMs = parsePositiveIntEnv('PO_WEB_STRESS_FAULT_INTERVAL_MS', 30_000, 500, 600_000);
      const outputPath = process.env.PO_WEB_STRESS_OUTPUT_PATH || undefined;
      const faults = parseFaultsEnv('PO_WEB_STRESS_FAULTS');

      const report = await runRealDualLaneStress({
        durationMs: targetDurationMs,
        sampleIntervalMs,
        faultIntervalMs,
        faults,
        outputPath,
      });

      // Distinct from fixture evidence
      expect(report.harness).toBe('phase8_real_dual_lane_stress');
      expect(report.evidenceKind).toBe('real_local_stress');
      expect(report.measurementMode).toBe('real_dual_lane_local_stress');
      expect(report.fixtureEvidence).toBe(false);
      expect(report.evidenceScope.isFixtureEvidence).toBe(false);
      expect(report.evidenceScope.multiMonthCertified).toBe(false);
      expect(report.piiKeysClean).toBe(true);

      const stable = report.lanes.stable_worker;
      expect(stable.initialPresentationPid).toBe(stable.finalPresentationPid);
      expect(stable.initialWorkerPid).not.toBe(stable.initialPresentationPid);
      expect(stable.initialWorkerPid).toBe(stable.finalWorkerPid);
      expect(stable.workerPidChanges).toBe(0);
      expect(stable.listenerUrlChanges).toBe(0);
      expect(stable.initialListenerUrl).toBe(stable.finalListenerUrl);
      expect(stable.warmedBaseline.browserProcessCount).toBeGreaterThan(0);
      expect(stable.warmedBaseline.browserSummedRssBytes).toBeGreaterThan(0);
      expect(stable.errors).toBe(0);
      expect(stable.cleanup.browserClosed).toBe(true);
      expect(stable.cleanup.orphanWorkerPids).toEqual([]);
      expect(stable.cleanup.credentialFilesRemaining).toBe(0);
      expect(stable.cleanup.scratchDirRemoved).toBe(true);
      expect(stable.cleanup.leakedContexts).toBe(0);

      const fault = report.lanes.fault_and_reload;
      for (const lane of [stable, fault]) {
        expect(lane.workloadDurationMs).toBeGreaterThanOrEqual(lane.targetDurationMs);
        expect(lane.cleanup.budgetOvershoots).toBe(0);
      }
      const shortest = Math.min(stable.workloadDurationMs, fault.workloadDurationMs);
      expect(report.evidenceScope.durationMeetsCiStress30m).toBe(shortest >= 30 * 60_000);
      expect(report.evidenceScope.durationMeetsNightly24h).toBe(shortest >= 24 * 60 * 60_000);
      expect(fault.initialPresentationPid).toBe(fault.finalPresentationPid);
      expect(fault.initialListenerUrl).toBe(fault.finalListenerUrl);
      expect(fault.listenerUrlChanges).toBe(0);
      expect(fault.unplannedPresentationRestarts).toBe(0);
      if (faults.includes('worker_replace')) {
        expect(fault.workerPidChanges).toBeGreaterThanOrEqual(1);
        expect(fault.finalWorkerPid).not.toBe(fault.initialWorkerPid);
        expect(fault.finalWorkerGeneration).toBeGreaterThan(fault.initialWorkerGeneration);
        const replaceEntry = fault.recoveryLedger.find((entry) => entry.faultKind === 'worker_replace');
        expect(replaceEntry?.recovered).toBe(true);
        expect(replaceEntry?.listenerStable).toBe(true);
      }
      expect(fault.errors).toBe(0);
      expect(fault.cleanup.browserClosed).toBe(true);
      expect(fault.cleanup.orphanWorkerPids).toEqual([]);
      expect(fault.cleanup.credentialFilesRemaining).toBe(0);
      expect(fault.cleanup.scratchDirRemoved).toBe(true);
      expect(fault.cleanup.leakedContexts).toBe(0);
      expect(fault.cleanup.budgetOvershoots).toBe(0);

      await annotate(
        JSON.stringify({
          event: 'real_dual_lane_stress_summary',
          totalDurationMs: Math.round(report.totalDurationMs),
          evidenceKind: report.evidenceKind,
          measurementMode: report.measurementMode,
          durationMeetsCiStress30m: report.evidenceScope.durationMeetsCiStress30m,
          outputPath: report.outputPath,
          stable: {
            durationMs: Math.round(stable.durationMs),
            cycles: stable.cycles,
            operations: stable.operations,
            workerPid: stable.finalWorkerPid,
            listenerUrlChanges: stable.listenerUrlChanges,
            browserRssBytes: stable.settledSample.browserSummedRssBytes,
            browserFds: stable.settledSample.browserFileDescriptors,
            workerRssBytes: stable.settledSample.workerRssBytes,
            workerFds: stable.settledSample.workerFileDescriptors,
            presentationRssBytes: stable.settledSample.presentationRssBytes,
            presentationFds: stable.settledSample.presentationFileDescriptors,
            orphans: stable.cleanup.orphanWorkerPids.length,
            scratchDirRemoved: stable.cleanup.scratchDirRemoved,
          },
          fault: {
            durationMs: Math.round(fault.durationMs),
            cycles: fault.cycles,
            operations: fault.operations,
            workerPidBefore: fault.initialWorkerPid,
            workerPidAfter: fault.finalWorkerPid,
            workerGenBefore: fault.initialWorkerGeneration,
            workerGenAfter: fault.finalWorkerGeneration,
            workerPidChanges: fault.workerPidChanges,
            listenerUrlChanges: fault.listenerUrlChanges,
            recoveries: fault.recoveryLedger.length,
            failedRecoveries: fault.recoveryLedger.filter((entry) => !entry.recovered).length,
            orphans: fault.cleanup.orphanWorkerPids.length,
            scratchDirRemoved: fault.cleanup.scratchDirRemoved,
          },
        }),
      );
    },
    testTimeoutMs,
  );
});
