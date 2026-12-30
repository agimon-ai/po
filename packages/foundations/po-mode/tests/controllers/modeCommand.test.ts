import { describe, expect, it, vi } from 'vitest';

import type { ModeActionRequest, ModeCatalogService, ModeRecord } from '../../src/exports';
import { actionsFor, executeModeCommand, matchMode, type ExecuteModeCommandOptions } from '../../src/services/command';

function record(overrides: {
  id: string;
  label: string;
  activation?: ModeRecord['state']['activation'];
  actions?: ModeRecord['descriptor']['actions'];
  availability?: ModeRecord['state']['actions'];
}): ModeRecord {
  return {
    descriptor: {
      source: '@agimon-ai/test',
      id: overrides.id,
      label: overrides.label,
      description: `${overrides.label} mode.`,
      order: 10,
      actions: overrides.actions ?? [
        { id: 'toggle', label: 'Toggle', description: 'Flip it.', contexts: ['tui', 'headless'], parameters: [] },
      ],
    },
    state: {
      activation: overrides.activation ?? 'inactive',
      condition: 'ready',
      actions: overrides.availability ?? [],
    },
    ownerGeneration: 'gen-1',
    registrationId: 'reg-1',
    stateRevision: 1,
  };
}

interface RegisteredCommand {
  handler: typeof executeModeCommand;
}

function harness(records: ModeRecord[], selectAnswers: Array<string | undefined> = []) {
  const invoke = vi.fn(async (request: ModeActionRequest) => ({
    operationId: request.operationId,
    catalogRevision: 2,
    mode: records[0],
    message: undefined,
  }));
  const catalog = { list: () => records, invoke } as unknown as ModeCatalogService;
  const notify = vi.fn();
  const select = vi.fn(async () => selectAnswers.shift());
  const input = vi.fn(async () => 'typed');
  const confirm = vi.fn(async () => true);
  const ctx: ExecuteModeCommandOptions = {
    catalog,
    kind: 'headless',
    ui: { notify, select, input, confirm },
  };
  return {
    command: { handler: executeModeCommand } as RegisteredCommand,
    ctx,
    notify,
    select,
    input,
    confirm,
    invoke,
  };
}

it('does not announce the outgoing mode as a settled command result', async () => {
  const mode = record({ id: 'help', label: 'Help' });
  const { ctx, invoke, notify } = harness([mode]);
  invoke.mockImplementationOnce(async (request) => ({
    operationId: request.operationId,
    catalogRevision: 2,
    mode,
    message: undefined,
    switchId: 'pending',
  }));
  await executeModeCommand('help toggle', ctx);
  expect(invoke).toHaveBeenCalledOnce();
  expect(notify).not.toHaveBeenCalled();
});

describe('suggested string arguments', () => {
  function suggested(choices = [{ label: 'Saved', value: 'saved-value' }], closed?: boolean) {
    return record({
      id: 'plan',
      label: 'Plan',
      actions: [
        {
          id: 'configure',
          label: 'Configure',
          description: 'Configure it.',
          contexts: ['headless'],
          parameters: [{ name: 'profile', label: 'Profile', kind: 'string', required: true }],
        },
      ],
      availability: [
        {
          id: 'configure',
          enabled: true,
          suggestions: [{ parameter: 'profile', choices, ...(closed === undefined ? {} : { closed }) }],
        },
      ],
    });
  }

  it('uses the suggested value, not its label, before invoking', async () => {
    const { ctx, select, input, invoke } = harness([suggested()], ['Saved']);
    await executeModeCommand('plan configure', ctx);
    expect(select).toHaveBeenCalledWith('Configure: Profile', ['Saved', 'Type a new Profile…']);
    expect(input).not.toHaveBeenCalled();
    expect(invoke.mock.calls[0]?.[0].arguments).toEqual({ profile: 'saved-value' });
  });

  it('offers no free-text row when the suggestions are closed', async () => {
    const { ctx, select, input, invoke } = harness([suggested(undefined, true)], ['Saved']);
    await executeModeCommand('plan configure', ctx);
    expect(select).toHaveBeenCalledWith('Configure: Profile', ['Saved']);
    expect(input).not.toHaveBeenCalled();
    expect(invoke.mock.calls[0]?.[0].arguments).toEqual({ profile: 'saved-value' });
  });
  it('keeps duplicate, suffix-shaped, and custom-entry labels distinct', async () => {
    const choices = ['Saved', 'Saved', 'Saved (2)', 'Type a new Profile…'].map((label, index) => ({
      label,
      value: `value-${index}`,
    }));
    for (let index = 0; index < choices.length; index++) {
      const { ctx, select, invoke } = harness([suggested(choices)]);
      select.mockImplementationOnce(async (_title?: string, options?: readonly string[]) => {
        expect(new Set(options).size).toBe(options?.length);
        expect(options?.at(-1)).toBe('Type a new Profile…');
        return options?.[index];
      });
      await executeModeCommand('plan', ctx);
      expect(invoke.mock.calls[0]?.[0].arguments).toEqual({ profile: `value-${index}` });
    }
  });

  it('allows typing a value outside the suggestions', async () => {
    const { ctx, input, invoke } = harness([suggested()], ['Type a new Profile…']);
    await executeModeCommand('plan', ctx);
    expect(input).toHaveBeenCalledWith('Configure: Profile', '');
    expect(invoke.mock.calls[0]?.[0].arguments).toEqual({ profile: 'typed' });
  });

  it.each([undefined, '', 'unexpected selection'])('cancels a picker without invoking: %s', async (answer) => {
    const { ctx, input, invoke, notify } = harness([suggested()], [answer]);
    await executeModeCommand('plan', ctx);
    expect(input).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  it.each([undefined, ''])('cancels custom input without invoking: %s', async (answer) => {
    const { ctx, invoke, notify } = harness([suggested()], ['Type a new Profile…']);
    ctx.ui.input = vi.fn(async () => answer);
    await executeModeCommand('plan', ctx);
    expect(invoke).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  it('uses the original input flow for empty or unmatched suggestions', async () => {
    for (const entry of [suggested([]), suggested()]) {
      if (entry.state.actions[0].suggestions?.[0].choices.length) {
        entry.state.actions[0].suggestions[0].parameter = 'other';
      }
      const { ctx, select, input, invoke } = harness([entry]);
      await executeModeCommand('plan', ctx);
      expect(select).not.toHaveBeenCalled();
      expect(input).toHaveBeenCalledOnce();
      expect(invoke.mock.calls[0]?.[0].arguments).toEqual({ profile: 'typed' });
    }
  });

  it('does not invoke while the person is choosing, even past the owner timeout', async () => {
    vi.useFakeTimers();
    try {
      const { ctx, select, invoke } = harness([suggested()]);
      let resolve: (value: string) => void = () => {};
      select.mockReturnValueOnce(
        new Promise<string>((done) => {
          resolve = done;
        }),
      );
      const pending = executeModeCommand('plan', ctx);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(invoke).not.toHaveBeenCalled();
      resolve('Saved');
      await pending;
      expect(invoke).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('the /mode command', () => {
  it('matches modes by id, label, and id stem', () => {
    const records = [record({ id: 'loop.active', label: 'Loop' }), record({ id: 'plan', label: 'Plan' })];
    expect(matchMode(records, 'plan')?.descriptor.id).toBe('plan');
    expect(matchMode(records, 'Loop')?.descriptor.id).toBe('loop.active');
    expect(matchMode(records, 'loop')?.descriptor.id).toBe('loop.active');
    expect(matchMode(records, 'nope')).toBeUndefined();
  });

  it('filters actions by session kind and availability', () => {
    const entry = record({
      id: 'plan',
      label: 'Plan',
      actions: [
        { id: 'enter', label: 'Enter', description: 'On.', contexts: ['headless', 'tui'], parameters: [] },
        { id: 'tui-only', label: 'Menu', description: 'TUI.', contexts: ['tui'], parameters: [] },
        { id: 'blocked', label: 'Blocked', description: 'Off.', contexts: ['headless'], parameters: [] },
      ],
      availability: [{ id: 'blocked', enabled: false, disabledReason: 'busy' }],
    });
    expect(actionsFor(entry, 'headless').map((action) => action.id)).toEqual(['enter']);
    expect(actionsFor(entry, 'tui').map((action) => action.id)).toEqual(['enter', 'tui-only']);
  });

  it('invokes the single action of a named mode outright', async () => {
    const { command, ctx, invoke, notify } = harness([record({ id: 'plan', label: 'Plan' })]);
    await command.handler('plan', ctx);
    expect(invoke).toHaveBeenCalledOnce();
    expect(invoke.mock.calls[0]?.[0]).toMatchObject({ actionId: 'toggle', mode: { id: 'plan' } });
    expect(notify).toHaveBeenCalledWith(expect.stringContaining('Plan is'), 'info');
  });

  it('asks which opt-in to use when a mode has several', async () => {
    const entry = record({
      id: 'plan',
      label: 'Plan',
      actions: [
        { id: 'enter', label: 'Enter', description: 'Read-only planning.', contexts: ['headless'], parameters: [] },
        {
          id: 'debug',
          label: 'Debug',
          description: 'Adaptive debug planning.',
          contexts: ['headless'],
          parameters: [],
        },
      ],
    });
    const { command, ctx, invoke, select } = harness([entry], ['Debug: Adaptive debug planning.']);
    await command.handler('plan', ctx);
    expect(select).toHaveBeenCalledOnce();
    expect(invoke.mock.calls[0]?.[0]).toMatchObject({ actionId: 'debug' });
  });

  it('lists the catalog for a bare /mode and honors a cancel', async () => {
    const records = [
      record({ id: 'plan', label: 'Plan', activation: 'active' }),
      record({ id: 'goal', label: 'Goal' }),
      record({ id: 'voice', label: 'Voice', activation: 'activating' }),
    ];
    const { command, ctx, invoke, select } = harness(records, [undefined]);
    await command.handler('', ctx);
    expect(select).toHaveBeenCalledWith('Modes (2 on)', [
      '[x] Plan: Plan mode.',
      '[ ] Goal: Goal mode.',
      '[x] Voice: Voice mode.',
    ]);
    expect(invoke).not.toHaveBeenCalled();
  });

  it('gathers required parameters before invoking', async () => {
    const entry = record({
      id: 'loop.active',
      label: 'Loop',
      actions: [
        {
          id: 'start',
          label: 'Start',
          description: 'Start a loop.',
          contexts: ['headless'],
          parameters: [
            { name: 'launcherId', label: 'Launcher', kind: 'string', required: true },
            { name: 'note', label: 'Note', kind: 'string', required: false },
          ],
        },
      ],
    });
    const { command, ctx, invoke, input } = harness([entry]);
    await command.handler('loop start', ctx);
    expect(input).toHaveBeenCalledOnce();
    expect(invoke.mock.calls[0]?.[0]).toMatchObject({ actionId: 'start', arguments: { launcherId: 'typed' } });
  });

  it('uses typed boolean and enum prompts before rejecting an invalid number', async () => {
    const entry = record({
      id: 'loop.active',
      label: 'Loop',
      actions: [
        {
          id: 'configure',
          label: 'Configure',
          description: 'Configure a loop.',
          contexts: ['headless'],
          parameters: [
            { name: 'enabled', label: 'Enabled', kind: 'boolean', required: true },
            {
              name: 'profile',
              label: 'Profile',
              kind: 'enum',
              required: true,
              choices: [
                { value: 'fast', label: 'Fast' },
                { value: 'safe', label: 'Safe' },
              ],
            },
            { name: 'limit', label: 'Limit', kind: 'number', required: true },
          ],
        },
      ],
    });
    const { command, ctx, confirm, select, input, notify, invoke } = harness([entry], ['Safe']);
    input.mockResolvedValueOnce('not-a-number');

    await command.handler('loop configure', ctx);

    expect(confirm).toHaveBeenCalledWith('Configure: Enabled', '');
    expect(select).toHaveBeenCalledWith('Configure: Profile', ['Fast', 'Safe']);
    expect(input).toHaveBeenCalledWith('Configure: Limit', '');
    expect(notify).toHaveBeenCalledWith('Limit must be a number.', 'warning');
    expect(invoke).not.toHaveBeenCalled();
  });
  it('says why a mode has nothing to run, in the mode own words', async () => {
    const voice = record({
      id: 'voice-auto',
      label: 'Voice',
      actions: [
        { id: 'activate', label: 'Activate', description: 'On.', contexts: ['tui', 'headless'], parameters: [] },
        { id: 'deactivate', label: 'Deactivate', description: 'Off.', contexts: ['tui', 'headless'], parameters: [] },
      ],
      availability: [
        { id: 'activate', enabled: false, disabledReason: 'Autonomous voice requires an interactive session.' },
        { id: 'deactivate', enabled: false, disabledReason: 'Autonomous voice requires an interactive session.' },
      ],
    });
    const { command, ctx, notify, invoke } = harness([voice]);

    await command.handler('voice-auto', ctx);

    // A bare "no actions available" leaves a cockpit user guessing; the reason
    // the mode published is what tells them to reach for the TUI instead.
    expect(notify).toHaveBeenCalledWith(
      'Voice has no actions available in this session. Autonomous voice requires an interactive session.',
      'warning',
    );
    expect(invoke).not.toHaveBeenCalled();
  });

  it('still names the mode when it published no reason', async () => {
    const quiet = record({
      id: 'quiet',
      label: 'Quiet',
      actions: [{ id: 'go', label: 'Go', description: 'On.', contexts: ['tui'], parameters: [] }],
    });
    const { command, ctx, notify } = harness([quiet]);

    await command.handler('quiet', ctx);

    expect(notify).toHaveBeenCalledWith('Quiet has no actions available in this session.', 'warning');
  });

  it('reports an unknown mode with what exists', async () => {
    const { command, ctx, invoke, notify } = harness([record({ id: 'plan', label: 'Plan' })]);
    await command.handler('warp', ctx);
    expect(invoke).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith(expect.stringContaining('No mode matches "warp"'), 'warning');
    expect(notify).toHaveBeenCalledWith(expect.stringContaining('Presets are selected with /preset.'), 'warning');
  });
});

it('translates command chrome with variable interpolation and falls back to English', async () => {
  const { ctx, notify } = harness([]);
  const { formatMessage } = await import('@agimon-ai/po-core/locale');
  ctx.t = (_key, fallback, vars) =>
    formatMessage(fallback === 'Modes are unavailable in this session.' ? '此会话中无法使用模式。' : fallback, vars);
  ctx.catalog = undefined;
  await executeModeCommand('', ctx);
  expect(notify).toHaveBeenLastCalledWith('此会话中无法使用模式。', 'warning');
  ctx.t = undefined;
  await executeModeCommand('', ctx);
  expect(notify).toHaveBeenLastCalledWith('Modes are unavailable in this session.', 'warning');
});
