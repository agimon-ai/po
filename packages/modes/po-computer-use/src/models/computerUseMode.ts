import type { PoToolRestriction } from '@agimon-ai/po-core/toolSurface';
import type { ModeState } from '@agimon-ai/po-mode';

import { COMPUTER_USE_TOOL_NAMES } from '../constants/computerUse';
import type { ComputerUseSessionView } from '../types/computerUseApi';
export function modeState(state?: ComputerUseSessionView, enabled = false): ModeState {
  const phase = state?.phase ?? 'inactive';
  const running = phase !== 'inactive' && phase !== 'failed';
  const modeEnabled = enabled || running;
  const activation = modeEnabled
    ? phase === 'stopping'
      ? 'deactivating'
      : phase === 'awaiting_confirmation' || phase === 'activating'
        ? 'activating'
        : 'active'
    : 'inactive';
  return {
    activation,
    condition:
      phase === 'failed'
        ? 'failed'
        : phase === 'awaiting_confirmation' || phase === 'activating' || phase === 'stopping'
          ? 'queued'
          : 'ready',
    ...(modeEnabled && phase === 'inactive' ? { detail: 'Po asks before it takes control' } : {}),
    ...(phase === 'awaiting_confirmation' || phase === 'activating' ? { detail: 'starting computer use' } : {}),
    actions: [
      {
        id: 'activate',
        enabled: !modeEnabled,
        ...(!modeEnabled ? {} : { disabledReason: 'Computer use is already enabled.' }),
      },
      {
        id: 'deactivate',
        enabled: modeEnabled,
        ...(modeEnabled ? {} : { disabledReason: 'Computer use is not enabled.' }),
      },
      { id: 'doctor', enabled: true },
    ],
  };
}

/**
 * Hides the computer-use tools while the mode is off.
 *
 * The arbiter starts from every registered tool, so an active mode only has to
 * return the list untouched: nothing has to add the tools back.
 */
export function computerUseRestriction(active: boolean): PoToolRestriction {
  const owned = new Set<string>(COMPUTER_USE_TOOL_NAMES);
  return (incoming) => (active ? incoming : incoming.filter((name) => !owned.has(name)));
}
