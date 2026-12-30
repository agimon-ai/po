import type { SessionSwitchAxis, SessionSwitchValues } from '@agimon-ai/po-core/headless';

import type { SessionState } from './sessionModel';
import { switchPending } from './switchCue';

/** True while the server reports an operation; before the first lifecycle snapshot the stream flag decides. */
export function isSessionBusy(state: Pick<SessionState, 'lifecycle' | 'streaming'>): boolean {
  return state.lifecycle === null ? state.streaming : state.lifecycle.operation !== null;
}

/** One full-set request per changed axis, so repeated edits converge instead of toggling. */
export interface EffectiveSettingsRequest {
  readonly axis: SessionSwitchAxis;
  readonly kind: 'set';
  readonly values: readonly string[];
}

export interface EffectiveSettings {
  /** What the person should see: committed, then the pending switch target, then local edits. */
  readonly values: SessionSwitchValues;
  /** Axes the local overlay changes relative to committed plus the pending target. */
  readonly requests: readonly EffectiveSettingsRequest[];
}

function committedFromState(state: SessionState): SessionSwitchValues {
  const change = state.settingsSwitch;

  return {
    fast: [String(state.fastMode)],
    ...(state.agent === null
      ? {}
      : {
          model: [`${state.agent.provider}/${state.agent.model}`],
          ...(state.agent.thinkingLevel ? { thinking: [state.agent.thinkingLevel] } : {}),
        }),
    ...(change !== undefined && switchPending(change) ? change.from : {}),
  };
}

function sameValues(left: readonly string[] | undefined, right: readonly string[]): boolean {
  return left !== undefined && left.length === right.length && left.every((value, index) => value === right[index]);
}

/**
 * A switch lists the selected modes only. A mode that is on without being selected, such as a Live voice call,
 * is not in that list and keeps the state its own package reports.
 */
function unselectedModes(change: SessionState['settingsSwitch'], committed: readonly string[] | undefined): string[] {
  const from = change?.from.mode;
  if (!change || !from || !committed) return [];
  const known = new Set([
    ...from,
    ...(change.to.mode ?? []),
    ...(change.actual?.mode ?? []),
    ...(change.queued?.to.mode ?? []),
  ]);
  return committed.filter((id) => !known.has(id));
}

/**
 * Merges committed settings, the in-flight switch target, and local edits not yet echoed by the server.
 * `committed` overrides the values read from state when the caller knows them better (for example preset or domains).
 */
export function selectEffectiveSettings(
  state: SessionState,
  localOverlay: SessionSwitchValues = {},
  committed?: SessionSwitchValues,
): EffectiveSettings {
  const change = state.settingsSwitch;
  const target: SessionSwitchValues = {
    ...(!committed || state.settingClient?.enabled ? committedFromState(state) : {}),
    ...committed,
    ...(change !== undefined && switchPending(change) ? change.to : {}),
  };
  if (change?.phase === 'failed') Object.assign(target, change.actual);
  if (change?.phase === 'complete' && state.settingClient?.enabled) Object.assign(target, change.actual ?? change.to);
  Object.assign(target, change?.queued?.to);
  const kept = unselectedModes(change, committed?.mode);
  if (kept.length) target.mode = [...new Set([...kept, ...(target.mode ?? [])])];
  if (state.settingClient?.enabled) {
    const modes = new Set(target.mode);
    for (const [key, intent] of Object.entries(state.settingClient.intents)) {
      if (key.startsWith('mode:')) {
        const id = key.slice(5);
        if (intent.values.length) modes.add(id);
        else modes.delete(id);
        target.mode = [...modes];
      } else target[key as SessionSwitchAxis] = intent.values;
    }
    const caps = state.settingClient.capabilities;
    if (caps && caps.model === target.model?.[0]) {
      if (!caps.fast) target.fast = ['false'];
      const level = target.thinking?.[0];
      if (level && caps.levels.length && !caps.levels.includes(level))
        target.thinking = [clampThinking(level, caps.levels)];
    }
  }
  const requests: EffectiveSettingsRequest[] = [];
  for (const [axis, values] of Object.entries(localOverlay) as [SessionSwitchAxis, string[] | undefined][]) {
    if (values === undefined || sameValues(target[axis], values)) continue;
    requests.push({ axis, kind: 'set', values: [...values] });
  }
  const values: SessionSwitchValues = { ...target };
  for (const { axis, values: next } of requests) values[axis] = [...next];
  return { values, requests };
}

export function clampThinking(level: string, levels: string[]) {
  const order = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
  return levels.find((l) => order.indexOf(l) >= order.indexOf(level)) ?? levels.at(-1) ?? level;
}
