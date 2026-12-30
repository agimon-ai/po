import {
  PO_BACKGROUND_WORK_CONTRACT,
  type BackgroundProviderWorkItem,
  type PoBackgroundWorkService,
} from '@agimon-ai/po-core/backgroundWork';
import type { PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';
import { createBackgroundWorkService } from '@agimon-ai/po-session';

import type { AsyncJobTracker } from '../asyncJobTracker';
import type { DelegationBridge } from '../delegationBridge';

const PROVIDER_NAME = 'team-direct-runs';

/** Publish Team runs and delegation reservations owned by exactly one Pi session. Returns the release. */
export function registerDirectRunBackgroundWork(
  service: PoBackgroundWorkService,
  sessionId: string,
  tracker: Pick<AsyncJobTracker, 'listBackgroundWork' | 'subscribe'>,
  bridge: Pick<DelegationBridge, 'activeRequestIds' | 'subscribeWork'>,
): () => void {
  const registration = service.register({
    provider: PROVIDER_NAME,
    listActiveWork: (): BackgroundProviderWorkItem[] => [
      ...bridge.activeRequestIds().map((id) => ({ id: 'delegation:' + id, sessionId })),
      ...tracker.listBackgroundWork(sessionId).map((job) => ({
        id: job.runId,
        sessionId,
        ...(job.agent ? { label: job.agent } : {}),
        ...(job.status ? { status: job.status } : {}),
      })),
    ],
  });
  const unsubscribe = tracker.subscribe(sessionId, () => registration.update());
  const unsubscribeBridge = bridge.subscribeWork(() => registration.update());
  return () => {
    unsubscribeBridge();
    unsubscribe();
    registration.dispose();
  };
}

/**
 * Tracks PO_BACKGROUND_WORK_CONTRACT across late bind, unbind, and rebind without claiming ownership
 * of the session contract. When no external provider is bound, registers Team direct runs on a
 * local standalone coordinator so standalone sessions keep working without conflicting with a later
 * foundation provider such as po-network.
 */
export function followDirectRunBackgroundWork(
  scope: Pick<PoServerScopeService, 'emit' | 'follow'>,
  sessionId: string,
  tracker: Pick<AsyncJobTracker, 'listBackgroundWork' | 'subscribe'>,
  bridge: Pick<DelegationBridge, 'activeRequestIds' | 'subscribeWork'>,
): () => void {
  let fallback: (PoBackgroundWorkService & { close(): void }) | undefined;
  let activeService: PoBackgroundWorkService | undefined;
  let detachActive: (() => void) | undefined;
  let stopped = false;

  const detach = (): void => {
    const cleanup = detachActive;
    detachActive = undefined;
    activeService = undefined;
    cleanup?.();
  };

  const attach = (service: PoBackgroundWorkService): void => {
    if (activeService === service) return;
    detach();
    activeService = service;
    detachActive = registerDirectRunBackgroundWork(service, sessionId, tracker, bridge);
  };

  const ensureFallback = (): PoBackgroundWorkService => {
    fallback ??= createBackgroundWorkService(scope);
    return fallback;
  };

  const stopFollow = scope.follow(PO_BACKGROUND_WORK_CONTRACT, (service) => {
    attach(service);
    return () => {
      if (stopped || activeService !== service) return;
      attach(ensureFallback());
    };
  });

  if (activeService === undefined) {
    attach(ensureFallback());
  }

  return () => {
    if (stopped) return;
    stopped = true;
    stopFollow();
    detach();
    fallback?.close();
    fallback = undefined;
  };
}
