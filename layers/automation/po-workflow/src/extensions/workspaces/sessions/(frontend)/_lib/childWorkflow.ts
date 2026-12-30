import type {
  ChildConversationSpec,
  ChildGuidanceSendOutcome,
  SessionLiveStatus,
  WebPluginSlotProps,
} from '@agimon-ai/po-core/web';

import type { WorkflowRunView } from '../../../../../types/webWorkflows';
import { splitHostQualifiedId } from './workflowActivity';
import { recoverPrompt, recoverTargetSession } from './workflowRunPresentation';

type Translate = (key: string, fallback: string, vars?: Record<string, string | number>) => string;
type Conflict = Extract<ChildGuidanceSendOutcome, { status: 'conflict' }>['code'];
export function refusalCode(status: number, data: unknown): Conflict | undefined {
  if (status !== 409 || !data || typeof data !== 'object' || !('code' in data)) return;
  const code = data.code;
  if (
    code === 'generation_changed' ||
    code === 'step_changed' ||
    code === 'not_agent_step' ||
    code === 'not_owner_session'
  )
    return code;
  return undefined;
}
export function live(status?: SessionLiveStatus) {
  return status?.connection === 'connected' && status.freshness === 'live';
}
export function interactive(status?: SessionLiveStatus) {
  return live(status) && status?.authorization === 'interactive';
}
export function readable(status?: SessionLiveStatus) {
  return (
    status?.authorization === 'interactive' ||
    status?.authorization === 'read-only' ||
    status?.authorization === 'cached-authorized'
  );
}
export function dispatchRecovery(
  run: WorkflowRunView,
  props: Pick<
    WebPluginSlotProps,
    'sessionId' | 'ownerLiveStatus' | 'resolveSessionLiveStatus' | 'canInteract' | 'sendSessionFrame'
  >,
  t: Translate,
) {
  const owner = recoverTargetSession(run);
  if (
    !owner ||
    owner !== props.sessionId ||
    run.ownerLive === false ||
    run.canControl === false ||
    props.canInteract !== true ||
    !interactive(props.ownerLiveStatus) ||
    (props.resolveSessionLiveStatus && !interactive(props.resolveSessionLiveStatus(owner)))
  )
    return t('workflow.ui.recoveryBlocked', 'Owner unavailable or not authorized. No prompt sent.');
  try {
    props.sendSessionFrame(owner, { type: 'prompt', message: recoverPrompt(run) });
  } catch {
    return t('workflow.ui.recoveryUncertain', 'Recovery dispatch unconfirmed. Check the owner conversation.');
  }
  return t('workflow.ui.recoverySent', 'Recovery prompt dispatched to {owner}', { owner });
}
export type GuidanceResult = { result: { delivered: true } } | { error: string; code?: Conflict };
export async function guidance(send: () => Promise<GuidanceResult>, t: Translate): Promise<ChildGuidanceSendOutcome> {
  try {
    const result = await send();
    if ('result' in result && result.result.delivered === true) return { status: 'delivered' };
    if ('error' in result && result.code)
      return { status: 'conflict', code: result.code, error: result.error, requiresRefresh: true };
  } catch {
    /* Delivery may have succeeded before the connection failed. */
  }
  return {
    status: 'unconfirmed',
    notice: t('workflow.ui.deliveryUnconfirmed', 'Delivery unconfirmed. Check the step before sending again.'),
  };
}
/** Read the current owner channel again, not the render-time run captured by a retained callback. */
export function currentAgentStep(
  runs: readonly WorkflowRunView[],
  target: { workspace: string; runKey: string; job: string; step?: string },
  session: string,
) {
  const run = runs.find((r) => r.workspace === target.workspace && (r.routeKey ?? r.runKey) === target.runKey);
  const steps = run?.jobs.find((job) => job.name === target.job)?.steps;
  const step = target.step === undefined ? steps?.at(-1) : steps?.find((s) => s.name === target.step);
  return run?.stage === 'running' &&
    step?.status === 'running' &&
    step.ref?.kind === 'session' &&
    step.ref.id === session
    ? run
    : undefined;
}
export function stepSpec(
  props: WebPluginSlotProps,
  session: string,
  run: WorkflowRunView | undefined,
  currentRun: () => WorkflowRunView | undefined,
  name: string,
  shortId: string,
  footer: ChildConversationSpec['footer'],
  send: (text: string, id: string) => Promise<GuidanceResult>,
  refresh: () => void,
  t: Translate,
): ChildConversationSpec {
  const owner = props.sessionId;
  const expected = run?.runId;
  const generation = props.ownerLiveStatus?.authGeneration;
  function permissions() {
    const ownerNow = owner ? props.resolveSessionLiveStatus?.(owner) : undefined;
    const stepNow = props.resolveSessionLiveStatus?.(session);
    const ownerCanRead =
      !!owner &&
      generation !== undefined &&
      readable(props.ownerLiveStatus) &&
      readable(ownerNow) &&
      ownerNow?.authGeneration === generation;
    const stepCanRead = readable(stepNow) && stepNow?.authGeneration === generation;
    const allowed = ownerCanRead && stepCanRead;
    const latest = currentRun();
    const running = !!latest && latest.runId === expected;
    const ownerCanControl =
      ownerCanRead &&
      interactive(props.ownerLiveStatus) &&
      interactive(ownerNow) &&
      !!expected &&
      running &&
      latest.ownerSessionId === owner &&
      latest.canControl !== false &&
      latest.ownerLive !== false &&
      run?.ownerSessionId === owner &&
      run.canControl !== false &&
      run.ownerLive !== false;
    const control = ownerCanControl && stepCanRead && live(stepNow) && stepNow?.authorization !== 'cached-authorized';
    return { allowed, control, running: running && allowed && live(ownerNow) && live(stepNow) };
  }
  const { allowed, control, running } = permissions();
  return {
    source: { kind: 'session', sessionId: session },
    identity: { name, shortId, detail: allowed ? run?.displayName : undefined },
    status: running
      ? { tone: 'running', live: true, label: t('workflow.dynamic.state.running', 'Running') }
      : undefined,
    footer: allowed ? footer : undefined,
    primaryAction:
      allowed && props.openSession
        ? {
            label: t('workflow.ui.openSession', 'Open session'),
            onPress: () => {
              if (permissions().allowed) props.openSession?.(session);
            },
          }
        : undefined,
    steer:
      control && expected && owner && run
        ? {
            draftTarget: {
              kind: 'yaml-step',
              hostId: splitHostQualifiedId(owner)?.hostId ?? 'local',
              key: JSON.stringify([run.workspace, run.routeKey ?? run.runKey, expected, session]),
            },
            placeholder: t('workflow.ui.steerPlaceholder', 'Send guidance to the running step…'),
            send: async (text) => {
              if (!permissions().control)
                return {
                  status: 'unavailable',
                  reason: t('workflow.ui.guidanceBlocked', 'Access changed. Guidance was not sent.'),
                };
              return guidance(() => send(text, expected), t);
            },
            onRefreshConflict: () => {
              if (permissions().allowed) refresh();
            },
          }
        : undefined,
    readOnly: control ? undefined : { reason: t('workflow.ui.viewActivity', 'Viewing agent activity') },
  };
}
