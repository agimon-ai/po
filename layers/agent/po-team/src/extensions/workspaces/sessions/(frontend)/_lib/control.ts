import type {
  ChildGuidanceSendOutcome,
  ChildStopOutcome,
  WebPluginSlotProps,
  t as Translate,
} from '@agimon-ai/po-core/web';

import type { SubagentRun, RunControlV2 } from '../../../../../types/webSubagents';
import { agentRunLabel } from './format';

export function canControl(host: Pick<WebPluginSlotProps, 'canInteract' | 'ownerLiveStatus' | 'surfaceVisible'>) {
  const status = host.ownerLiveStatus;
  return (
    host.canInteract === true &&
    host.surfaceVisible !== false &&
    (!status ||
      (status.authorization === 'interactive' && status.connection === 'connected' && status.freshness === 'live'))
  );
}
export function refusal(status: number, body: unknown) {
  if (status === 400) return 'invalid_request';
  if (status !== 409 || !body || typeof body !== 'object' || !('code' in body)) return undefined;
  return body.code === 'run_not_active' || body.code === 'run_busy' ? body.code : undefined;
}
export function guidanceOutcome(t: typeof Translate, state: unknown): ChildGuidanceSendOutcome {
  switch (state) {
    case 'delivered':
      return { status: 'delivered' };
    case 'resumed':
      return {
        status: 'resumed-on-legacy-server',
        notice: t('team.ui.control.resumed', 'The older server resumed this run.'),
      };
    case 'failed':
      return { status: 'rejected', error: t('team.ui.control.rejected', 'Guidance was not sent.') };
    default:
      return {
        status: 'unconfirmed',
        notice: t('team.ui.control.unknown', 'Delivery is unconfirmed. Check the run before sending again.'),
      };
  }
}
export function makeControls(
  t: typeof Translate,
  select: (sessionId: string) => { runs: SubagentRun[]; stopRequested: string[] },
  send: (sessionId: string, runId: string, message: string) => Promise<ChildGuidanceSendOutcome>,
  stop: (sessionId: string, runId: string) => Promise<ChildStopOutcome>,
  label: (run: SubagentRun, runs: SubagentRun[]) => string,
): RunControlV2 {
  const resolveTarget: RunControlV2['resolveTarget'] = ({ sessionId, identity, runId }) => {
    const { runs, stopRequested } = select(sessionId);
    if (!identity && !runId) return undefined;
    const matches = runs.filter(
      (r) =>
        (identity ? r.identity === identity : r.runId === runId) && (r.state === 'running' || r.state === 'queued'),
    );
    const run = matches[0];
    if (
      matches.length !== 1 ||
      !run ||
      (runId !== undefined && run.runId !== runId) ||
      stopRequested.includes(run.runId)
    )
      return undefined;
    return { sessionId, identity, runId: run.runId, label: label(run, runs), canSteer: run.canSteer !== false };
  };
  return {
    version: 2,
    resolveTarget,
    async steerWithOutcome(input) {
      if (!input.runId || !input.message.trim() || !input.canInteract() || !resolveTarget(input)?.canSteer)
        return guidanceOutcome(t, 'failed');
      return send(input.sessionId, input.runId, input.message.trim());
    },
    async stopWithOutcome(input) {
      if (!input.runId || !input.canInteract() || !resolveTarget(input))
        return { status: 'refused', error: t('team.ui.control.refused', 'Stop was not submitted.') };
      return stop(input.sessionId, input.runId);
    },
  };
}

/** A feed snapshot is immutable. Build its collision map once rather than sorting for every fleet row. */
export function runFormatter(shortIds: (ids: readonly string[]) => ReadonlyMap<string, string>) {
  const snapshots = new WeakMap<readonly SubagentRun[], ReadonlyMap<string, string>>();
  return (run: SubagentRun, runs: readonly SubagentRun[]) => {
    let ids = snapshots.get(runs);
    if (!ids) {
      ids = shortIds(runs.map((row) => row.runId));
      snapshots.set(runs, ids);
    }
    const shortId = ids.get(run.runId) ?? shortIds([...ids.keys(), run.runId]).get(run.runId)!;
    return { shortId, label: agentRunLabel(run) + ' ' + shortId };
  };
}
