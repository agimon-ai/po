import type { LogQueryReader } from '@agimon-ai/po-logsink';
import { describe, expect, it, vi } from 'vitest';

import { createLogsinkOperations } from '../../src/services/logsink';
import { collectUsageInventory, joinUsageReport, type UsageInventorySnapshot } from '../../src/services/logsinkUsage';

const sessionId = 'current';

function makeReader(usageImpl: LogQueryReader['usage']) {
  return {
    status: vi.fn(),
    search: vi.fn(),
    agentIssues: vi.fn(),
    trace: vi.fn(),
    stats: vi.fn(),
    services: vi.fn(),
    metrics: vi.fn(),
    usage: vi.fn(usageImpl),
    close: vi.fn().mockResolvedValue(undefined),
  } satisfies LogQueryReader;
}

describe('logsinkUsage', () => {
  it('collects tools, skills, and callable code-mode members from live inventory', () => {
    const inventory = collectUsageInventory(
      {
        inspectCapabilities: () => ({
          revision: 1,
          ready: true,
          capabilities: [
            { source: '@agimon-ai/po-log', name: 'logsink_status', kind: 'tool', active: true, discoverable: true },
            {
              source: '@agimon-ai/po-log',
              name: 'codemode-how-to-logsink',
              kind: 'skill',
              active: true,
              discoverable: true,
            },
          ],
        }),
      },
      {
        entries: () => [
          {
            source: '@agimon-ai/po-log',
            name: 'logsink',
            summary: 'Log sink',
            guide: 'codemode-how-to-logsink',
            portable: true,
            declarations: `declare const logsink: {
              status(): Promise<unknown>;
              readonly version: string;
            };`,
            members: [
              { path: 'status', summary: '', signature: 'status(): Promise<unknown>;', callable: true },
              { path: 'version', summary: '', signature: 'readonly version: string;', callable: false },
            ],
          },
        ],
      },
    );

    expect(inventory.ready).toBe(true);
    expect(inventory.items).toEqual([
      { type: 'tool', name: 'logsink_status', package: '@agimon-ai/po-log', active: true },
      { type: 'skill', name: 'codemode-how-to-logsink', package: '@agimon-ai/po-log', active: true },
      { type: 'codemode', name: 'logsink.status', package: '@agimon-ai/po-log', active: true },
    ]);
  });

  it('distinguishes unknown usage (missing DB) from observed zero usage', () => {
    const inventory: UsageInventorySnapshot = {
      ready: true,
      items: [
        { type: 'tool', name: 'read', package: '@agimon-ai/po-core', active: true },
        { type: 'skill', name: 'how-to-test', package: '@agimon-ai/po-dev', active: false },
      ],
    };

    const unknownReport = joinUsageReport({
      input: {},
      databaseMissing: true,
      inventory,
    });
    expect(unknownReport.coverage).toMatchObject({
      databaseAvailable: false,
      reason: 'missing-database',
      inventoryAvailable: true,
      inventoryReady: true,
    });
    expect(unknownReport.totals).toEqual({
      items: 2,
      inventoryItems: 2,
      observedItems: 0,
      unknownUsageItems: 2,
      totalCalls: null,
      totalFailures: null,
    });
    for (const item of unknownReport.items) {
      expect(item.usageStatus).toBe('unknown');
      expect(item.calls).toBeNull();
      expect(item.sessions).toBeNull();
      expect(item.failures).toBeNull();
      expect(item.lastUsed).toBeNull();
    }

    const missingClassTelemetryReport = joinUsageReport({
      input: {},
      inventory,
      observed: {
        sort: 'calls',
        order: 'desc',
        coverage: {
          databaseAvailable: true,
          inventoryAvailable: false,
          inventoryReady: null,
          observedEvents: { tool: 0, codemode: 0, skill: 0 },
        },
        totals: {
          items: 0,
          inventoryItems: 0,
          observedItems: 0,
          unknownUsageItems: 0,
          totalCalls: 0,
          totalFailures: 0,
        },
        items: [],
        pagination: { offset: 0, limit: 100, hasMore: false, nextOffset: null },
      },
    });
    expect(missingClassTelemetryReport.totals.observedItems).toBe(0);
    expect(missingClassTelemetryReport.totals.unknownUsageItems).toBe(2);
    for (const item of missingClassTelemetryReport.items) {
      expect(item.usageStatus).toBe('unknown');
      expect(item.calls).toBeNull();
      expect(item.sessions).toBeNull();
      expect(item.failures).toBeNull();
      expect(item.lastUsed).toBeNull();
    }

    const zeroReport = joinUsageReport({
      input: {},
      inventory: {
        ready: true,
        items: [
          ...inventory.items,
          { type: 'codemode', name: 'logsink.search', package: '@agimon-ai/po-log', active: true },
        ],
      },
      observed: {
        sort: 'calls',
        order: 'desc',
        coverage: {
          databaseAvailable: true,
          inventoryAvailable: false,
          inventoryReady: null,
          observedEvents: { tool: 3, codemode: 0, skill: 1 },
        },
        totals: {
          items: 0,
          inventoryItems: 0,
          observedItems: 0,
          unknownUsageItems: 0,
          totalCalls: 0,
          totalFailures: 0,
        },
        items: [],
        pagination: { offset: 0, limit: 100, hasMore: false, nextOffset: null },
      },
    });
    expect(zeroReport.totals.totalCalls).toBe(0);
    expect(zeroReport.totals.observedItems).toBe(2);
    expect(zeroReport.totals.unknownUsageItems).toBe(1);
    expect(zeroReport.items.find((i) => i.type === 'tool')).toMatchObject({
      usageStatus: 'observed',
      calls: 0,
      sessions: 0,
      failures: 0,
      lastUsed: null,
    });
    expect(zeroReport.items.find((i) => i.type === 'skill')).toMatchObject({
      usageStatus: 'observed',
      calls: 0,
      sessions: 0,
      // Skill load event only records successes, so failures are unknown.
      failures: null,
      lastUsed: null,
    });
    expect(zeroReport.items.find((i) => i.type === 'codemode')).toMatchObject({
      usageStatus: 'unknown',
      calls: null,
      sessions: null,
      failures: null,
      lastUsed: null,
    });
  });

  it('marks absent inventory items as unknown when the observed join is truncated', () => {
    const inventory: UsageInventorySnapshot = {
      ready: true,
      items: [
        { type: 'tool', name: 'bash', package: '@agimon-ai/po-core', active: true },
        { type: 'tool', name: 'read', package: '@agimon-ai/po-core', active: true },
      ],
    };
    const observed = {
      sort: 'calls' as const,
      order: 'desc' as const,
      coverage: {
        databaseAvailable: true,
        inventoryAvailable: false,
        inventoryReady: null,
        observedEvents: { tool: 5, codemode: 0, skill: 0 },
      },
      totals: {
        items: 1,
        inventoryItems: 0,
        observedItems: 1,
        unknownUsageItems: 0,
        totalCalls: 5,
        totalFailures: 0,
      },
      items: [
        {
          id: 'tool:bash',
          type: 'tool' as const,
          name: 'bash',
          package: null,
          inInventory: null,
          active: null,
          usageStatus: 'observed' as const,
          calls: 5,
          sessions: 1,
          failures: 0,
          lastUsed: '2026-01-01T10:00:00.000Z',
        },
      ],
      pagination: { offset: 0, limit: 1000, hasMore: false, nextOffset: null },
    };

    const joinTruncated = joinUsageReport({
      input: {},
      inventory,
      observed,
      observedTruncated: true,
    });
    expect(joinTruncated.coverage.truncated).toBe(true);
    expect(joinTruncated.totals.observedItems).toBe(1);
    expect(joinTruncated.totals.unknownUsageItems).toBe(1);
    expect(joinTruncated.items.find((i) => i.name === 'bash')).toMatchObject({
      usageStatus: 'observed',
      calls: 5,
      sessions: 1,
      failures: 0,
    });
    expect(joinTruncated.items.find((i) => i.name === 'read')).toMatchObject({
      usageStatus: 'unknown',
      calls: null,
      sessions: null,
      failures: null,
      lastUsed: null,
    });

    const readerTruncated = joinUsageReport({
      input: {},
      inventory,
      observed: {
        ...observed,
        coverage: { ...observed.coverage, truncated: true },
      },
    });
    expect(readerTruncated.coverage.truncated).toBe(true);
    expect(readerTruncated.items.find((i) => i.name === 'read')).toMatchObject({
      usageStatus: 'unknown',
      calls: null,
      sessions: null,
      failures: null,
      lastUsed: null,
    });
  });

  it('joins inventory with observed usage, applies package filter after join, sorts stably, and paginates', async () => {
    const reader = makeReader(async () => ({
      sort: 'calls',
      order: 'desc',
      coverage: {
        databaseAvailable: true,
        inventoryAvailable: false,
        inventoryReady: null,
        observedEvents: { tool: 5, codemode: 3, skill: 1 },
      },
      totals: {
        items: 2,
        inventoryItems: 0,
        observedItems: 2,
        unknownUsageItems: 0,
        totalCalls: 8,
        totalFailures: 1,
      },
      items: [
        {
          id: 'tool:bash',
          type: 'tool',
          name: 'bash',
          package: null,
          inInventory: null,
          active: null,
          usageStatus: 'observed',
          calls: 5,
          sessions: 2,
          failures: 1,
          lastUsed: '2026-01-01T10:00:00.000Z',
        },
        {
          id: 'codemode:orphan.fn',
          type: 'codemode',
          name: 'orphan.fn',
          package: null,
          inInventory: null,
          active: null,
          usageStatus: 'observed',
          calls: 3,
          sessions: 1,
          failures: 0,
          memberReliability: {
            succeeded: 3,
            errors: 0,
            blocked: 0,
            pending: 0,
            unknown: 0,
            recoveredCalls: 1,
            warnings: 2,
          },
          lastUsed: '2026-01-01T09:00:00.000Z',
        },
      ],
      pagination: { offset: 0, limit: 1000, hasMore: false, nextOffset: null },
    }));

    const operations = createLogsinkOperations({
      sessionId,
      createReader: () => reader,
      authorize: (signal) => signal ?? new AbortController().signal,
      inventory: () => ({
        ready: true,
        items: [
          { type: 'tool', name: 'bash', package: '@agimon-ai/po-core', active: true },
          { type: 'codemode', name: 'logsink.usage', package: '@agimon-ai/po-log', active: true },
        ],
      }),
    });

    const filtered = await operations.read('usage', { package: '@agimon-ai/po-log', limit: 10, offset: 0 });
    expect(filtered.data.items).toEqual([
      {
        id: 'codemode:logsink.usage',
        type: 'codemode',
        name: 'logsink.usage',
        package: '@agimon-ai/po-log',
        inInventory: true,
        active: true,
        usageStatus: 'observed',
        calls: 0,
        sessions: 0,
        failures: 0,
        lastUsed: null,
      },
    ]);
    // Package filter must not be forwarded to the DB reader which lacks inventory.
    expect(reader.usage).toHaveBeenCalledWith(
      expect.not.objectContaining({ package: expect.anything() }),
      expect.any(AbortSignal),
    );
    expect(reader.close).toHaveBeenCalledTimes(1);

    expect(reader.usage.mock.calls[0]?.[0]).toMatchObject({ type: ['codemode'] });
    const first = await reader.usage.mock.results[0]!.value;
    reader.usage.mockResolvedValueOnce({
      ...first,
      pagination: { ...first.pagination, hasMore: true, nextOffset: 1000 },
    });
    const matched = await operations.read('usage', { package: '@agimon-ai/po-core' });
    expect(matched.data.items).toMatchObject([{ name: 'bash', calls: 5 }]);
    expect(reader.usage).toHaveBeenCalledTimes(2);
    const empty = await operations.read('usage', { package: '@agimon-ai/po-core', type: 'skill' });
    expect(empty.data.items).toEqual([]);
    expect(empty.data.coverage.observedEvents).toEqual(first.coverage.observedEvents);
    expect(reader.usage.mock.calls[2]?.[0]).toMatchObject({ limit: 1, type: 'skill' });

    const all = await operations.read('usage', { sort: 'calls', order: 'desc', limit: 2, offset: 0 });
    expect(all.data.totals.items).toBe(3);
    expect(filtered.data.totals.memberReliability).toBeUndefined();
    expect(all.data.totals.memberReliability).toMatchObject({ succeeded: 3, recoveredCalls: 1, warnings: 2 });
    expect(all.data.items[1]?.memberReliability).toEqual(all.data.totals.memberReliability);
    expect(all.data.items.map((item) => item.id)).toEqual(['tool:bash', 'codemode:orphan.fn']);
    expect(all.data.items[1]).toMatchObject({ package: null, inInventory: false, active: null });
    expect(all.data.pagination).toEqual({ offset: 0, limit: 2, hasMore: true, nextOffset: 2 });
  });

  it('returns inventory items with unknown usage when database is missing', async () => {
    const reader = makeReader(async () => {
      throw Object.assign(new Error('No retained log database is available.'), { code: 'missing-database' });
    });
    const operations = createLogsinkOperations({
      sessionId,
      createReader: () => reader,
      authorize: (signal) => signal ?? new AbortController().signal,
      inventory: () => ({
        ready: true,
        items: [{ type: 'tool', name: 'bash', package: '@agimon-ai/po-core', active: true }],
      }),
    });

    const report = await operations.read('usage', {});
    expect(report.data.coverage.databaseAvailable).toBe(false);
    expect(report.data.coverage.reason).toBe('missing-database');
    expect(report.data.items[0]).toMatchObject({
      id: 'tool:bash',
      usageStatus: 'unknown',
      calls: null,
      sessions: null,
      failures: null,
      lastUsed: null,
    });
  });
});
