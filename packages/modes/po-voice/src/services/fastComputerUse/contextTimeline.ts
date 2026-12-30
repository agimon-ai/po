import type { DesktopInput } from '../../schemas/fastComputerUse';

export type SpeechState = 'started' | 'completed' | 'interrupted' | 'unknown';
export type OnDelivery = (state: SpeechState) => boolean;
type Role = 'reactor' | 'actor' | 'main' | 'live';
type Delivery = 'requested' | SpeechState;
type Receipt = 'pending' | 'sent' | 'unknown' | 'satisfied' | 'unsent';
interface Frame {
  readonly decision: number;
  readonly sample: number;
  readonly capturedAt: number;
}
interface Speech {
  readonly id: number;
  readonly revision: number;
  readonly state: Delivery;
  readonly direction: number;
  readonly source?: number;
}
interface Operation {
  readonly id: number;
  readonly revision: number;
  readonly direction: number;
  readonly source?: number;
  readonly speech?: number;
  readonly kind?: DesktopInput['kind'];
  readonly receipt: Receipt;
  readonly step?: number;
  readonly visualChange?: boolean;
}
interface Assessment {
  readonly id: number;
  readonly frame: Frame;
  readonly call: number;
  readonly direction: number;
  readonly stuck: boolean;
  readonly note?: string;
  readonly open?: string;
}
interface Origin {
  readonly call: number;
  readonly direction: number;
  readonly frame?: Frame;
  readonly operation?: Operation;
  readonly speech?: Speech;
  readonly assessment?: Assessment;
}

/** No model text, screen contents or tool arguments enter telemetry. */
export function contextTrace(view: ReturnType<ContextTimeline['project']>) {
  return {
    context_role: view.role,
    call_id: view.call,
    direction_id: view.direction,
    person_id: view.person,
    source_marker: view.marker,
    source_step: view.step,
    assessment_id: view.assessment?.call ?? 0,
    speech_id: view.speech?.id ?? 0,
    speech_revision: view.speech?.revision ?? 0,
    operation_id: view.operation?.id ?? 0,
    operation_revision: view.operation?.revision ?? 0,
    ...(view.frame && {
      decision_id: view.frame.decision,
      sample_id: view.frame.sample,
      captured_at: view.frame.capturedAt,
    }),
    ...(view.speech && { speech_state: view.speech.state }),
    ...(view.operation && { operation_receipt: view.operation.receipt, operation_source: view.operation.source ?? 0 }),
  };
}

/** A receipt is not an application effect and a speech request is not playback.
 * Replace, never mutate, the heads so in-flight calls keep their original evidence. */
export class ContextTimeline {
  #sequence = 0;
  #person = 0;
  #direction = 0;
  #speech?: Speech;
  #operation?: Operation;
  #attempts: readonly Operation[] = [];
  #assessment?: Assessment;
  #calls = new WeakMap<object, Origin>();

  clear() {
    this.#direction = this.#person = 0;
    this.#speech = undefined;
    this.#operation = undefined;
    this.#attempts = [];
    this.#assessment = undefined;
    this.#calls = new WeakMap();
  }

  get direction() {
    return this.#direction;
  }
  get evidence(): number {
    return Math.max(this.#operation?.revision ?? 0, this.#speech?.revision ?? 0, this.#assessment?.id ?? 0);
  }
  direct(person: boolean) {
    this.#direction = ++this.#sequence;
    if (person) this.#person = this.#direction;
    this.#assessment = undefined;
  }

  speech(source?: number) {
    const id = ++this.#sequence;
    const direction = this.#direction;
    const previous = this.#speech;
    let state: Delivery = 'requested';
    this.#speech = { id, revision: id, direction, source, state };
    const deliver: OnDelivery = (next) => {
      if (this.#speech?.id !== id || (state !== 'requested' && state !== 'started') || state === next) return false;
      state = next;
      this.#speech = { id, revision: ++this.#sequence, direction, source, state };
      return true;
    };
    return {
      id,
      deliver,
      skipped: () => {
        if (this.#speech?.id !== id || state !== 'requested') return false;
        this.#speech = previous;
        return true;
      },
    };
  }

  begin(kind?: DesktopInput['kind'], source?: number, speech?: number) {
    if (this.#operation) this.#attempts = [...this.#attempts.slice(-11), this.#operation];
    const id = ++this.#sequence;
    this.#operation = { id, direction: this.#direction, revision: id, kind, source, speech, receipt: 'pending' };
    return id;
  }

  settle(id: number, receipt: Exclude<Receipt, 'pending'>, step?: number) {
    if (this.#operation?.id !== id || this.#operation.receipt !== 'pending') return;
    this.#operation = { ...this.#operation, receipt, step, revision: ++this.#sequence };
  }

  observed(id: number, visualChange: boolean) {
    if (this.#operation?.id !== id || this.#operation.receipt !== 'sent') return;
    this.#operation = { ...this.#operation, visualChange, revision: ++this.#sequence };
  }

  link(calls: readonly object[], origin: Origin) {
    for (const call of calls) this.#calls.set(call, origin);
  }

  source(call: object) {
    return this.#calls.get(call)?.call;
  }

  /** A forecast remains the output of the Actor that made it, not the one that later saw the target. */
  inherit(parent: object, children: readonly object[]) {
    const origin = this.#calls.get(parent);
    if (origin) this.link(children, origin);
  }

  /** The writer still checks screen refs and authority. Invalidate only declared evidence dependencies. */
  current(call: object, reads: readonly ('speech' | 'assessment' | 'operation')[] = []) {
    const origin = this.#calls.get(call);
    if (!origin || origin.direction !== this.#direction) return false;
    return reads.every((key) => {
      if (key === 'assessment') return origin.assessment === this.#assessment;
      if (key === 'operation') return origin.operation === this.#operation;
      return origin.speech === this.#speech;
    });
  }

  assess(call: object, state: { stuck?: boolean; note?: string; open?: string }) {
    const source = this.#calls.get(call);
    if (!source?.frame || source.direction !== this.#direction) return;
    this.#assessment = {
      id: ++this.#sequence,
      frame: source.frame,
      direction: source.direction,
      call: source.call,
      stuck: state.stuck === true,
      note: state.note?.slice(0, 512),
      open: state.open?.slice(0, 240),
    };
  }

  project(role: Role, step: number, marker: number, frame?: Frame) {
    const assessment = this.#assessment;
    return {
      call: ++this.#sequence,
      role,
      person: this.#person,
      direction: this.#direction,
      step,
      marker,
      operation: this.#operation,
      previousAttempts: role === 'live' ? undefined : this.#attempts,
      speech: this.#speech,
      frame,
      assessment: role === 'actor' || role === 'main' ? assessment : undefined,
    };
  }
}
