// @vitest-environment jsdom
import { registerLocaleCatalog, setLocale } from '@agimon-ai/po-core/web';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { TeamAgentModels } from '../../src/extensions/(frontend)/setting/_components/TeamAgentModels';
import { TeamAgentModelsView } from '../../src/extensions/(frontend)/setting/_components/TeamAgentModelsView';
import type { TeamAgentModelRow } from '../../src/types/teamSettings';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];
afterEach(() => {
  while (roots.length > 0) {
    const root = roots.pop()!;
    act(() => root.unmount());
  }
  setLocale('en');
});

function mount(element: ReturnType<typeof createElement>): HTMLDivElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  act(() => root.render(element));
  return container;
}

describe('TeamAgentModelsView', () => {
  const baseRow: TeamAgentModelRow = {
    name: 'pkg.reviewer',
    description: 'Reviews diffs.',
    runsOn: { model: 'openai-codex/gpt-5.6', from: 'team default' },
    here: { thinking: 'high' },
  };

  it('renders visible labels, keeps data-testid stable in vi/zh-CN, separates modelSetHere from thinking, and omits raw config keys', () => {
    const unregisterVi = registerLocaleCatalog('vi', {
      'team.ui.model': 'Mô hình',
      'team.ui.thinking': 'Mức suy luận',
      'team.settings.choiceFor': '{label} cho {agent}',
    });
    try {
      setLocale('vi');
      const container = mount(
        createElement(TeamAgentModelsView, {
          scope: 'repository',
          agents: [{ ...baseRow, fromHost: true }],
          models: [{ value: 'openai-codex/gpt-5.6', label: 'GPT-5.6', group: 'OpenAI' }],
          thinkingLevels: ['off', 'high'],
          drafts: {},
          saved: true,
          onDraft: vi.fn(),
          onSave: vi.fn(),
          onDiscard: vi.fn(),
          onReload: vi.fn(),
        }),
      );

      // One shared Model choice trigger replaces the separate model and thinking selects.
      const choice = container.querySelector('[data-testid="agent-models-choice-pkg.reviewer"]');
      expect(choice?.getAttribute('aria-label')).toMatch(/^Mô hình cho pkg\.reviewer/);
      expect(container.querySelector('[data-testid="agent-models-model-pkg.reviewer"]')).toBeNull();
      expect(container.querySelector('[data-testid="agent-models-thinking-pkg.reviewer"]')).toBeNull();
      expect(container.textContent).toContain('Runs on openai-codex/gpt-5.6, from the Team defaults');
      expect(container.textContent).not.toContain('Runs on openai-codex/gpt-5.6, set here');
      expect(container.textContent).not.toContain('subagents.agents.pkg.reviewer');
      expect(container.textContent).toContain('From host');
      expect(container.querySelector('[data-testid="agent-models-saved"]')?.getAttribute('role')).toBe('status');
    } finally {
      while (roots.length > 0) act(() => roots.pop()!.unmount());
      unregisterVi();
    }
  });

  it('reads "Team default" while the agent model is unset and uses LoadingState while loading', () => {
    const onDraft = vi.fn();
    const container = mount(
      createElement(TeamAgentModelsView, {
        scope: 'host',
        agents: [baseRow],
        models: [],
        thinkingLevels: ['off', 'high'],
        drafts: {},
        onDraft,
        onSave: vi.fn(),
        onDiscard: vi.fn(),
        onReload: vi.fn(),
      }),
    );
    const choice = container.querySelector('[data-testid="agent-models-choice-pkg.reviewer"]');
    expect(choice?.textContent).toContain('Team default');

    const loading = mount(
      createElement(TeamAgentModelsView, {
        scope: 'host',
        agents: undefined,
        models: [],
        thinkingLevels: ['off', 'high'],
        drafts: {},
        onDraft,
        onSave: vi.fn(),
        onDiscard: vi.fn(),
        onReload: vi.fn(),
      }),
    );
    expect(loading.querySelector('[data-testid="agent-models-loading"]')?.getAttribute('data-slot')).toBe(
      'loading-state',
    );
  });
});

describe('TeamAgentModels controller', () => {
  it('clears dirty state when reverting to saved value, announces Saved on save, and skips reload on scope 409', async () => {
    const request = vi.fn(async (url: string) => {
      if (url.endsWith('/agents')) return Response.json({ agents: [{ name: 'pkg.agent', description: 'Checks' }] });
      if (url === '/api/plugins/po/models') return Response.json({ models: [] });
      return Response.json({
        repoRoot: '',
        values: {
          'subagents.agents.pkg.agent.model': { value: 'a/one', origin: 'host' },
        },
        hashes: { host: 'h1', repository: '' },
      });
    });
    const requestWithStepUp = vi.fn(async () => Response.json({}));

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(createElement(TeamAgentModels, { scope: 'host', request, requestWithStepUp }));
    });

    const row = () => container.querySelector('[data-testid="agent-models-row-pkg.agent"]');
    const click = async (testId: string) =>
      act(async () => {
        (container.querySelector(`[data-testid="${testId}"]`) as HTMLButtonElement).click();
      });
    expect(container.querySelector('[data-testid="agent-models-choice-pkg.agent"]')?.textContent).toContain('one');

    await click('agent-models-reset-pkg.agent');
    expect(row()?.getAttribute('data-dirty')).toBe('true');

    // Reverting to the saved value clears Unsaved immediately.
    await click('agent-models-revert-pkg.agent');
    expect(row()?.getAttribute('data-dirty')).toBe('false');

    // Edit again and save -> announces Saved.
    await click('agent-models-reset-pkg.agent');
    await click('agent-models-save');
    expect(container.querySelector('[data-testid="agent-models-saved"]')?.textContent).toBe('Saved');

    // Scope 409 (no `hash`) does NOT trigger a stale reload.
    const readsBefore = request.mock.calls.length;
    requestWithStepUp.mockResolvedValueOnce(
      Response.json({ error: 'This key cannot be set at this scope.' }, { status: 409 }),
    );
    await click('agent-models-reset-pkg.agent');
    await click('agent-models-save');
    expect(request.mock.calls.length).toBe(readsBefore);
    expect(container.querySelector('[data-testid="agent-models-error"]')?.textContent).toContain(
      'This key cannot be set at this scope.',
    );
  });
});
