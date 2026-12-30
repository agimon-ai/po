import type { PoHubChannel, PoHubMediaRegistration } from '@agimon-ai/po-core/hubChannel';

import { VOICE_RECEIPT_TYPE, newerVoiceReceipt, parseVoiceReceipt, type VoiceReceipt } from '../../types/voiceReceipt';

interface ReceiptRoute {
  mediaRegistration: PoHubMediaRegistration;
  sourceRegistration?: PoHubMediaRegistration;
}

export function createVoiceReceiptChannel(): PoHubChannel {
  return {
    frameType: VOICE_RECEIPT_TYPE,
    perConnection: true,
    start(host) {
      const latest = new Map<string, ReceiptRoute & { receipt: VoiceReceipt }>();
      const subscriptions = new Map<string, () => void>();
      // A global Live source must still own the same connection as its session route.
      const authorized = (id: string, { mediaRegistration: media, sourceRegistration: source }: ReceiptRoute) =>
        host.mediaConnection?.(media)?.canInteract?.(id) === true &&
        (!source ||
          (source.hubConnectionId === media.hubConnectionId &&
            source.logicalDeviceId === media.logicalDeviceId &&
            source.instanceId === media.instanceId &&
            source.verifiedPrincipal === media.verifiedPrincipal &&
            source.originHostId === media.originHostId &&
            host.mediaConnection?.(source)?.canInteract?.(id) === true));
      return {
        payloadFor({ sessionId }, connection) {
          const entry = latest.get(sessionId);
          if (
            !entry ||
            entry.mediaRegistration.hubConnectionId !== connection?.connectionId ||
            entry.mediaRegistration.registrationId !== connection.mediaRegistration?.registrationId ||
            entry.mediaRegistration.registrationGeneration !== connection.mediaRegistration.registrationGeneration ||
            !authorized(sessionId, entry)
          )
            return undefined;
          return entry.receipt;
        },
        sessionAdded({ sessionId }) {
          subscriptions.get(sessionId)?.();
          subscriptions.set(
            sessionId,
            host.directEvents.subscribe(
              VOICE_RECEIPT_TYPE,
              sessionId,
              (value) => {
                const { mediaRegistration, sourceRegistration, ...payload } = (value ?? {}) as Partial<ReceiptRoute>;
                if (!mediaRegistration || !authorized(sessionId, { mediaRegistration, sourceRegistration })) return;
                const receipt = parseVoiceReceipt({
                  ...payload,
                  registrationGeneration: mediaRegistration.registrationGeneration,
                });
                const previous = latest.get(sessionId);
                // Registration generations order rotations, not handoffs to another device
                // whose still-current registration may predate the departing device's.
                const handoff =
                  previous && previous.mediaRegistration.hubConnectionId !== mediaRegistration.hubConnectionId;
                if (
                  !receipt ||
                  (handoff
                    ? receipt.revision <= previous.receipt.revision
                    : !newerVoiceReceipt(previous?.receipt, receipt))
                )
                  return;
                latest.set(sessionId, { mediaRegistration, sourceRegistration, receipt });
                host.publishToConnection?.(mediaRegistration.hubConnectionId, sessionId, receipt, mediaRegistration);
              },
              { replayLatest: true },
            ),
          );
        },
        sessionRemoved(id) {
          subscriptions.get(id)?.();
          subscriptions.delete(id);
          latest.delete(id);
        },
        close() {
          for (const unsubscribe of subscriptions.values()) unsubscribe();
          subscriptions.clear();
          latest.clear();
        },
      };
    },
  };
}
