import { findProhibitedPiiKeys } from './workloadTelemetry';

export type SoakLaneId = 'stable_worker' | 'fault_and_reload';

export type SoakGateId =
  | 'smoke'
  | 'ci_stress'
  | 'nightly_soak'
  | 'release_candidate'
  | 'extended_canary_7d'
  | 'extended_canary_30d'
  | 'multi_month_certification';

export type SoakGateStatus = 'pass' | 'fail' | 'investigate' | 'insufficient_duration';

export type InjectedFaultKind = 'package_reload' | 'worker_hang' | 'slow_reader' | 'disk_stall' | 'reconnect_wave';

export interface DualLaneProcessSample {
  elapsedMs: number;
  presentationPid: number;
  workerPid: number;
  workerGeneration: number;
  presentationRssBytes: number;
  presentationHeapUsedBytes: number;
  presentationActiveResources: number;
  workerRssBytes: number;
  workerHeapUsedBytes: number;
  workerActiveResources: number;
  workerEventLoopP99Ms: number;
  fileDescriptors: number;
  watchers: number;
  listeners: number;
  activeSubscriptions: number;
}

export interface ResourceBudgetAudit {
  budgetOvershoots: number;
  leakedPermits: number;
  orphanOwnedChildren: number;
  credentialFilesRemaining: number;
}

export interface RecoveryLedgerEntry {
  faultKind: InjectedFaultKind;
  injectedAtElapsedMs: number;
  recoveryMs: number;
  recovered: boolean;
  presentationAvailable: boolean;
  workerGenerationBefore: number;
  workerGenerationAfter: number;
  withinBudget: boolean;
}

export interface DualLaneLatencySummary {
  count: number;
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
}

export interface DualLaneRunRecord {
  lane: SoakLaneId;
  measurementMode: 'isolated_dual_process_loopback_fixture';
  durationMs: number;
  cycles: number;
  operations: number;
  errors: number;
  unplannedPresentationRestarts: number;
  workerPidChanges: number;
  initialWorkerPid: number;
  finalWorkerPid: number;
  initialPresentationPid: number;
  finalPresentationPid: number;
  baselineLatencyMs: DualLaneLatencySummary;
  latencyMs: DualLaneLatencySummary;
  warmedBaseline: DualLaneProcessSample;
  settledSample: DualLaneProcessSample;
  samples: DualLaneProcessSample[];
  audit: ResourceBudgetAudit;
  recoveryLedger: RecoveryLedgerEntry[];
  isolatedWorkspaceRemoved: boolean;
  notes: string[];
}

export interface DualLaneArchiveMetadata {
  rawTelemetryArchived: boolean;
  workloadParamsRecorded: boolean;
  restartRecoveryLedgerComplete: boolean;
}

export interface DualLaneSoakReport {
  schemaVersion: 1;
  harness: 'phase8_dual_lane_soak';
  capturedAt: string;
  mode: 'synthetic_smoke' | 'endurance';
  workloadParams: {
    cycles: number;
    warmupCycles: number;
    reconnectBurstSize: number;
    faults: InjectedFaultKind[];
  };
  archive: DualLaneArchiveMetadata;
  limitations: string[];
  lanes: Record<SoakLaneId, DualLaneRunRecord>;
}

export interface SoakGateSpec {
  id: SoakGateId;
  label: string;
  minDurationMs: number;
  requireZeroBudgetBreaches: boolean;
  requireHandleSettleWithinTolerance: boolean;
  requireZeroUnplannedPresentationRestarts: boolean;
  maxHeapTrendMiBPerDay: number | null;
  investigateWindowGrowthPct: number | null;
  maxIdleRssGrowthPct: number | null;
  warnP95LatencyGrowthPct: number | null;
  maxP95LatencyGrowthPct: number | null;
  requireRawArchiveForCertification: boolean;
}

export interface SoakGateEvaluation {
  gate: SoakGateId;
  label: string;
  status: SoakGateStatus;
  durationMs: number;
  requiredDurationMs: number;
  failures: string[];
  warnings: string[];
  metrics: {
    stableWorkerHeapTrendMiBPerDay: number;
    stableWorkerHeapWindowGrowthPct: number;
    stableWorkerIdleRssGrowthPct: number;
    presentationHeapTrendMiBPerDay: number;
    presentationHeapWindowGrowthPct: number;
    presentationIdleRssGrowthPct: number;
    stableWorkerP95LatencyGrowthPct: number;
    faultRecoveryCount: number;
    faultRecoveryFailures: number;
  };
}

export interface SoakLadderEvaluation {
  valid: boolean;
  validationErrors: string[];
  multiMonthCertified: boolean;
  gates: SoakGateEvaluation[];
}

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const MIB = 1024 * 1024;

export const SOAK_GATE_SPECS: readonly SoakGateSpec[] = [
  {
    id: 'smoke',
    label: 'Synthetic smoke',
    minDurationMs: 0,
    requireZeroBudgetBreaches: true,
    requireHandleSettleWithinTolerance: true,
    requireZeroUnplannedPresentationRestarts: true,
    maxHeapTrendMiBPerDay: null,
    investigateWindowGrowthPct: null,
    maxIdleRssGrowthPct: null,
    warnP95LatencyGrowthPct: null,
    maxP95LatencyGrowthPct: null,
    requireRawArchiveForCertification: false,
  },
  {
    id: 'ci_stress',
    label: 'CI stress (30 min)',
    minDurationMs: 30 * MINUTE_MS,
    requireZeroBudgetBreaches: true,
    requireHandleSettleWithinTolerance: false,
    requireZeroUnplannedPresentationRestarts: true,
    maxHeapTrendMiBPerDay: null,
    investigateWindowGrowthPct: null,
    maxIdleRssGrowthPct: null,
    warnP95LatencyGrowthPct: null,
    maxP95LatencyGrowthPct: null,
    requireRawArchiveForCertification: false,
  },
  {
    id: 'nightly_soak',
    label: 'Nightly soak (24 hours)',
    minDurationMs: 24 * HOUR_MS,
    requireZeroBudgetBreaches: true,
    requireHandleSettleWithinTolerance: true,
    requireZeroUnplannedPresentationRestarts: true,
    maxHeapTrendMiBPerDay: null,
    investigateWindowGrowthPct: null,
    maxIdleRssGrowthPct: null,
    warnP95LatencyGrowthPct: null,
    maxP95LatencyGrowthPct: null,
    requireRawArchiveForCertification: false,
  },
  {
    id: 'release_candidate',
    label: 'Release candidate (72 hours)',
    minDurationMs: 72 * HOUR_MS,
    requireZeroBudgetBreaches: true,
    requireHandleSettleWithinTolerance: true,
    requireZeroUnplannedPresentationRestarts: true,
    maxHeapTrendMiBPerDay: 1,
    investigateWindowGrowthPct: 5,
    maxIdleRssGrowthPct: 15,
    warnP95LatencyGrowthPct: 10,
    maxP95LatencyGrowthPct: 20,
    requireRawArchiveForCertification: false,
  },
  {
    id: 'extended_canary_7d',
    label: 'Extended canary (7 days)',
    minDurationMs: 7 * DAY_MS,
    requireZeroBudgetBreaches: true,
    requireHandleSettleWithinTolerance: true,
    requireZeroUnplannedPresentationRestarts: true,
    maxHeapTrendMiBPerDay: 1,
    investigateWindowGrowthPct: 5,
    maxIdleRssGrowthPct: 15,
    warnP95LatencyGrowthPct: 10,
    maxP95LatencyGrowthPct: 20,
    requireRawArchiveForCertification: false,
  },
  {
    id: 'extended_canary_30d',
    label: 'Extended canary (30 days)',
    minDurationMs: 30 * DAY_MS,
    requireZeroBudgetBreaches: true,
    requireHandleSettleWithinTolerance: true,
    requireZeroUnplannedPresentationRestarts: true,
    maxHeapTrendMiBPerDay: 1,
    investigateWindowGrowthPct: 5,
    maxIdleRssGrowthPct: 15,
    warnP95LatencyGrowthPct: 10,
    maxP95LatencyGrowthPct: 20,
    requireRawArchiveForCertification: false,
  },
  {
    id: 'multi_month_certification',
    label: 'Multi-month certification (90 days)',
    minDurationMs: 90 * DAY_MS,
    requireZeroBudgetBreaches: true,
    requireHandleSettleWithinTolerance: true,
    requireZeroUnplannedPresentationRestarts: true,
    maxHeapTrendMiBPerDay: 1,
    investigateWindowGrowthPct: 5,
    maxIdleRssGrowthPct: 15,
    warnP95LatencyGrowthPct: 10,
    maxP95LatencyGrowthPct: 20,
    requireRawArchiveForCertification: true,
  },
];

export function computePercentGrowth(baseline: number, current: number): number {
  if (!Number.isFinite(baseline) || !Number.isFinite(current)) return 0;
  if (baseline <= 0) return current > 0 ? 100 : 0;
  return ((current - baseline) / baseline) * 100;
}

export function computeHeapTrendMiBPerDay(
  samples: readonly DualLaneProcessSample[],
  selector: (sample: DualLaneProcessSample) => number,
): number {
  if (samples.length < 2) return 0;
  const firstElapsed = samples[0].elapsedMs;
  const xs = samples.map((sample) => (sample.elapsedMs - firstElapsed) / DAY_MS);
  const ys = samples.map((sample) => selector(sample) / MIB);
  const n = xs.length;
  const meanX = xs.reduce((sum, x) => sum + x, 0) / n;
  const meanY = ys.reduce((sum, y) => sum + y, 0) / n;
  let numerator = 0;
  let denominator = 0;
  for (let i = 0; i < n; i += 1) {
    const dx = xs[i] - meanX;
    numerator += dx * (ys[i] - meanY);
    denominator += dx * dx;
  }
  if (denominator === 0) return 0;
  return numerator / denominator;
}

function withinHandleTolerance(baseline: number, settled: number): boolean {
  const allowedDelta = Math.max(baseline * 0.05, 5);
  return settled - baseline <= allowedDelta;
}

function checkAudit(lane: SoakLaneId, audit: ResourceBudgetAudit, failures: string[]): void {
  if (audit.budgetOvershoots > 0) failures.push(`${lane}: budgetOvershoots=${audit.budgetOvershoots}`);
  if (audit.leakedPermits > 0) failures.push(`${lane}: leakedPermits=${audit.leakedPermits}`);
  if (audit.orphanOwnedChildren > 0) failures.push(`${lane}: orphanOwnedChildren=${audit.orphanOwnedChildren}`);
  if (audit.credentialFilesRemaining > 0) {
    failures.push(`${lane}: credentialFilesRemaining=${audit.credentialFilesRemaining}`);
  }
}

function checkHandleSettle(
  lane: SoakLaneId,
  baseline: DualLaneProcessSample,
  settled: DualLaneProcessSample,
  failures: string[],
): void {
  const checks: Array<[string, number, number]> = [
    ['presentationActiveResources', baseline.presentationActiveResources, settled.presentationActiveResources],
    ['workerActiveResources', baseline.workerActiveResources, settled.workerActiveResources],
    ['fileDescriptors', baseline.fileDescriptors, settled.fileDescriptors],
    ['watchers', baseline.watchers, settled.watchers],
    ['listeners', baseline.listeners, settled.listeners],
    ['activeSubscriptions', baseline.activeSubscriptions, settled.activeSubscriptions],
  ];
  for (const [name, baseValue, settledValue] of checks) {
    if (!withinHandleTolerance(baseValue, settledValue)) {
      failures.push(`${lane}: ${name} grew from ${baseValue} to ${settledValue}`);
    }
  }
}

export function validateDualLaneReport(report: DualLaneSoakReport): string[] {
  const errors: string[] = [];
  if (report.schemaVersion !== 1) errors.push(`unsupported schemaVersion: ${String(report.schemaVersion)}`);
  if (report.harness !== 'phase8_dual_lane_soak') errors.push(`unexpected harness: ${String(report.harness)}`);

  const piiKeys = findProhibitedPiiKeys(report);
  if (piiKeys.length > 0) errors.push(`prohibited PII keys found: ${piiKeys.join(', ')}`);

  for (const laneId of ['stable_worker', 'fault_and_reload'] as const) {
    const lane = report.lanes?.[laneId];
    if (!lane) {
      errors.push(`missing lane: ${laneId}`);
      continue;
    }
    if (lane.lane !== laneId) errors.push(`${laneId}: mismatched lane id ${String(lane.lane)}`);
    if (lane.measurementMode !== 'isolated_dual_process_loopback_fixture') {
      errors.push(`${laneId}: unexpected measurementMode ${String(lane.measurementMode)}`);
    }
    if (lane.samples.length < 2) errors.push(`${laneId}: requires at least 2 samples`);
    if (lane.durationMs < 0 || !Number.isFinite(lane.durationMs)) errors.push(`${laneId}: invalid durationMs`);
    if (!lane.isolatedWorkspaceRemoved) errors.push(`${laneId}: isolated workspace was not removed`);

    if (!Number.isInteger(lane.initialPresentationPid) || lane.initialPresentationPid <= 0) {
      errors.push(`${laneId}: invalid initialPresentationPid`);
    }
    if (!Number.isInteger(lane.finalPresentationPid) || lane.finalPresentationPid <= 0) {
      errors.push(`${laneId}: invalid finalPresentationPid`);
    }
    if (!Number.isInteger(lane.initialWorkerPid) || lane.initialWorkerPid <= 0) {
      errors.push(`${laneId}: invalid initialWorkerPid`);
    }
    if (!Number.isInteger(lane.finalWorkerPid) || lane.finalWorkerPid <= 0) {
      errors.push(`${laneId}: invalid finalWorkerPid`);
    }
    if (lane.initialPresentationPid === lane.initialWorkerPid || lane.finalPresentationPid === lane.finalWorkerPid) {
      errors.push(`${laneId}: presentation and worker PIDs must be distinct`);
    }

    if (
      !Number.isFinite(lane.warmedBaseline.elapsedMs) ||
      lane.warmedBaseline.elapsedMs < 0 ||
      !Number.isFinite(lane.settledSample.elapsedMs) ||
      lane.settledSample.elapsedMs < 0
    ) {
      errors.push(`${laneId}: baseline/settled elapsedMs must be finite and non-negative`);
    } else if (lane.settledSample.elapsedMs < lane.warmedBaseline.elapsedMs) {
      errors.push(`${laneId}: settledSample.elapsedMs precedes warmedBaseline.elapsedMs`);
    }

    for (let i = 0; i < lane.samples.length; i += 1) {
      const sample = lane.samples[i];
      if (!Number.isFinite(sample.elapsedMs) || sample.elapsedMs < 0) {
        errors.push(`${laneId}: sample[${i}] has invalid elapsedMs`);
        break;
      }
      if (i > 0 && sample.elapsedMs < lane.samples[i - 1].elapsedMs) {
        errors.push(`${laneId}: sample timestamps are not monotonic at index ${i}`);
        break;
      }
    }

    for (let i = 0; i < lane.recoveryLedger.length; i += 1) {
      const entry = lane.recoveryLedger[i];
      if (!Number.isFinite(entry.recoveryMs) || entry.recoveryMs < 0) {
        errors.push(`${laneId}: recoveryLedger[${i}] has invalid recoveryMs`);
      }
    }
  }

  return errors;
}

export function evaluateSoakGate(report: DualLaneSoakReport, gateId: SoakGateId): SoakGateEvaluation {
  const spec = SOAK_GATE_SPECS.find((entry) => entry.id === gateId);
  if (!spec) throw new Error(`Unknown soak gate: ${gateId}`);

  const stable = report.lanes.stable_worker;
  const fault = report.lanes.fault_and_reload;
  // Count only sampled time after warmup, excluding setup and shutdown.
  const observedDurationMs = Math.min(
    stable.durationMs,
    fault.durationMs,
    stable.settledSample.elapsedMs - stable.warmedBaseline.elapsedMs,
    fault.settledSample.elapsedMs - fault.warmedBaseline.elapsedMs,
  );
  const failures: string[] = [];
  const warnings: string[] = [];

  const stableWorkerHeapTrendMiBPerDay = computeHeapTrendMiBPerDay(
    stable.samples,
    (sample) => sample.workerHeapUsedBytes,
  );
  const stableWorkerHeapWindowGrowthPct = computePercentGrowth(
    stable.warmedBaseline.workerHeapUsedBytes,
    stable.settledSample.workerHeapUsedBytes,
  );
  const stableWorkerIdleRssGrowthPct = computePercentGrowth(
    stable.warmedBaseline.workerRssBytes,
    stable.settledSample.workerRssBytes,
  );
  const presentationHeapTrendMiBPerDay = computeHeapTrendMiBPerDay(
    stable.samples,
    (sample) => sample.presentationHeapUsedBytes,
  );
  const presentationHeapWindowGrowthPct = computePercentGrowth(
    stable.warmedBaseline.presentationHeapUsedBytes,
    stable.settledSample.presentationHeapUsedBytes,
  );
  const presentationIdleRssGrowthPct = computePercentGrowth(
    stable.warmedBaseline.presentationRssBytes,
    stable.settledSample.presentationRssBytes,
  );
  const stableWorkerP95LatencyGrowthPct = computePercentGrowth(stable.baselineLatencyMs.p95Ms, stable.latencyMs.p95Ms);

  const faultRecoveryFailures = fault.recoveryLedger.filter(
    (entry) => !entry.recovered || !entry.presentationAvailable || !entry.withinBudget,
  ).length;

  // Stable-worker lane invariants: single long-lived worker PID, zero reloads or injected faults.
  if (stable.workerPidChanges !== 0 || stable.initialWorkerPid !== stable.finalWorkerPid) {
    failures.push(
      `stable_worker: worker PID changed (${stable.initialWorkerPid} -> ${stable.finalWorkerPid}, changes=${stable.workerPidChanges})`,
    );
  }
  if (stable.settledSample.workerGeneration !== 1) {
    failures.push(`stable_worker: expected workerGeneration=1, got ${stable.settledSample.workerGeneration}`);
  }
  if (stable.errors > 0) failures.push(`stable_worker: errors=${stable.errors}`);
  if (fault.errors > 0) failures.push(`fault_and_reload: errors=${fault.errors}`);

  if (spec.requireZeroUnplannedPresentationRestarts) {
    if (stable.unplannedPresentationRestarts > 0) {
      failures.push(`stable_worker: unplannedPresentationRestarts=${stable.unplannedPresentationRestarts}`);
    }
    if (fault.unplannedPresentationRestarts > 0) {
      failures.push(`fault_and_reload: unplannedPresentationRestarts=${fault.unplannedPresentationRestarts}`);
    }
    if (stable.initialPresentationPid !== stable.finalPresentationPid) {
      failures.push('stable_worker: presentation PID changed unexpectedly');
    }
    if (fault.initialPresentationPid !== fault.finalPresentationPid) {
      failures.push('fault_and_reload: presentation PID changed unexpectedly');
    }
  }

  if (spec.requireZeroBudgetBreaches) {
    checkAudit('stable_worker', stable.audit, failures);
    checkAudit('fault_and_reload', fault.audit, failures);
    if (faultRecoveryFailures > 0) {
      failures.push(`fault_and_reload: ${faultRecoveryFailures} injected fault recovery failure(s)`);
    }
    if (fault.recoveryLedger.length === 0) {
      failures.push('fault_and_reload: missing recoveryLedger entries');
    }
    if (
      report.workloadParams.faults.includes('package_reload') &&
      (fault.workerPidChanges < 1 || fault.settledSample.workerGeneration <= fault.warmedBaseline.workerGeneration)
    ) {
      failures.push('fault_and_reload: package_reload did not replace worker PID and generation');
    }
    for (const entry of fault.recoveryLedger) {
      if (!Number.isFinite(entry.recoveryMs) || entry.recoveryMs < 0) {
        failures.push(`fault_and_reload: invalid recoveryMs for ${entry.faultKind}`);
      }
    }
  }

  if (spec.requireHandleSettleWithinTolerance) {
    checkHandleSettle('stable_worker', stable.warmedBaseline, stable.settledSample, failures);
    checkHandleSettle('fault_and_reload', fault.warmedBaseline, fault.settledSample, failures);
  }

  const hasMinDuration = observedDurationMs >= spec.minDurationMs;

  if (!Number.isFinite(observedDurationMs) || observedDurationMs < 0) failures.push('Invalid observation window');
  if (hasMinDuration) {
    if (spec.id !== 'smoke' && report.mode !== 'endurance') {
      failures.push('Synthetic runs cannot pass endurance gates');
    }
    for (const kind of report.workloadParams.faults) {
      if (!fault.recoveryLedger.some((entry) => entry.faultKind === kind)) {
        failures.push('Missing recovery evidence for a configured fault');
      }
    }
    if (spec.maxHeapTrendMiBPerDay !== null) {
      if (stableWorkerHeapTrendMiBPerDay > spec.maxHeapTrendMiBPerDay) {
        failures.push(
          `stable_worker: worker heap trend ${stableWorkerHeapTrendMiBPerDay.toFixed(3)} MiB/day exceeds ${spec.maxHeapTrendMiBPerDay} MiB/day`,
        );
      }
      if (presentationHeapTrendMiBPerDay > spec.maxHeapTrendMiBPerDay) {
        failures.push(
          `stable_worker: presentation heap trend ${presentationHeapTrendMiBPerDay.toFixed(3)} MiB/day exceeds ${spec.maxHeapTrendMiBPerDay} MiB/day`,
        );
      }
    }

    if (spec.investigateWindowGrowthPct !== null) {
      if (stableWorkerHeapWindowGrowthPct > spec.investigateWindowGrowthPct) {
        warnings.push(
          `stable_worker: worker heap window growth ${stableWorkerHeapWindowGrowthPct.toFixed(2)}% exceeds ${spec.investigateWindowGrowthPct}% investigation threshold`,
        );
      }
      if (presentationHeapWindowGrowthPct > spec.investigateWindowGrowthPct) {
        warnings.push(
          `stable_worker: presentation heap window growth ${presentationHeapWindowGrowthPct.toFixed(2)}% exceeds ${spec.investigateWindowGrowthPct}% investigation threshold`,
        );
      }
    }

    if (spec.maxIdleRssGrowthPct !== null) {
      if (stableWorkerIdleRssGrowthPct > spec.maxIdleRssGrowthPct) {
        failures.push(
          `stable_worker: worker idle RSS growth ${stableWorkerIdleRssGrowthPct.toFixed(2)}% exceeds ${spec.maxIdleRssGrowthPct}%`,
        );
      }
      if (presentationIdleRssGrowthPct > spec.maxIdleRssGrowthPct) {
        failures.push(
          `stable_worker: presentation idle RSS growth ${presentationIdleRssGrowthPct.toFixed(2)}% exceeds ${spec.maxIdleRssGrowthPct}%`,
        );
      }
    }

    if (spec.maxP95LatencyGrowthPct !== null && stableWorkerP95LatencyGrowthPct > spec.maxP95LatencyGrowthPct) {
      failures.push(
        `stable_worker: P95 latency growth ${stableWorkerP95LatencyGrowthPct.toFixed(2)}% exceeds ${spec.maxP95LatencyGrowthPct}%`,
      );
    } else if (
      spec.warnP95LatencyGrowthPct !== null &&
      stableWorkerP95LatencyGrowthPct > spec.warnP95LatencyGrowthPct
    ) {
      warnings.push(
        `stable_worker: P95 latency growth ${stableWorkerP95LatencyGrowthPct.toFixed(2)}% is in the ${spec.warnP95LatencyGrowthPct}%-${spec.maxP95LatencyGrowthPct}% watch band`,
      );
    }

    if (spec.requireRawArchiveForCertification) {
      if (!report.archive.rawTelemetryArchived) failures.push('archive: rawTelemetryArchived must be true');
      if (!report.archive.workloadParamsRecorded) failures.push('archive: workloadParamsRecorded must be true');
      if (!report.archive.restartRecoveryLedgerComplete) {
        failures.push('archive: restartRecoveryLedgerComplete must be true');
      }
    }
  }

  let status: SoakGateStatus = 'pass';
  if (failures.length > 0) {
    status = 'fail';
  } else if (observedDurationMs < spec.minDurationMs) {
    status = 'insufficient_duration';
  } else if (warnings.length > 0) {
    status = 'investigate';
  }

  return {
    gate: spec.id,
    label: spec.label,
    status,
    durationMs: observedDurationMs,
    requiredDurationMs: spec.minDurationMs,
    failures,
    warnings,
    metrics: {
      stableWorkerHeapTrendMiBPerDay,
      stableWorkerHeapWindowGrowthPct,
      stableWorkerIdleRssGrowthPct,
      presentationHeapTrendMiBPerDay,
      presentationHeapWindowGrowthPct,
      presentationIdleRssGrowthPct,
      stableWorkerP95LatencyGrowthPct,
      faultRecoveryCount: fault.recoveryLedger.length,
      faultRecoveryFailures,
    },
  };
}

export function evaluateSoakLadder(report: DualLaneSoakReport): SoakLadderEvaluation {
  const validationErrors = validateDualLaneReport(report);
  const gates = validationErrors.length === 0 ? SOAK_GATE_SPECS.map((spec) => evaluateSoakGate(report, spec.id)) : [];
  const certGate = gates.find((entry) => entry.gate === 'multi_month_certification');
  return {
    valid: validationErrors.length === 0,
    validationErrors,
    multiMonthCertified: certGate?.status === 'pass',
    gates,
  };
}
