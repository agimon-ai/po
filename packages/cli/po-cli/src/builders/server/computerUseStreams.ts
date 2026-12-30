import type { PoComputerUseControlEvent, PoComputerUseFrame } from '@agimon-ai/po-core/hubChannel';

type Stream = {
  grantId: string;
  expiresAt: number;
  minAcceptedEpoch: number;
  frames: Set<(frame: PoComputerUseFrame) => void>;
  controls: Set<(event: PoComputerUseControlEvent) => void>;
};

const UTF8_DECODER = new TextDecoder('utf-8');

function concatBytes(first: Uint8Array, second: Uint8Array): Uint8Array {
  const out = new Uint8Array(first.byteLength + second.byteLength);
  out.set(first, 0);
  out.set(second, first.byteLength);
  return out;
}

/** Only a successful Live activation can open a stream. Control and frames share one epoch fence. */
export class ComputerUseStreams {
  private readonly streams = new Map<string, Stream>();
  private pending: Uint8Array = new Uint8Array(0);

  open(sessionId: string, grantId: string, minAcceptedEpoch: number, expiresAt: number): void {
    this.streams.set(sessionId, { grantId, minAcceptedEpoch, expiresAt, frames: new Set(), controls: new Set() });
  }
  stop(sessionId: string, grantId?: string): void {
    if (grantId === undefined || this.streams.get(sessionId)?.grantId === grantId) this.streams.delete(sessionId);
  }
  clear(): void {
    this.streams.clear();
    this.pending.fill(0);
    this.pending = new Uint8Array(0);
  }
  private accept(sessionId: unknown, grantId: unknown, epoch: unknown): Stream | undefined {
    if (typeof sessionId !== 'string' || typeof epoch !== 'number' || !Number.isSafeInteger(epoch)) return;
    const stream = this.streams.get(sessionId);
    if (!stream || stream.grantId !== grantId || stream.expiresAt <= Date.now() || epoch < stream.minAcceptedEpoch)
      return;
    stream.minAcceptedEpoch = epoch;
    return stream;
  }
  subscribeFrames(
    sessionId: string,
    grantId: string,
    epoch: number,
    listener: (frame: PoComputerUseFrame) => void,
  ): () => void {
    const stream = this.accept(sessionId, grantId, epoch);
    if (!stream) throw new Error('No matching Live Desktop stream.');
    stream.frames.add(listener);
    return () => {
      stream.frames.delete(listener);
    };
  }
  subscribeControlEvents(
    sessionId: string,
    grantId: string,
    epoch: number,
    listener: (event: PoComputerUseControlEvent) => void,
  ): () => void {
    const stream = this.accept(sessionId, grantId, epoch);
    if (!stream) throw new Error('No matching Live Desktop stream.');
    stream.controls.add(listener);
    return () => {
      stream.controls.delete(listener);
    };
  }
  control({ sessionId, grantId, epoch, event }: Record<string, unknown>): void {
    if (typeof event !== 'string' || !event) return;
    const stream = this.accept(sessionId, grantId, epoch);
    if (stream)
      for (const listener of stream.controls)
        listener({ grantId: stream.grantId, epoch: stream.minAcceptedEpoch, event });
  }
  /** Inherited fd only. Three big-endian words: version, JSON metadata length, JPEG length. */
  push(chunk: Uint8Array): void {
    const next = concatBytes(this.pending, chunk);
    this.pending.fill(0);
    chunk.fill(0);
    this.pending = next;
    while (this.pending.byteLength >= 12) {
      const view = new DataView(this.pending.buffer, this.pending.byteOffset, this.pending.byteLength);
      const meta = view.getUint32(4, false);
      const size = view.getUint32(8, false);
      if (view.getUint32(0, false) !== 1 || !meta || meta > 16384 || !size || size > 153600)
        throw new Error('Invalid Desktop frame.');
      const end = 12 + meta + size;
      if (this.pending.byteLength < end) return;
      const packet = this.pending.subarray(0, end);
      this.pending = this.pending.subarray(end);
      try {
        const { sessionId, grantId, epoch } = JSON.parse(UTF8_DECODER.decode(packet.subarray(12, 12 + meta)));
        const stream = this.accept(sessionId, grantId, epoch);
        if (stream)
          for (const listener of stream.frames)
            listener({ grantId, epoch, bytes: Uint8Array.from(packet.subarray(12 + meta)) });
      } finally {
        packet.fill(0);
      }
    }
  }
}
