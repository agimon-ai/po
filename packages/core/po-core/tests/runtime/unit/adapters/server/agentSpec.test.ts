import { describe, expect, it } from 'vitest';

import { UnknownChildPluginError } from '../../../../../src/dataTypes/childAgentSpecErrors';
import { matchesPackageName, resolveChildAgentSpec } from '../../../../../src/systems/child/adapters/agentSpec';
import type { PoChildSessionRequest } from '../../../../../src/systems/child/types/childSession';

function baseRequest(overrides: Partial<PoChildSessionRequest> = {}): PoChildSessionRequest {
  return {
    runId: 'run-1',
    parentSessionId: 'parent-1',
    scope: { rootSessionId: 'parent-1', scopeKey: 'parent-1' },
    agent: 'worker',
    task: 'check repo',
    cwd: '/tmp/work',
    source: { kind: 'fresh' },
    environment: {},
    ...overrides,
  };
}

describe('resolveChildAgentSpec', () => {
  it('returns the request unchanged when no agent spec fields are set', async () => {
    const request = baseRequest();
    const resolved = await resolveChildAgentSpec(request);
    expect(resolved).toBe(request);
  });

  it('refuses unknown plugins.add with UnknownChildPluginError when no resolver is supplied', async () => {
    const request = baseRequest({ plugins: { add: ['missing-plugin'] } });
    await expect(resolveChildAgentSpec(request)).rejects.toMatchObject({
      _tag: 'UnknownChildPluginError',
      plugin: 'missing-plugin',
      installed: [],
    });
  });

  it('narrows capabilityCeiling.allowedTools, unions excludeTools, prepends systemPrompt and lets request model/thinking win', async () => {
    const request = baseRequest({
      preset: 'dev',
      mode: 'plan',
      profile: 'architect',
      plugins: { remove: ['po-browse'] },
      excludeTools: ['bash'],
      capabilityCeiling: { allowedTools: ['read', 'edit', 'grep'] },
      systemPrompt: 'Focus on types.',
      model: 'openai/gpt-5',
      thinking: 'high',
    });

    const resolved = await resolveChildAgentSpec(request, async (spec) => {
      expect(spec).toEqual({
        preset: 'dev',
        mode: 'plan',
        profile: 'architect',
        plugins: { remove: ['po-browse'] },
      });
      return {
        allowedTools: ['read', 'grep', 'write'],
        excludeTools: ['browse'],
        systemPrompt: 'Active profile: architect',
        model: 'anthropic/claude-sonnet',
        thinking: 'low',
      };
    });

    expect(resolved.capabilityCeiling?.allowedTools).toEqual(['read', 'grep']);
    expect(resolved.excludeTools).toEqual(['bash', 'browse']);
    expect(resolved.systemPrompt).toBe('Active profile: architect\n\nFocus on types.');
    expect(resolved.model).toBe('openai/gpt-5');
    expect(resolved.thinking).toBe('high');
  });

  it('applies resolver model and thinking defaults when request omits them', async () => {
    const resolved = await resolveChildAgentSpec(baseRequest({ profile: 'fast' }), async () => ({
      model: 'anthropic/claude-haiku',
      thinking: 'minimal',
    }));
    expect(resolved.model).toBe('anthropic/claude-haiku');
    expect(resolved.thinking).toBe('minimal');
  });

  it('matches both full scoped package names and short names', () => {
    expect(matchesPackageName('@agimon-ai/po-browse', '@agimon-ai/po-browse')).toBe(true);
    expect(matchesPackageName('@agimon-ai/po-browse', 'po-browse')).toBe(true);
    expect(matchesPackageName('@agimon-ai/po-browse', 'po-team')).toBe(false);
    expect(new UnknownChildPluginError({ plugin: 'foo', installed: ['bar'] }).message).toContain('foo');
  });
});
