import { PoProtocolError, RELOADING } from '@agimon-ai/po-contract';
import type { PoHeadlessHostService, SessionSwitchRequest } from '@agimon-ai/po-core/headless';
import { expect, it, vi } from 'vitest';

import { requestModeSwitch } from '../src/services/modeDefinition';

it.each([true, false])('accepts only committed retirement for enabled=%s', async (enabled) => {
  const state = { mode: enabled ? [] : ['goal'] };
  let change!: SessionSwitchRequest;
  const changeSelection = vi.fn();
  const host = {
    context: {
      selection: { state },
      session: {
        settingsSwitch: {
          isApplying: () => false,
          request: (item: SessionSwitchRequest) => {
            change = item;
          },
        },
      },
    },
    changeSelection,
  } as unknown as PoHeadlessHostService;
  const retired = new PoProtocolError({ code: RELOADING, message: 'retired', reason: 'plugin-retired' });
  const owner = vi.fn(async () => {
    throw retired;
  });
  await requestModeSwitch(host, 'goal', enabled, owner);
  await expect(change.apply()).rejects.toBe(retired);
  const before = state.mode;
  owner.mockImplementationOnce(async () => {
    state.mode = enabled ? ['goal'] : [];
    throw new Error('wrapped', { cause: retired });
  });
  await change.apply();
  expect(changeSelection).not.toHaveBeenCalled();
  state.mode = before;
  const reload = new PoProtocolError({ code: RELOADING, message: 'reload' });
  owner.mockImplementationOnce(async () => {
    state.mode = enabled ? ['goal'] : [];
    throw reload;
  });
  await expect(change.apply()).rejects.toBe(reload);
  expect(changeSelection).toHaveBeenCalledOnce();
});
it('sends explicit removal when reversing an activation that has not committed yet', async () => {
  const request = vi.fn();
  const host = {
    context: {
      selection: { state: { mode: [] } },
      session: { settingsSwitch: { hasActive: () => true, isApplying: () => false, request } },
    },
  } as unknown as PoHeadlessHostService;
  await requestModeSwitch(host, 'help', false, vi.fn());
  expect(request).toHaveBeenCalledWith(
    expect.objectContaining({ ops: { mode: { kind: 'patch', remove: ['help'] } }, irreversible: true }),
  );
});

it('validates the final mode set and compensates to the live modes on owner failure', async () => {
  let modes = ['help'];
  let change!: SessionSwitchRequest;
  const validateSelectionChange = vi.fn();
  const changeSelection = vi.fn();
  const owner = vi.fn(async () => {
    modes.push('trace');
    throw new Error('unavailable');
  });
  const host = {
    context: {
      get selection() {
        return { state: { mode: modes } };
      },
      session: {
        settingsSwitch: {
          isApplying: () => false,
          request: (item: SessionSwitchRequest) => {
            change = item;
          },
        },
      },
    },
    assertActive: vi.fn(),
    validateSelectionChange,
    changeSelection,
  } as unknown as PoHeadlessHostService;
  await requestModeSwitch(host, 'trace', true, owner);
  modes = ['plan'];
  await change.validate({ mode: ['plan', 'trace'] });
  expect(validateSelectionChange).toHaveBeenCalledWith({ axis: 'state', key: 'mode', values: ['plan', 'trace'] });
  await expect(change.apply()).rejects.toThrow('unavailable');
  expect(changeSelection).toHaveBeenCalledWith({ axis: 'state', key: 'mode', values: ['plan'] });
});

it('admits runtime-only actions and compensates only the failed owner toggle', async () => {
  let modes: string[] = [];
  let change!: SessionSwitchRequest;
  const changeSelection = vi.fn();
  const host = {
    context: {
      get selection() {
        return { state: { mode: modes } };
      },
      session: {
        settingsSwitch: {
          isApplying: () => false,
          request: (item: SessionSwitchRequest) => {
            change = item;
          },
        },
      },
    },
    changeSelection,
  } as unknown as PoHeadlessHostService;
  const intent = { key: 'runtime:voice', alwaysApply: true } as const;
  await requestModeSwitch(host, 'voice', false, vi.fn(), undefined, undefined, undefined, intent);
  expect(change).toMatchObject({ runtimeIntent: intent });
  await requestModeSwitch(
    host,
    'voice',
    true,
    async () => {
      modes = ['voice', 'help'];
      throw new Error('failed');
    },
    undefined,
    undefined,
    'pick',
    intent,
  );
  expect(change).toMatchObject({ requestId: 'pick', authority: 'mode:voice', runtimeIntent: intent });
  await expect(change.apply()).rejects.toThrow('failed');
  expect(changeSelection).toHaveBeenCalledWith({ axis: 'state', key: 'mode', values: ['help'] });
});
