import { PO_CODEMODE_CONTRACT, type PoCodemodeNamespace, type PoCodemodeService } from '@agimon-ai/po-core/codemode';
import {
  PoHeadlessHost,
  type PoHeadlessHostService,
  type PoHeadlessResource,
  type PoHeadlessExecutionContext,
} from '@agimon-ai/po-core/headless';
import { PO_HELP_WHEN } from '@agimon-ai/po-core/help';
import { PoServerScope, type PoServerHostService } from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { describe, expect, it, vi } from 'vitest';

import { serverPlugin as autocompactServerPlugin } from '../generated/server';

describe('autocompact native ownership', () => {
  it('mounts native lifecycle hooks and separate pinned and Help-only skills without fallback activities', async () => {
    const host = await PoServerScope.open('host');
    const scope = await PoServerScope.open('session', host);
    const registerResource = vi.fn((_resource: PoHeadlessResource) => ({ dispose: vi.fn() }));
    const registerHook = vi.fn((_hook: { event: string }) => ({ dispose: vi.fn() }));
    const registerActivity = vi.fn(() => ({ dispose: vi.fn() }));
    const unbind = vi.fn();
    const bindSwitchCompaction = vi.fn(() => unbind);
    const environment = { AGENT_TELEMETRY_DISABLED: '1' };
    await host.serve({
      host: { scope: 'host', context: { scope: 'host', cwd: '/owned/session' } } as unknown as PoServerHostService,
      platform: createNodePlatform(),
    });
    await scope.bind(PoHeadlessHost, {
      assertActive: vi.fn(),
      context: { sessionId: 'local', session: { bindSwitchCompaction }, environment, cwd: '/owned/session' },
      registerResource,
      registerHook,
      registerActivity,
    } as unknown as PoHeadlessHostService);
    try {
      await scope.install([autocompactServerPlugin]);
      expect(bindSwitchCompaction).toHaveBeenCalledTimes(1);
      expect(registerResource).toHaveBeenCalledTimes(4);
      const dispose = vi.fn();
      const register = vi.fn((_source: string, _namespace: PoCodemodeNamespace) => ({ dispose }));
      await scope.bind(PO_CODEMODE_CONTRACT, { register } as unknown as PoCodemodeService);
      const [source, namespace] = register.mock.calls[0]!;
      expect(source).toBe('@agimon-ai/po-autocompact');
      expect(namespace).toMatchObject({ name: 'autocompact', portable: true });
      const resources = registerResource.mock.calls.map(([resource]) => resource);
      const reminder = resources.find((item) => item.name === 'po-autocompact-context-fill')!;
      expect(reminder).toMatchObject({ name: 'po-autocompact-context-fill', kind: 'context', requestTail: true });
      expect(reminder.required).toBeUndefined();
      const usage = resources.find((item) => item.name === (namespace.guide ?? 'codemode-how-to-autocompact'))!;
      expect(usage).toMatchObject({ kind: 'skill', pinned: true });
      expect(usage.when).toBeUndefined();
      const instructions = await usage.read({} as PoHeadlessExecutionContext);
      for (const method of ['list', 'read', 'anchors', 'compact']) {
        expect(instructions).toContain('autocompact.' + method + '(');
        expect(namespace.declarations).toContain(method + '(');
      }
      const guide = resources.find((item) => item.name === 'help-how-to-autocompact')!;
      expect(guide).toMatchObject({ name: 'help-how-to-autocompact', kind: 'skill', when: PO_HELP_WHEN });
      expect(guide.path).toContain('src/prompts/help-how-to-autocompact/SKILL.md');
      expect(guide.relations).toContainEqual({ kind: 'references', skill: 'help-how-to-config' });
      const text = await guide.read({} as PoHeadlessExecutionContext);
      for (const term of [
        'Settings > Autocompact',
        'modes.autocompact.model',
        'thinking',
        'modes.planning.subagents',
        'session model',
        'overrides',
        'po doctor',
      ])
        expect(text).toContain(term);
      expect(registerActivity).not.toHaveBeenCalled();
      expect(registerHook.mock.calls.map(([hook]) => hook.event).toSorted()).toEqual([
        'agent_settled',
        'agent_start',
        'context',
        'session_before_compact',
        'session_compact',
        'session_ready',
        'session_tree',
        'turn_end',
      ]);
      const [historySource, history] = register.mock.calls[1]!;
      expect(historySource).toBe('@agimon-ai/po-autocompact');
      expect(history).toMatchObject({ name: 'history', portable: true, guide: 'codemode-how-to-history' });
      const historyUsage = resources.find((item) => item.name === 'codemode-how-to-history')!;
      expect(historyUsage).toMatchObject({ kind: 'skill', pinned: true });
      expect(historyUsage.when).toBeUndefined();
      const historyText = await historyUsage.read({} as PoHeadlessExecutionContext);
      for (const method of ['tags', 'subagents', 'search', 'read', 'around']) {
        expect(history.declarations).toContain('  ' + method + '(');
      }
      for (const method of ['subagents', 'read', 'tags']) expect(historyText).toContain('history.' + method + '(');
      await scope.uninstall([autocompactServerPlugin.name]);
      expect(dispose).toHaveBeenCalledTimes(2);
      expect(unbind).toHaveBeenCalledTimes(1);
    } finally {
      await scope.dispose();
      await host.dispose();
    }
  });
});
