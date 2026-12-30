import { parsePoApprovalPrompt, PO_APPROVAL_VOICE_EVENT } from '@agimon-ai/po-core/approval';
import type { PoVoiceAdmissionReceipt, PoVoicePromptRequest } from '@agimon-ai/po-core/headless';
import type { PoDirectEventBus, PoHubMediaRegistration } from '@agimon-ai/po-core/hubChannel';

import { VOICE_RECEIPT_TYPE, type VoiceReceiptKind } from '../../types/voiceReceipt';
import { LIVE_TRANSFER_EVENT } from '../globalLiveCompanion/type';

interface ReceiptOwner {
  mediaRegistration: PoHubMediaRegistration;
  sourceRegistration: PoHubMediaRegistration;
  activation: number | string;
  lease: AbortSignal;
}

/** One display slot per session. Admission callbacks never supply display text or change delivery. */
export class VoiceReceipts {
  private owner?: ReceiptOwner;
  private revision = 0;
  private approval = false;
  private transfer = false;
  private pending?: VoiceReceiptKind;
  private displayed: VoiceReceiptKind | null = null;
  private request = 0;
  private readonly unsubscribe: Array<() => void> = [];

  public constructor(
    private readonly sessionId: string,
    private readonly bus?: PoDirectEventBus,
  ) {
    if (!bus) return;
    this.unsubscribe.push(
      bus.subscribe(
        PO_APPROVAL_VOICE_EVENT,
        sessionId,
        (payload) => {
          this.approval = !!parsePoApprovalPrompt(payload);
          this.publish();
        },
        { replayLatest: true },
      ),
    );
    this.unsubscribe.push(
      bus.subscribe(LIVE_TRANSFER_EVENT, sessionId, (payload) => {
        if (
          !this.owner ||
          !payload ||
          typeof payload !== 'object' ||
          !('transactionId' in payload) ||
          payload.transactionId !== this.owner.activation ||
          !('active' in payload) ||
          typeof payload.active !== 'boolean'
        )
          return;
        this.transfer = payload.active;
        this.publish();
      }),
    );
  }

  public select(next?: ReceiptOwner): void {
    const current = this.owner;
    if (
      current &&
      current.activation === next?.activation &&
      current.mediaRegistration === next.mediaRegistration &&
      current.sourceRegistration === next.sourceRegistration
    )
      return;
    this.clear();
    if (!next || next.lease.aborted) return;
    const { mediaRegistration: media, sourceRegistration: source } = next;
    if (
      media.hubConnectionId !== source.hubConnectionId ||
      media.logicalDeviceId !== source.logicalDeviceId ||
      media.instanceId !== source.instanceId ||
      media.originHostId !== source.originHostId ||
      media.verifiedPrincipal !== source.verifiedPrincipal
    )
      return;
    this.owner = next;
    next.lease.addEventListener('abort', this.clear, { once: true });
    this.publish();
  }

  private readonly clear = () => {
    this.owner?.lease.removeEventListener('abort', this.clear);
    this.transfer = false;
    this.pending = undefined;
    this.publish(null);
    this.owner = undefined;
  };

  public close(): void {
    this.clear();
    for (const stop of this.unsubscribe.splice(0)) stop();
  }

  private publish(
    kind: VoiceReceiptKind | null = this.approval ? 'approval' : this.transfer ? 'transfer' : (this.pending ?? null),
  ): void {
    if (!this.owner || kind === this.displayed) return;
    this.displayed = kind;
    const { mediaRegistration, sourceRegistration } = this.owner;
    // Never put the host-issued admission capability on the direct event bus.
    this.bus?.publish(VOICE_RECEIPT_TYPE, this.sessionId, {
      mediaRegistration: { ...mediaRegistration },
      sourceRegistration: { ...sourceRegistration },
      revision: ++this.revision,
      kind,
    });
  }

  public async observe(
    input: PoVoicePromptRequest,
    admit: (request: PoVoicePromptRequest) => Promise<PoVoiceAdmissionReceipt>,
  ) {
    const owner = this.owner;
    if (!owner || owner.sourceRegistration !== input.registration) return admit(input);
    const request = ++this.request;
    this.pending = undefined;
    this.publish();
    let accepted: PoVoiceAdmissionReceipt | undefined;
    let earlyTerminal: PoVoiceAdmissionReceipt | undefined;
    const matches = (event: PoVoiceAdmissionReceipt, receipt: PoVoiceAdmissionReceipt) =>
      event.requestId === receipt.requestId &&
      event.requestedDelivery === receipt.requestedDelivery &&
      event.admissionKind === receipt.admissionKind &&
      event.submissionId === receipt.submissionId &&
      event.heldEntryId === receipt.heldEntryId;
    let terminal = false;
    const current = () => this.owner === owner && request === this.request && !terminal;
    const admission = (receipt: PoVoiceAdmissionReceipt) => {
      if (
        !current() ||
        accepted ||
        input.isCurrent?.() === false ||
        receipt.requestId !== input.requestId ||
        receipt.requestedDelivery !== input.requestedDelivery ||
        !(receipt.admissionKind === 'held_queue'
          ? receipt.heldEntryId
          : receipt.admissionKind === 'harness_submission' && receipt.submissionId)
      )
        return;
      if (earlyTerminal && matches(earlyTerminal, receipt)) {
        terminal = true;
        return;
      }
      accepted = receipt;
      if (receipt.reason === 'waiting_for_tool') this.pending = 'waiting_for_tool';
      else if (receipt.admissionKind === 'held_queue') {
        if (receipt.reason === 'transfer_held') this.pending = 'transfer';
        else if (receipt.reason === 'approval_blocked') this.pending = 'approval';
        else if (receipt.reason === 'explicit_queue') this.pending = 'queued';
      } else if (receipt.requestedDelivery === 'followUp' && !receipt.reason) this.pending = 'queued';
      this.publish();
    };
    const clear = () => {
      if (!current()) return;
      terminal = true;
      this.pending = undefined;
      this.publish();
    };
    const finish = (event: PoVoiceAdmissionReceipt) => {
      if (!accepted) earlyTerminal = event;
      else if (matches(event, accepted)) clear();
    };
    try {
      const receipt = await admit({
        ...input,
        onAdmission(event) {
          admission(event);
          input.onAdmission?.(event);
        },
        onPlacement(event) {
          if (event.entryId && event.consumingRunId) finish(event);
          input.onPlacement?.(event);
        },
        onSettlement(event) {
          finish(event);
          input.onSettlement?.(event);
        },
      });
      admission(receipt);
      return receipt;
    } catch (error) {
      clear();
      throw error;
    }
  }
}
