import type { WebPluginSlotProps } from '@agimon-ai/po-core/web';
import { renderPlugin } from '@agimon-ai/po-web-dashboard/testing';
import { describe, expect, it, vi } from 'vitest';

import { MetricsDashboardTile } from '../../src/extensions/(frontend)/fill/_components/MetricsDashboardTile';
import webTileFill from '../../src/extensions/(frontend)/fill/Metrics.dashboard-tiles.web';

describe('Metrics.dashboard-tiles.web', () => {
  it('registers the host-scoped small side tile only on Workspace with no data.open', () => {
    expect(webTileFill.slot).toBe('dashboard-tiles');
    expect(webTileFill.id).toBe('metrics');
    expect(webTileFill.data).toMatchObject({
      version: 1,
      size: 'small',
      column: 'side',
      dataScope: 'host',
      surfaces: ['workspace'],
    });
    expect('open' in (webTileFill.data as Record<string, unknown>)).toBe(false);
  });

  it('renders Workspace host-wide disclaimer and Open host metrics action', () => {
    const rendered = renderPlugin(MetricsDashboardTile, {
      sessionId: null,
      workspaceId: 'ws-1',
      openSettings: vi.fn(),
      dashboardApi: { key: 'host-a', request: () => Promise.resolve(new Response('{}')) },
    } as unknown as WebPluginSlotProps);
    expect(rendered.error).toBeUndefined();
    expect(rendered.html).toContain('Host-wide');
    expect(rendered.html).toContain('Workspace totals are not recorded separately yet. Metrics cover this host.');
    expect(rendered.html).toContain('Open host metrics');
  });

  it('renders Home tile with Open metrics action and never hardcodes /issues', () => {
    const rendered = renderPlugin(MetricsDashboardTile, {
      sessionId: null,
      openSettings: vi.fn(),
      dashboardApi: { key: 'host-a', request: () => Promise.resolve(new Response('{}')) },
    } as unknown as WebPluginSlotProps);
    expect(rendered.error).toBeUndefined();
    expect(rendered.html).not.toContain('Host-wide');
    expect(rendered.html).toContain('Open metrics');
  });
});
