import type {
  ChildGuidanceSendOutcome,
  ChildStopOutcome,
  SlotDeclaration,
  WebPluginSlotProps,
} from '@agimon-ai/po-core/web';

/**
 * po-team's `subagents.run-control` slot, declared by duck type like
 * `subagents.open-run`: a plugin can't import another feature package.
 */
export interface LegacyRunControl {
  version: 1;
  steer(input: {
    sessionId: string;
    identity: string;
    message: string;
  }): Promise<{ state: 'delivered' | 'failed' | 'pending'; message: string } | undefined>;
  stop(input: { sessionId: string; identity: string }): Promise<boolean>;
}

const subagentRunControlSlot: SlotDeclaration<LegacyRunControl> = {
  slot: 'subagents.run-control',
  parse(input) {
    if (typeof input !== 'object' || input === null) return null;
    const action = input as Partial<LegacyRunControl>;
    return action.version === 1 && typeof action.steer === 'function' && typeof action.stop === 'function'
      ? (action as LegacyRunControl)
      : null;
  },
};

export type RunLookup = { sessionId: string; identity?: string; runId?: string };
export type RunTarget = RunLookup & { runId: string; label: string; canSteer: boolean };
export interface RunControlV2 {
  version: 2;
  resolveTarget(input: RunLookup): RunTarget | undefined;
  steerWithOutcome(
    input: RunTarget & { message: string; canInteract: () => boolean },
  ): Promise<ChildGuidanceSendOutcome>;
  stopWithOutcome(input: RunTarget & { canInteract: () => boolean }): Promise<ChildStopOutcome>;
}
export function parseV2(input: unknown): RunControlV2 | null {
  if (!input || typeof input !== 'object') return null;
  const action = input as Partial<RunControlV2>;
  return action.version === 2 &&
    typeof action.resolveTarget === 'function' &&
    typeof action.steerWithOutcome === 'function' &&
    typeof action.stopWithOutcome === 'function'
    ? (action as RunControlV2)
    : null;
}

export type SubagentRunControl = LegacyRunControl | RunControlV2;
const slotV2: SlotDeclaration<RunControlV2> = { slot: 'subagents.run-control', parse: parseV2 };
export function subagentRunControl(
  props: Pick<WebPluginSlotProps, 'sessionId' | 'slotData'>,
): SubagentRunControl | undefined {
  if (!props.sessionId) return undefined;
  const current = props.slotData?.(slotV2)?.find((row) => row.data.version === 2)?.data;
  return current ?? props.slotData?.(subagentRunControlSlot)?.[0]?.data;
}

export function canControlRun(host: Pick<WebPluginSlotProps, 'canInteract' | 'surfaceVisible' | 'ownerLiveStatus'>) {
  const status = host.ownerLiveStatus;
  return (
    host.canInteract === true &&
    host.surfaceVisible !== false &&
    (!status ||
      (status.connection === 'connected' && status.authorization === 'interactive' && status.freshness === 'live'))
  );
}
