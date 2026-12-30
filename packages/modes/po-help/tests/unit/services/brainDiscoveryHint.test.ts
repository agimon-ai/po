import type { PoCodemodeEntry } from '@agimon-ai/po-core/codemode';
import type { PoHeadlessCapability, PoHeadlessCapabilitySnapshot } from '@agimon-ai/po-core/headless';
import type { BrainServicesSnapshot } from '@agimon-ai/po-core/web';
import { describe, expect, it } from 'vitest';

import {
  brainDiscoveryHint,
  brainRelatedNamespaces,
  createBrain,
  createBrainNamespace,
} from '../../../src/services/brain';
import type { BrainNamespaceOptions } from '../../../src/services/brain/type';

const session = { id: 's', level: 'session' as const };
const services = (): BrainServicesSnapshot => ({
  scope: session,
  scopes: [session],
  packages: [],
  services: [],
  consumers: [],
  edges: [],
  diagnostics: [],
});
const skill = (name: string, source: string, extra: Partial<PoHeadlessCapability> = {}): PoHeadlessCapability => ({
  name,
  source,
  kind: 'skill',
  active: true,
  discoverable: true,
  ...extra,
});
const capabilities: PoHeadlessCapabilitySnapshot = {
  revision: 1,
  ready: true,
  capabilities: [
    skill('guide-browser', '@a/browse', {
      relations: [{ kind: 'requires', skill: 'guide-tasks', evidence: 'declared' }],
    }),
    skill('guide-tasks', '@a/task', { relations: [] }),
    skill('guide-lonely', '@a/lonely', { relations: [] }),
  ],
};
const entries: PoCodemodeEntry[] = [
  { source: '@a/browse', name: 'browser', summary: 'Pages.', declarations: '', guide: 'guide-browser', portable: true },
  { source: '@a/task', name: 'tasks', summary: 'Track work.', declarations: '', guide: 'guide-tasks', portable: true },
  { source: '@a/lonely', name: 'lonely', summary: 'Alone.', declarations: '', guide: 'guide-lonely', portable: true },
];
const options = (overrides: Partial<BrainNamespaceOptions> = {}): BrainNamespaceOptions => ({
  sessionId: 's',
  service: createBrain({ scope: { snapshot: services } }),
  assertActive() {},
  session: { inspectCapabilities: () => capabilities },
  namespaces: () => entries,
  ...overrides,
});

describe('brain discovery hint', () => {
  it('lists namespaces the brain walk ranks near the discovered one', () => {
    expect(brainRelatedNamespaces(options(), 'browser')).toEqual(['tasks']);
    expect(brainRelatedNamespaces(options(), 'tasks')).toEqual(['browser']);
  });

  it('prints the list, then how to explore it, through the namespace registration', () => {
    const hint = createBrainNamespace(options()).discoveryHint;
    expect(hint?.('browser')).toBe(
      "Related namespaces: tasks\nUse brain.related({ id: 'namespace:browser' }) to explore.",
    );
  });

  it('keeps only the explore line when nothing relates or the namespace is unknown', () => {
    const explore = (name: string) => `Use brain.related({ id: 'namespace:${name}' }) to explore.`;
    expect(brainDiscoveryHint(options(), 'lonely')).toBe(explore('lonely'));
    expect(brainDiscoveryHint(options(), 'nope')).toBe(explore('nope'));
  });

  it('never breaks discover when the session is no longer active', () => {
    const inactive = options({
      assertActive() {
        throw new Error('inactive');
      },
    });
    expect(brainDiscoveryHint(inactive, 'browser')).toBe("Use brain.related({ id: 'namespace:browser' }) to explore.");
  });

  it('caps the list', () => {
    expect(brainRelatedNamespaces(options(), 'browser', 0)).toEqual([]);
  });
});
