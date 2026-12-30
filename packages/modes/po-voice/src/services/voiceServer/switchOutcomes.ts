import type { SessionSwitchAdmission, SessionSwitchCoordinator } from '@agimon-ai/po-core/headless';
import type { PoHubMediaRegistration } from '@agimon-ai/po-core/hubChannel';
import type { Static } from 'typebox';

import type { voiceControlV2Method } from '../../schemas/voiceControl';

type Outcome = NonNullable<Static<typeof voiceControlV2Method.output>['switchOutcome']>;
type Detail = ReturnType<NonNullable<SessionSwitchCoordinator['outcomeDetail']>>;

// The session owns this journal. Registration and connection IDs rotate on reconnect.
function callerKey(source: PoHubMediaRegistration) {
  const { originHostId, verifiedPrincipal, logicalDeviceId, instanceId } = source;
  if (!originHostId || !verifiedPrincipal || !logicalDeviceId || !instanceId)
    throw new Error('Voice caller unavailable.');
  return JSON.stringify([originHostId, verifiedPrincipal, logicalDeviceId, instanceId]);
}

export function createVoiceSwitchOutcomes() {
  const entries = new Map<string, { caller: string; outcome: Outcome }>();
  function lookup(source: PoHubMediaRegistration, requestId: string) {
    const entry = entries.get(requestId);
    if (!entry || entry.caller !== callerKey(source)) throw new Error('Unknown Voice switch request.');
    return { requestId, switchOutcome: structuredClone(entry.outcome) };
  }
  function begin(source: PoHubMediaRegistration, requestId: string) {
    const caller = callerKey(source);
    if (!requestId || entries.has(requestId)) throw new Error('Duplicate or invalid Voice switch request id.');
    // Match the coordinator journal bound, without evicting in-flight requests.
    if (entries.size >= 64) {
      const oldest = [...entries].find(([, entry]) => entry.outcome.terminalPhase);
      if (!oldest) throw new Error('Too many pending Voice switch requests.');
      entries.delete(oldest[0]);
    }
    const outcome: Outcome = { status: 'accepted', failedAxes: [], collapsed: false };
    entries.set(requestId, { caller, outcome });
    let awaitingSettlement = false;
    function fail() {
      if (outcome.terminalPhase) return;
      if (!outcome.id) outcome.status = 'rejected';
      outcome.terminalPhase = 'failed';
    }
    function observe(admission: SessionSwitchAdmission, detail: () => Detail) {
      outcome.id = admission.id;
      outcome.status = admission.disposition === 'started' ? 'accepted' : (admission.disposition ?? admission.status);
      outcome.collapsed = !!admission.collapsed;
      // An idle no-op still needs a runtime apply. Its caller records that result.
      if (admission.status === 'unchanged' && !admission.collapsed) return;
      awaitingSettlement = true;
      void admission.settled
        .then((result) => {
          if (outcome.terminalPhase) return;
          const entry = detail();
          const current = entry?.requestId === requestId && entry.id === admission.id ? entry : undefined;
          outcome.status = current?.status ?? outcome.status;
          outcome.collapsed = current?.collapsed ?? outcome.collapsed;
          outcome.terminalPhase = current?.terminalPhase ?? (result.phase === 'complete' ? 'complete' : 'failed');
          outcome.failedAxes = (current?.failedAxes ?? result.failedAxes ?? []).filter(
            (axis) => !axis.startsWith('runtime:'),
          );
        })
        .catch(fail);
    }
    return {
      requestId,
      observe,
      complete() {
        outcome.terminalPhase ??= 'complete';
      },
      fail() {
        // A status read can fail after admission. It cannot undo the switch.
        if (!awaitingSettlement) fail();
      },
      snapshot: () => ({ requestId, switchOutcome: structuredClone(outcome) }),
    };
  }
  return { begin, lookup };
}
