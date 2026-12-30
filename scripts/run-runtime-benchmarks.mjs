#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import process from 'node:process';

const root = process.cwd();
const fixturePath = path.join(root, 'packages/core/po-agent/tests/fixtures/replay/scenarios.json');

const args = process.argv.slice(2);
const outIdx = args.indexOf('--out');
const outPath = outIdx >= 0 ? args[outIdx + 1] : undefined;
const jsonOnly = args.includes('--json');

const start = performance.now();
const bundle = JSON.parse(fs.readFileSync(fixturePath, 'utf8'));

const allTurns = bundle.scenarios.flatMap((s) => s.turns);
const telemetryTurns = allTurns.filter((t) => t.telemetryPresent === true);
const cacheHitRequests = telemetryTurns.filter((t) => t.cachedInputTokens > 0).length;
const totalInputTokens = telemetryTurns.reduce((sum, t) => sum + t.inputTokens, 0);
const totalCachedTokens = telemetryTurns.reduce((sum, t) => sum + t.cachedInputTokens, 0);

const compactionScenarios = bundle.scenarios.filter((s) => s.compaction);
const compactionForegroundDelayMs =
  compactionScenarios.length > 0
    ? compactionScenarios.reduce((sum, s) => sum + s.compaction.foregroundDelayMs, 0) / compactionScenarios.length
    : 0;
const checkpointReuseRate =
  compactionScenarios.length > 0
    ? compactionScenarios.filter((s) => s.compaction.checkpointReused).length / compactionScenarios.length
    : 0;
const preservedTail = compactionScenarios.reduce((sum, s) => sum + s.compaction.preservedTailMessages, 0);
const totalTail = compactionScenarios.reduce((sum, s) => sum + s.compaction.totalTailMessages, 0);
const contextPreservationRate = totalTail > 0 ? preservedTail / totalTail : 0;

const elapsedMs = Number((performance.now() - start).toFixed(3));

const report = {
  schemaVersion: 1,
  mode: 'deterministic-keyless-replay',
  fixtureCount: bundle.scenarios.length,
  turnCount: allTurns.length,
  elapsedMs,
  metrics: {
    requestCacheHitRate: Number((cacheHitRequests / Math.max(1, telemetryTurns.length)).toFixed(4)),
    cachedTokenShare: Number((totalCachedTokens / Math.max(1, totalInputTokens)).toFixed(4)),
    telemetryCoverage: Number((telemetryTurns.length / Math.max(1, allTurns.length)).toFixed(4)),
    compactionForegroundDelayMs: Number(compactionForegroundDelayMs.toFixed(3)),
    checkpointReuseRate: Number(checkpointReuseRate.toFixed(4)),
    contextPreservationRate: Number(contextPreservationRate.toFixed(4)),
  },
  notes: [
    'All metrics are computed deterministically from sanitized keyless replay fixtures.',
    'Live provider prompt-cache canaries are intentionally excluded from deterministic CI.',
  ],
};

if (outPath) {
  fs.mkdirSync(path.dirname(path.resolve(root, outPath)), { recursive: true });
  fs.writeFileSync(path.resolve(root, outPath), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
}

if (jsonOnly) {
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
} else {
  console.log(
    `runtime-benchmarks (keyless): scenarios=${report.fixtureCount} turns=${report.turnCount} requestCacheHitRate=${report.metrics.requestCacheHitRate} cachedTokenShare=${report.metrics.cachedTokenShare} telemetryCoverage=${report.metrics.telemetryCoverage} compactionForegroundDelayMs=${report.metrics.compactionForegroundDelayMs} checkpointReuseRate=${report.metrics.checkpointReuseRate} contextPreservationRate=${report.metrics.contextPreservationRate}`,
  );
}
