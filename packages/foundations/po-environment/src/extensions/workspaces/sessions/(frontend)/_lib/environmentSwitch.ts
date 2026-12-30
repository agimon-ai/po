import type { defineHostStore, defineSessionStore, WebPluginRuntime } from '@agimon-ai/po-core/web';

import {
  ACCOUNT_CHANGES,
  type AccountChange,
  ENVIRONMENT_SESSION_CHANNEL,
  type EnvironmentSessionView,
  type EnvironmentSettingsProfile,
  type EnvironmentSwitchRequest,
} from '../../../../../types/environmentSettings';
import { recordSwitch, unresolved, type SwitchRecovery } from './switchRecovery';

type Runtime = Pick<WebPluginRuntime, 'invokeServerMethod' | 'onHubConnected' | 'localSessionId'> & {
  environmentSwitchRecovery?: SwitchRecovery;
};
type Attempt = {
  recoveryScope?: string;
  request: EnvironmentSwitchRequest;
  previous: string | null;
  phase: 'sending' | 'checking' | 'unknown' | 'busy' | 'stale' | 'forbidden' | 'retry' | 'done';
  generation?: number;
};
// Keep the request independent of channel subscriptions: closing an unfocused
// card releases its snapshot but must not turn an uncertain write into a retry.
export function createEnvironmentSession(host: typeof defineHostStore, session: typeof defineSessionStore) {
  const runtime = host<Runtime | undefined>(undefined);
  const attempts = session<Attempt | undefined>(undefined);
  const environmentSession = session<EnvironmentSessionView>({ profiles: [] });
  const environmentChannel = environmentSession.channel<EnvironmentSessionView>({
    channel: ENVIRONMENT_SESSION_CHANNEL,
    parse(input) {
      if (!isRecord(input) || !Array.isArray(input.profiles)) return null;
      const active = profileOf(input.active);
      const fallback = profileOf(input.default);
      return {
        ...(typeof input.recoveryScope === 'string' ? { recoveryScope: input.recoveryScope } : {}),
        profiles: input.profiles.map(profileOf).filter((profile) => profile !== undefined),
        ...(active ? { active } : {}),
        ...(fallback ? { default: fallback } : {}),
        ...(input.source === 'default' || input.source === 'session' ? { source: input.source } : {}),
        ...(Number.isSafeInteger(input.generation) ? { generation: input.generation as number } : {}),
        ...(input.pending === true ? { pending: true } : {}),
        ...(typeof input.error === 'string' && input.error !== '' ? { error: input.error } : {}),
      };
    },
    reduce(current, next) {
      return next.recoveryScope === current.recoveryScope &&
        next.generation !== undefined &&
        current.generation !== undefined &&
        next.generation < current.generation
        ? current
        : next;
    },
  });
  function current(id: string) {
    return attempts.select(attempts.store.state, id);
  }
  function localId(bound: Runtime, id: string) {
    try {
      // Dashboard transport resolves the qualified mount, not IDs embedded in input.
      // Only canonical host UUID prefixes reserve a namespace on web.
      return bound.localSessionId?.(id) ?? id.replace(/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}[/](?=.)/iu, '');
    } catch {
      return;
    }
  }
  function startEnvironmentRuntime(bound: Runtime) {
    runtime.update(() => bound);
    // Storage is not routing authority. Wait for this host's admitted session
    // snapshot, then use the live mount and re-resolve its local session ID.
    const storage = bound.environmentSwitchRecovery;
    const saved = new Set(storage ? unresolved(storage) : []);
    function restore() {
      if (runtime.store.state !== bound) return;
      for (const id of Object.keys(attempts.store.state)) {
        const view = environmentSession.store.state[id];
        const attempt = current(id);
        if (view?.active && attempt?.recoveryScope && view.recoveryScope !== attempt.recoveryScope) attempts.drop(id);
      }
      for (const row of saved) {
        const { id, recoveryScope, sessionId, requestId, profileId, expectedGeneration, previous } = row;
        const view = environmentSession.select(environmentSession.store.state, id);
        if (view.recoveryScope !== recoveryScope || current(id) || localId(bound, id) !== sessionId) continue;
        saved.delete(row);
        void send(id, {
          recoveryScope,
          request: { sessionId, requestId, profileId, expectedGeneration },
          previous,
          phase: 'checking',
        });
      }
    }
    const subscription = environmentSession.store.subscribe(restore);
    restore();
    const stop = bound.onHubConnected(() => {
      for (const id of Object.keys(attempts.store.state)) if (current(id)?.phase === 'unknown') void check(id);
    });
    return () => {
      subscription.unsubscribe();
      stop();
      if (runtime.store.state === bound) {
        runtime.update(() => undefined);
        attempts.reset();
        environmentSession.reset();
      }
    };
  }
  function check(id: string) {
    const attempt = current(id);
    if (attempt?.phase !== 'unknown') return;
    return send(id, { ...attempt, phase: 'checking' });
  }
  async function send(id: string, attempt: Attempt) {
    const { request, phase, recoveryScope } = attempt;
    const storage = runtime.store.state?.environmentSwitchRecovery;
    if (storage && recoveryScope && phase === 'sending')
      recordSwitch(storage, id, recoveryScope, request, attempt.previous, false);
    attempts.update(id, () => attempt);
    const { sessionId, requestId } = request;
    let result: unknown;
    try {
      result = await runtime.store.state?.invokeServerMethod({
        mount: { scope: 'session', sessionId: id },
        service: 'environment',
        method: phase === 'sending' ? 'switch' : 'readSwitch',
        input: phase === 'sending' ? request : { sessionId, requestId },
      });
    } catch {
      return recoverUnconfirmedSwitch();
    }
    if (current(id) !== attempt) return;
    function finish(next: Attempt['phase'], generation?: number) {
      if (storage && recoveryScope && next !== 'unknown')
        recordSwitch(storage, id, recoveryScope, request, attempt.previous, true);
      attempts.update(id, () => ({ ...attempt, phase: next, generation }));
    }
    if (isRecord(result) && result.sessionId === sessionId && result.requestId === requestId) {
      if (
        result.ok === true &&
        result.profileId === request.profileId &&
        typeof result.generation === 'number' &&
        Number.isSafeInteger(result.generation) &&
        result.generation > request.expectedGeneration
      )
        return finish('done', result.generation);
      if (result.ok === false) {
        if (result.error === 'forbidden' || result.error === 'busy' || result.error === 'stale')
          return finish(result.error);
        if (phase === 'checking' && result.error === 'notFound') return finish('retry');
      }
    }
    return recoverUnconfirmedSwitch();

    function recoverUnconfirmedSwitch(): Promise<void> | void {
      if (current(id) !== attempt) return;
      // A lost reply may hide a committed switch. Read its receipt once, never replay the write.
      if (phase === 'sending') return send(id, { ...attempt, phase: 'checking' });
      finish('unknown');
    }
  }
  function pick(id: string, profileId: string | null, expectedGeneration: number, canInteract: boolean) {
    const view = environmentSession.select(environmentSession.store.state, id);
    const last = current(id);
    const bound = runtime.store.state;
    if (
      !bound ||
      !canInteract ||
      view.pending ||
      view.error ||
      !view.source ||
      !view.active ||
      view.generation !== expectedGeneration ||
      (last && ['sending', 'checking', 'unknown'].includes(last.phase))
    )
      return;
    const previous = view.source === 'default' ? null : view.active.id;
    if (previous === profileId || (profileId !== null && !view.profiles.some((profile) => profile.id === profileId)))
      return;
    const sessionId = localId(bound, id);
    if (!sessionId) return;
    const requestId =
      Date.now().toString(36) + '-' + Math.random().toString(36).slice(2) + '-' + Math.random().toString(36).slice(2);
    return send(id, {
      recoveryScope: view.recoveryScope,
      request: { sessionId, requestId, profileId, expectedGeneration },
      previous,
      phase: 'sending',
    });
  }
  async function preview(
    id: string,
    profileId: string | null,
    expectedGeneration: number,
    targetId: string,
  ): Promise<AccountChange[]> {
    const bound = runtime.store.state;
    if (!bound) return [];
    try {
      const sessionId = localId(bound, id);
      if (!sessionId) return [];
      const requestId = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);
      const result: unknown = await bound.invokeServerMethod({
        mount: { scope: 'session', sessionId: id },
        service: 'environment',
        method: 'previewSwitch',
        input: { sessionId, requestId, profileId, expectedGeneration, targetId },
      });
      if (
        bound !== runtime.store.state ||
        !isRecord(result) ||
        result.sessionId !== sessionId ||
        result.requestId !== requestId ||
        result.generation !== expectedGeneration ||
        result.targetId !== targetId ||
        !Array.isArray(result.accounts)
      )
        return [];
      return result.accounts.filter(
        (row): row is AccountChange =>
          isRecord(row) &&
          typeof row.name === 'string' &&
          typeof row.inherited === 'boolean' &&
          ACCOUNT_CHANGES.some((change) => change === row.change),
      );
    } catch {
      return [];
    }
  }
  function dismiss(id: string) {
    if (!['sending', 'checking', 'unknown'].includes(current(id)?.phase ?? '')) attempts.drop(id);
  }
  return { attempts, environmentSession, environmentChannel, startEnvironmentRuntime, pick, preview, check, dismiss };
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function profileOf(value: unknown): EnvironmentSettingsProfile | undefined {
  if (!isRecord(value)) return undefined;
  const { id, key, label } = value;
  return typeof id === 'string' && typeof key === 'string' && typeof label === 'string'
    ? { id, key, label }
    : undefined;
}
