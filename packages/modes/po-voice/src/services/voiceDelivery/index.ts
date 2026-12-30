import type { PoVoiceAdmissionReceipt } from '@agimon-ai/po-core/headless';

import type { AutonomousTurnIdentity } from '../../models/autonomousVoiceMachine';

export type VoiceDeliveryIntent = 'immediate' | 'queuedFollowUp';

export interface VoiceDeliveryRequest extends AutonomousTurnIdentity {
  revision: number;
  text: string;
  intent?: VoiceDeliveryIntent;
}

export function voiceDeliveryRequestId(request: VoiceDeliveryRequest): string {
  return `${request.turnId}-${request.revision}`;
}

type VoiceAdmission = PoVoiceAdmissionReceipt | 'buffered';

export type VoiceDeliveryResult = Omit<VoiceDeliveryRequest, 'text'> &
  ({ kind: 'delivered'; receipt: PoVoiceAdmissionReceipt } | { kind: 'buffered' } | { kind: 'failed'; code: string });

export interface VoiceDeliveryDependencies {
  deliver(
    this: void,
    text: string,
    intent: VoiceDeliveryIntent | undefined,
    request: VoiceDeliveryRequest,
  ): VoiceAdmission | Promise<VoiceAdmission>;
  onResult(result: VoiceDeliveryResult): void;
}

export class VoiceDelivery {
  private blocked = false;
  private generation = 0;
  private pending: VoiceDeliveryRequest | undefined;

  public constructor(private readonly dependencies: VoiceDeliveryDependencies) {}

  public setBlocked(blocked: boolean): void {
    this.blocked = blocked;
    if (!blocked) this.flush();
  }

  public submit(request: VoiceDeliveryRequest): void {
    if (this.blocked) {
      this.pending = request;
      return;
    }
    this.dispatch(request);
  }

  public clear(): void {
    this.pending = undefined;
    this.generation += 1;
  }

  private flush(): void {
    const pending = this.pending;
    if (!pending) return;
    this.pending = undefined;
    this.dispatch(pending);
  }

  private dispatch(request: VoiceDeliveryRequest): void {
    const identity = {
      sessionId: request.sessionId,
      captureId: request.captureId,
      turnId: request.turnId,
      revision: request.revision,
    };
    if (request.text.trim().length === 0) {
      this.dependencies.onResult({ kind: 'failed', ...identity, code: 'blank transcript' });
      return;
    }
    const generation = this.generation;
    const failed = (error: unknown): void => {
      if (generation === this.generation)
        this.dependencies.onResult({
          kind: 'failed',
          ...identity,
          code: error instanceof Error ? error.message : String(error),
        });
    };
    const succeeded = (receipt: VoiceAdmission): void => {
      if (generation !== this.generation) return;
      if (receipt === 'buffered') {
        this.dependencies.onResult({ kind: 'buffered', ...identity });
        return;
      }
      if (
        receipt?.requestId !== voiceDeliveryRequestId(request) ||
        receipt.requestedDelivery !== (request.intent === 'queuedFollowUp' ? 'followUp' : 'interrupt') ||
        !(receipt.admissionKind === 'held_queue'
          ? receipt.heldEntryId
          : receipt.admissionKind === 'harness_submission' && receipt.submissionId)
      ) {
        failed(new Error('Invalid voice admission receipt.'));
        return;
      }
      this.dependencies.onResult({ kind: 'delivered', ...identity, receipt });
    };
    try {
      const admitted = this.dependencies.deliver(request.text, request.intent, request);
      if (admitted instanceof Promise) void admitted.then(succeeded, failed);
      else succeeded(admitted);
    } catch (error) {
      failed(error);
    }
  }
}
