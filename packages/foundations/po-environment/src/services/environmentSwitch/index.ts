import type { PoPluginCaller } from '@agimon-ai/po-core/pluginProtocol';
import { defineServerMethod } from '@agimon-ai/po-core/serverPlugin';

import { previewSwitchMethod, readSwitchMethod, switchMethod } from '../../schemas/environmentSwitch';
import type { AccountChange, EnvironmentSwitchRead, EnvironmentSwitchResult } from '../../types/environmentSettings';
import type { EnvironmentStore } from '../environmentStore';

export function createEnvironmentSwitchMethods(
  sessionId: string,
  store: () => Pick<EnvironmentStore, 'switchSession' | 'readSwitch' | 'resolveView'> | undefined,
  assertAvailable: () => void,
  signal: AbortSignal,
  preview?: (target: string, generation: number) => Promise<AccountChange[]> | undefined,
) {
  const inFlight = new Set<string>();
  // The hub authorizes interaction on this exact mount before dispatch. Never trust a
  // caller identity or an alternate session supplied in the payload.
  function permitted(request: EnvironmentSwitchRead, caller: PoPluginCaller) {
    return (
      request.sessionId === sessionId &&
      !!caller.connectionId &&
      (caller.hostOwner === true || !!caller.actor) &&
      !caller.signal?.aborted &&
      !signal.aborted
    );
  }
  function refuse(
    { sessionId, requestId }: EnvironmentSwitchRead,
    error: Extract<EnvironmentSwitchResult, { ok: false }>['error'],
  ): EnvironmentSwitchResult {
    return { sessionId, requestId, ok: false, error };
  }
  return [
    defineServerMethod(switchMethod, async (request, caller): Promise<EnvironmentSwitchResult> => {
      if (!permitted(request, caller)) return refuse(request, 'forbidden');
      if (inFlight.has(request.requestId)) return refuse(request, 'pending');
      inFlight.add(request.requestId);
      try {
        assertAvailable();
        if (!permitted(request, caller)) return refuse(request, 'forbidden');
        const source = store();
        if (!source) return refuse(request, 'unavailable');
        return await source.switchSession(request);
      } catch {
        // The commit may have succeeded. Report uncertainty by request ID, never replay or expose storage errors.
        return refuse(request, 'unavailable');
      } finally {
        inFlight.delete(request.requestId);
      }
    }),
    defineServerMethod(readSwitchMethod, async (request, caller): Promise<EnvironmentSwitchResult> => {
      if (!permitted(request, caller)) return refuse(request, 'forbidden');
      if (inFlight.has(request.requestId)) return refuse(request, 'pending');
      try {
        assertAvailable();
        const source = store();
        return source ? await source.readSwitch(request) : refuse(request, 'unavailable');
      } catch {
        // An unreadable receipt is not a missing receipt. Keep the outcome unresolved for reconciliation.
        return refuse(request, 'unavailable');
      }
    }),
    defineServerMethod(previewSwitchMethod, async (request, caller) => {
      const { sessionId, requestId, targetId, profileId, expectedGeneration: generation } = request;
      const empty = { sessionId, requestId, targetId, generation, accounts: [] };
      if (!permitted(request, caller) || !preview) return empty;
      try {
        const source = store();
        if (!source) return empty;
        const valid = async () => {
          assertAvailable();
          const { effective: current, snapshot: catalog } = await source.resolveView(sessionId, signal);
          return (
            permitted(request, caller) &&
            current.generation === generation &&
            (profileId ?? catalog.default.id) === targetId &&
            catalog.profiles.some((p) => p.id === targetId)
          );
        };
        if (!(await valid())) return empty;
        const accounts = await preview(targetId, generation);
        if (!accounts || !(await valid())) return empty;
        return { ...empty, accounts: accounts.map(({ name, change, inherited }) => ({ name, change, inherited })) };
      } catch {
        // The switch UI treats an empty preview as unconfirmed, not unchanged. Never send provider errors.
        return empty;
      }
    }),
  ];
}
