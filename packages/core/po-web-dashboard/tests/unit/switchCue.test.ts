import { t } from '@agimon-ai/po-core/web';
import { expect, it } from 'vitest';

import type { TimelineEntry } from '../../src/web/lib/sessionModel';
import {
  liveSwitchNotice,
  type SettingsChange,
  switchActionable,
  switchCue,
  switchHistoryCue,
  switchTarget,
  switchDismissLabel,
} from '../../src/web/lib/switchCue';

const failed: SettingsChange = {
  id: 'switch',
  phase: 'failed',
  from: { mode: ['Chat'] },
  to: { mode: ['Plan'] },
  retryable: true,
};

it('only promises unchanged settings when a retry is available', () => {
  expect(switchCue(failed, t)).toBe('Couldn’t switch to Plan. Current settings unchanged.');
  expect(switchCue({ ...failed, retryable: false }, t)).toBe('Check current settings before trying again.');
});

it.each(['plan', 'plan:flavor'])('labels %s as Plan when added, removed or retained', (id) => {
  const plan = { mode: [id] };
  expect(switchCue({ ...failed, to: plan, phase: 'compacting', retryable: false }, t)).toBe(
    'Switching to Plan · Compacting context…',
  );
  expect(switchTarget({ ...failed, from: plan, to: { mode: [] } }, t)).toBe('Plan off');
  expect(switchTarget({ ...failed, from: plan, to: plan }, t)).toBe('Plan');
});

it('does not rewrite other mode or model identifiers', () => {
  expect(switchTarget({ ...failed, to: { mode: ['planning'], model: ['plan:flavor'] } }, t)).toBe(
    'planning, plan:flavor',
  );
});

it('labels voice-auto as Daily Work without rewriting the raw switch entry', () => {
  expect(switchCue({ ...failed, phase: 'complete', from: { mode: [] }, to: { mode: ['voice-auto'] } }, t)).toBe(
    'Daily Work turned on',
  );
  expect(switchCue({ ...failed, phase: 'complete', from: { mode: ['voice-auto'] }, to: { mode: [] } }, t)).toBe(
    'Daily Work turned off',
  );
  expect(switchHistoryCue({ switchId: 'sw-1', from: { mode: [] }, to: { mode: ['voice-auto'] } }, t)).toBe(
    'Daily Work turned on',
  );
  expect(switchTarget({ ...failed, from: { mode: [] }, to: { mode: ['voice-auto'] } }, t)).toBe('Daily Work');
});

it.each([
  ['waiting', 'Turning off Goal · Applies after the current step'],
  ['compacting', 'Turning off Goal · Compacting context…'],
  ['complete', 'Goal turned off'],
] as const)('describes the changed mode during %s', (phase, expected) => {
  expect(switchCue({ ...failed, phase, from: { mode: ['help', 'goal'] }, to: { mode: ['help'] } }, t)).toBe(expected);
});

it('distinguishes a restart with no change from partial recovery and names the read-back value', () => {
  const change = {
    ...failed,
    from: { preset: ['copilot'] },
    to: { preset: ['review'] },
    held: true,
    restored: true,
    retryable: false,
  };
  expect(switchCue(change, t, 1)).toContain('interrupted by a restart. Now using copilot. 1 message waiting.');
  expect(switchDismissLabel(change, t)).toBe('Keep copilot and send');
  const partial = { ...change, actual: { preset: ['review'] } };
  expect(switchCue(partial, t, 2)).toContain('Some settings changed. Now using review. 2 messages waiting.');
  expect(switchDismissLabel(partial, t)).toBe('Send with these settings');
});

it('names both the applied and failed axes before releasing a partial switch', () => {
  const change = {
    ...failed,
    from: { preset: ['copilot'], model: ['small'] },
    to: { preset: ['review'], model: ['large'] },
    failedAxes: ['model'],
    actual: { preset: ['review'], model: ['small'] },
    retryable: false,
  };
  expect(switchCue(change, t)).toContain('Some settings changed. Now using review, small.');
});

it('names Plan once when the mode carries both plan and its variant', () => {
  const change: SettingsChange = {
    id: 'plan',
    phase: 'complete',
    from: { mode: [] },
    to: { mode: ['plan', 'plan:high'], model: ['vertex-gemini/gemini-4-neon'], thinking: ['high'] },
    retryable: false,
  };
  expect(switchCue(change, t)).toBe('Switched to Plan, vertex-gemini/gemini-4-neon, Thinking: high');
  expect(switchCue({ ...change, to: { mode: ['plan', 'plan:high'] } }, t)).toBe('Plan turned on');
  expect(switchHistoryCue({ switchId: 'plan', from: change.from, to: { mode: ['plan', 'plan:high'] } }, t)).toBe(
    'Plan turned on',
  );
});

it('keeps the live notice only for an actionable switch with no history row', () => {
  const base: SettingsChange = { id: 's', phase: 'applying', from: {}, to: { fast: ['true'] }, retryable: false };
  const row: TimelineEntry = { kind: 'switch', id: 'switch:s', switchId: 's', from: {}, to: { fast: ['true'] } };
  expect(switchActionable(base)).toBe(true);
  expect(switchActionable({ ...base, phase: 'complete' })).toBe(false);
  expect(switchActionable({ ...base, phase: 'failed' })).toBe(true);
  expect(switchActionable({ ...base, phase: 'failed', resolution: 'dismissed' })).toBe(false);
  expect(liveSwitchNotice(base, [])).toBe(base);
  expect(liveSwitchNotice(base, [row])).toBeUndefined();
  expect(liveSwitchNotice({ ...base, phase: 'complete' }, [])).toBeUndefined();
  expect(liveSwitchNotice(undefined, [])).toBeUndefined();
});
