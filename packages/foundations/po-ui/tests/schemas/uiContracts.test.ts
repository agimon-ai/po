import { PoServerScope } from '@agimon-ai/po-core/serverPlugin';
import { Check } from 'typebox/value';
import { describe, expect, it, vi } from 'vitest';

import { FooterStatusItemSchema } from '../../src/schemas/footer';
import { LeaderBindingSchema, LeaderSourceSchema } from '../../src/schemas/leader';
import { PO_UI_HUB_CONTRACT, type PoUiHubService } from '../../src/schemas/uiHub';

describe('UI contribution schemas', () => {
  it('requires exactly one typed leader binding target', () => {
    const path = [{ key: 'p', label: 'plan' }];

    expect(
      Check(LeaderBindingSchema, {
        id: 'plan.normal',
        path,
        action: { name: 'plan.normal' },
      }),
    ).toBe(true);
    expect(
      Check(LeaderBindingSchema, {
        id: 'plan.toggle',
        path,
        command: { name: 'plan' },
      }),
    ).toBe(true);
    expect(
      Check(LeaderBindingSchema, {
        id: 'plan.mixed',
        path,
        command: { name: 'plan' },
        action: { name: 'plan.normal' },
      }),
    ).toBe(false);
    expect(Check(LeaderBindingSchema, { id: 'plan.missing', path })).toBe(false);
  });

  it('validates trusted leader source identifiers', () => {
    expect(Check(LeaderSourceSchema, '@agimon-ai/po-plan')).toBe(true);
    expect(Check(LeaderSourceSchema, 'unsafe source')).toBe(false);
    expect(Check(LeaderSourceSchema, '/unsafe-source')).toBe(false);
  });

  it('strictly validates footer status payloads', () => {
    expect(
      Check(FooterStatusItemSchema, {
        id: 'agent-count',
        fullText: 'Agents ·',
        compactText: 'A ·',
        fullSegments: [{ text: 'Agents ' }, { text: '·', color: 'accent' }],
        compactSegments: [{ text: 'A ' }, { text: '·', color: 'accent' }],
        placement: 'beforeModel',
        order: 20,
      }),
    ).toBe(true);
    expect(
      Check(FooterStatusItemSchema, {
        id: 'runner-count',
        fullText: 'Runner 1',
        order: 10,
      }),
    ).toBe(false);
    expect(
      Check(FooterStatusItemSchema, {
        id: 'runner-count',
        fullText: 'Runner 1',
        compactText: 'R1',
        order: 10,
        extra: true,
      }),
    ).toBe(false);
    expect(
      Check(FooterStatusItemSchema, {
        id: 'agent-count',
        fullText: 'Agents ·',
        compactText: 'A ·',
        compactSegments: [{ text: '·', color: 'raw-red' }],
        order: 20,
      }),
    ).toBe(false);
    expect(
      Check(FooterStatusItemSchema, {
        id: 'agent-count',
        fullText: 'Agents ·',
        compactText: 'A ·',
        placement: 'runtime',
        order: 20,
      }),
    ).toBe(false);
  });
});

describe('UI hub contract', () => {
  it('discovers the UI hub only while its binding is live', async () => {
    const host = await PoServerScope.open('host');
    const scope = await PoServerScope.open('session', await PoServerScope.open('workspace', host));
    const hub = {
      registerLeader: vi.fn(),
      registerLeaderActions: vi.fn(),
      registerFooter: vi.fn(),
      registerConfig: vi.fn(),
    } as unknown as PoUiHubService;
    const release = await scope.bind(PO_UI_HUB_CONTRACT, hub);
    expect(scope.resolve(PO_UI_HUB_CONTRACT)).toBe(hub);
    await release();
    expect(scope.resolve(PO_UI_HUB_CONTRACT)).toBeUndefined();
    await host.dispose();
  });
});
