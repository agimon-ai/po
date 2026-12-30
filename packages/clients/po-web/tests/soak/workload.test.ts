import fs from 'node:fs/promises';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { runAllWorkloadBaselines } from './workloadScenarios';
import {
  findProhibitedPiiKeys,
  type ScenarioBaselineResult,
  type TelemetryComponent,
  type WorkloadScenarioName,
} from './workloadTelemetry';

const EXPECTED_SCENARIOS: readonly WorkloadScenarioName[] = [
  'idle',
  'active_browsing',
  'concurrent_sessions',
  'reconnect',
  'workspace_churn',
];

const EXPECTED_COMPONENTS: readonly TelemetryComponent[] = ['presentation', 'headless_worker', 'frontend'];

function formatSummaryLine(entry: ScenarioBaselineResult): string {
  const proc = entry.process;
  const worker = entry.components.headless_worker;
  return [
    entry.scenario.padEnd(20),
    `ops=${String(entry.operations).padStart(3)}`,
    `err=${String(entry.errors)}`,
    `dur=${entry.durationMs.toFixed(1)}ms`,
    `p50=${entry.latencyMs.p50Ms.toFixed(2)}ms`,
    `p95=${entry.latencyMs.p95Ms.toFixed(2)}ms`,
    `procRssDelta=${Math.round(proc.delta.rssBytes / 1024)}KiB`,
    `procHeapDelta=${Math.round(proc.delta.heapUsedBytes / 1024)}KiB`,
    `elP99=${proc.afterWorkload.eventLoopP99Ms.toFixed(2)}ms`,
    `gen=${worker.settled.workerGeneration}`,
  ].join(' | ');
}

describe('po-web Phase 0 reproducible baseline workloads', () => {
  it('captures single-process, PII-free baselines for all five scenarios', async ({ annotate }) => {
    const report = await runAllWorkloadBaselines();
    expect(report.schemaVersion).toBe(2);
    expect(report.attributionModel).toBe('shared_process_once_per_phase');
    expect(report.limitations.length).toBeGreaterThan(0);
    expect(report.scenarios.map((entry) => entry.scenario)).toEqual(EXPECTED_SCENARIOS);
    expect(findProhibitedPiiKeys(report)).toEqual([]);

    for (const entry of report.scenarios) {
      expect(entry.measurementMode).toBe('single_process_loopback_fixture');
      expect(entry.errors).toBe(0);
      expect(entry.operations).toBeGreaterThan(0);
      expect(entry.process.baseline.scope).toBe('shared_node_process');
      expect(entry.process.afterWorkload.scope).toBe('shared_node_process');
      expect(entry.process.settled.scope).toBe('shared_node_process');
      expect(entry.process.settled.rssBytes).toBeGreaterThan(0);
      expect(entry.process.settled.heapUsedBytes).toBeGreaterThan(0);

      for (const component of EXPECTED_COMPONENTS) {
        const record = entry.components[component];
        expect(record.baseline.attribution).toBe('observed_fixture');
        expect(record.afterWorkload.attribution).toBe('observed_fixture');
        expect(record.settled.attribution).toBe('observed_fixture');
        expect(record.delta.activeSockets).toBe(0);
        expect(record.delta.tempBytes).toBe(0);
      }
    }

    const reconnect = report.scenarios.find((entry) => entry.scenario === 'reconnect');
    expect(reconnect?.components.headless_worker.delta.workerGeneration).toBe(1);
    expect(reconnect?.components.presentation.delta.workerGeneration).toBe(1);
    expect(reconnect?.operations).toBe(11);

    const outputPath = process.env.PO_WEB_SOAK_REPORT_PATH;
    const serialized = JSON.stringify(report, null, 2);
    if (outputPath) {
      await fs.mkdir(path.dirname(outputPath), { recursive: true });
      await fs.writeFile(outputPath, serialized + '\n', { flag: 'wx', mode: 0o600 });
    }
    const written = JSON.parse(serialized) as {
      schemaVersion: number;
      attributionModel: string;
      scenarios: ScenarioBaselineResult[];
    };
    expect(written.schemaVersion).toBe(2);
    expect(written.attributionModel).toBe('shared_process_once_per_phase');
    expect(written.scenarios).toHaveLength(5);

    for (const entry of report.scenarios) {
      await annotate(`[po-web soak baseline] ${formatSummaryLine(entry)}`);
    }
  }, 30_000);
});
