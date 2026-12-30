import fs from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

interface ReplayTurn {
  turnId: string;
  inputTokens: number;
  cachedInputTokens: number;
  telemetryPresent: boolean;
  approvalDigest?: string;
  approvalDecision?: 'approved' | 'rejected';
  events: string[];
}

interface ReplayScenario {
  id: string;
  description: string;
  compaction?: {
    foregroundDelayMs: number;
    checkpointReused: boolean;
    preservedTailMessages: number;
    totalTailMessages: number;
  };
  salvage?: {
    headLines: number;
    middleErrorLines: number;
    tailLines: number;
    buriedErrorPreserved: boolean;
  };
  turns: ReplayTurn[];
}

interface ReplayFixtureBundle {
  version: number;
  sanitized: boolean;
  keyless: boolean;
  scenarios: ReplayScenario[];
}

const fixturePath = path.resolve(import.meta.dirname, '../fixtures/replay/scenarios.json');
const bundle = JSON.parse(fs.readFileSync(fixturePath, 'utf8')) as ReplayFixtureBundle;

describe('keyless replay fixtures', () => {
  it('loads sanitized keyless fixtures covering all seven core runtime scenarios', () => {
    expect(bundle.version).toBe(1);
    expect(bundle.sanitized).toBe(true);
    expect(bundle.keyless).toBe(true);

    const ids = bundle.scenarios.map((s) => s.id);
    expect(ids).toEqual([
      'session-open-continuation',
      'tool-streaming-ordering',
      'steering-mid-turn',
      'approval-rejection-resumption',
      'concurrent-tail-compaction-checkpoint',
      'provider-interruption-recovery',
      'buried-error-salvage',
    ]);
  });

  it('preserves deterministic event ordering and approval digest separation', () => {
    const approval = bundle.scenarios.find((s) => s.id === 'approval-rejection-resumption');
    expect(approval).toBeDefined();
    expect(approval!.turns).toHaveLength(2);
    expect(approval!.turns[0]!.approvalDecision).toBe('rejected');
    expect(approval!.turns[1]!.approvalDecision).toBe('approved');
    expect(approval!.turns[0]!.approvalDigest).not.toBe(approval!.turns[1]!.approvalDigest);
    expect(approval!.turns[0]!.events).not.toContain('tool.result.commit');
    expect(approval!.turns[1]!.events).toContain('tool.result.commit');
  });

  it('validates concurrent-tail compaction checkpoint reuse and buried-error salvage', () => {
    const compaction = bundle.scenarios.find((s) => s.id === 'concurrent-tail-compaction-checkpoint');
    expect(compaction?.compaction?.checkpointReused).toBe(true);
    expect(compaction?.compaction?.preservedTailMessages).toBe(compaction?.compaction?.totalTailMessages);

    const salvage = bundle.scenarios.find((s) => s.id === 'buried-error-salvage');
    expect(salvage?.salvage?.buriedErrorPreserved).toBe(true);
    expect(salvage?.salvage?.middleErrorLines).toBeGreaterThan(0);
  });

  it('separates request cache-hit rate, cached-token share, and telemetry coverage', () => {
    const allTurns = bundle.scenarios.flatMap((s) => s.turns);
    const telemetryTurns = allTurns.filter((t) => t.telemetryPresent);
    const cacheHitRequests = telemetryTurns.filter((t) => t.cachedInputTokens > 0).length;
    const totalInputTokens = telemetryTurns.reduce((sum, t) => sum + t.inputTokens, 0);
    const totalCachedTokens = telemetryTurns.reduce((sum, t) => sum + t.cachedInputTokens, 0);

    const requestCacheHitRate = cacheHitRequests / telemetryTurns.length;
    const cachedTokenShare = totalCachedTokens / totalInputTokens;
    const telemetryCoverage = telemetryTurns.length / allTurns.length;

    expect(requestCacheHitRate).toBeGreaterThan(0);
    expect(requestCacheHitRate).toBeLessThanOrEqual(1);
    expect(cachedTokenShare).toBeGreaterThan(0);
    expect(cachedTokenShare).toBeLessThanOrEqual(1);
    expect(telemetryCoverage).toBeGreaterThan(0);
    expect(telemetryCoverage).toBeLessThan(1);
  });
});
