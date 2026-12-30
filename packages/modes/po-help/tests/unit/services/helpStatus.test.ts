import { PO_HELP_WHEN as HELP_WHEN } from '@agimon-ai/po-core/help';
import { describe, expect, it, vi } from 'vitest';

import { createHelpStatusTool, helpStatusDetail, serverHelpStatus } from '../../../src/services/helpStatus';
describe('Help applied-capability diagnostics', () => {
  it('counts only usable Help entries and reports missing paths without exposing declarations', () => {
    const report = serverHelpStatus(
      {
        revision: 4,
        ready: true,
        capabilities: [
          { source: '@fixture/help', name: 'good', kind: 'skill', when: HELP_WHEN, active: true, discoverable: true },
          {
            source: '@fixture/help',
            name: 'bad',
            kind: 'skill',
            when: HELP_WHEN,
            active: true,
            discoverable: false,
            reason: 'not-discoverable',
          },
          {
            source: '@fixture/help',
            name: 'restricted',
            kind: 'tool',
            when: HELP_WHEN,
            active: false,
            discoverable: false,
            reason: 'restricted',
          },
          {
            source: '@fixture/help',
            name: 'diagnostic',
            kind: 'tool',
            when: HELP_WHEN,
            active: true,
            discoverable: true,
          },
          { source: '@fixture/ordinary', name: 'read', kind: 'tool', active: true, discoverable: true },
        ],
      },
      true,
    );
    expect(report).toMatchObject({ activation: 'degraded', counts: { skills: 1, tools: 1 }, truncated: false });
    expect(report.tools.map((tool) => tool.name)).toEqual(['restricted', 'diagnostic']);
    expect(helpStatusDetail(report)).toBe('1 Help skills, 1 diagnostic tools (diagnostics available)');
    expect(serverHelpStatus({ revision: 1, ready: false, capabilities: [] }, true)).toMatchObject({
      activation: 'activating',
      counts: { skills: null },
    });
    expect(serverHelpStatus({ revision: 1, ready: true, capabilities: [] }, false).activation).toBe('inactive');
  });

  it('bounds the reported inventory while retaining accurate totals', () => {
    const capabilities = Array.from({ length: 140 }, (_, index) => ({
      source: '@fixture/help',
      name: `tool${index}`,
      kind: 'tool' as const,
      when: HELP_WHEN,
      active: true,
      discoverable: true,
    }));
    const report = serverHelpStatus({ revision: 1, ready: true, capabilities }, true);
    expect(report.tools).toHaveLength(128);
    expect(report).toMatchObject({ counts: { tools: 140 }, truncated: true, activation: 'active' });
  });

  it('exposes only bounded host lifecycle fields while active, independently of Help readiness', () => {
    const snapshot = { revision: 1, ready: true, capabilities: [] };
    const lifecycle = {
      readiness: 'pending' as const,
      retainedGenerations: 1,
      unresolvedRetirements: 2,
      probation: 0,
      quarantine: 3,
      persistenceDegraded: false,
      busy_host_restart_deferred: true,
      healthState: 'degraded' as const,
    };
    const raw = { ...lifecycle, error: '/private/token' };
    const report = serverHelpStatus(snapshot, true, [], raw);
    expect(report.activation).toBe('active');
    expect(report.lifecycle).toEqual(lifecycle);
    expect(serverHelpStatus(snapshot, false, [], raw).lifecycle).toBeUndefined();
    expect(serverHelpStatus(snapshot, true, [], { probation: -1, quarantine: Infinity }).lifecycle).toEqual({});
  });

  it('reports failed packages only while Help is on, without degrading Help', () => {
    const failure = {
      scope: 'host',
      packageName: '@fixture/broken',
      stage: 'apply' as const,
      reason: 'bad apply',
      previous: 'restored' as const,
      at: '2026-01-01T00:00:00.000Z',
    };
    const snapshot = { revision: 1, ready: true, capabilities: [] };
    expect(serverHelpStatus(snapshot, true, [failure])).toMatchObject({ activation: 'active', packages: [failure] });
    expect(serverHelpStatus(snapshot, false, [failure]).packages).toEqual([]);
  });

  it('does not degrade Help for superseded tools while keeping restricted tools degraded', () => {
    const supersededOnly = serverHelpStatus(
      {
        revision: 2,
        ready: true,
        capabilities: [
          {
            source: '@agimon-ai/po-mcp',
            name: 'mcp_test_server',
            kind: 'tool',
            when: HELP_WHEN,
            active: false,
            discoverable: false,
            reason: 'superseded',
          },
          {
            source: '@agimon-ai/po-help',
            name: 'help_status',
            kind: 'tool',
            when: HELP_WHEN,
            active: true,
            discoverable: true,
          },
        ],
      },
      true,
    );
    expect(supersededOnly).toMatchObject({
      activation: 'active',
      counts: { skills: 0, tools: 1 },
      diagnostics: [],
    });
    expect(supersededOnly.tools).toContainEqual({
      name: 'mcp_test_server',
      source: '@agimon-ai/po-mcp',
      active: false,
      reason: 'superseded',
    });

    const withRestricted = serverHelpStatus(
      {
        revision: 3,
        ready: true,
        capabilities: [
          {
            source: '@agimon-ai/po-mcp',
            name: 'mcp_test_server',
            kind: 'tool',
            when: HELP_WHEN,
            active: false,
            discoverable: false,
            reason: 'superseded',
          },
          {
            source: '@fixture/help',
            name: 'blocked_tool',
            kind: 'tool',
            when: HELP_WHEN,
            active: false,
            discoverable: false,
            reason: 'restricted',
          },
        ],
      },
      true,
    );
    expect(withRestricted).toMatchObject({
      activation: 'degraded',
      diagnostics: [{ source: '@fixture/help', code: 'HELP_RESTRICTED' }],
    });
  });

  it('does not return evidence after the owning Help invocation has been revoked', async () => {
    const controller = new AbortController();
    const report = serverHelpStatus({ revision: 1, ready: true, capabilities: [] }, true);
    const inspect = vi.fn(async () => {
      controller.abort(new Error('revoked'));
      return report;
    });
    const tool = createHelpStatusTool(inspect, () => controller.signal);
    const execution = { cwd: '/fixture', toolCallId: 'call', notify() {}, update() {} };
    await expect(tool.execute({}, execution)).rejects.toThrow('revoked');
    const ready = createHelpStatusTool(
      () => report,
      () => new AbortController().signal,
    );
    expect((await ready.execute({}, execution)).details).toEqual(report);
  });
});
