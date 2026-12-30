import { createBrowserCallback } from '@agimon-ai/po-core/web';

interface MicStream {
  getTracks(): Array<{ stop(): void }>;
}

type MicOwner = 'daily' | 'live' | 'manual' | 'probe';

export interface BrowserMicLease {
  readonly owner: MicOwner;
  /** Caller owns successfully returned tracks until it stops them and releases this lease. */
  open<T extends MicStream>(grant: () => Promise<T>, signal?: AbortSignal): Promise<T>;
  /** Keep permission tracks only while reading newly available device labels. */
  probe<T>(grant: () => Promise<MicStream>, read: () => Promise<T>, signal: AbortSignal): Promise<T>;
  release(): Promise<void>;
}

// Share the physical slot across session bundles and hot replacements. Never queue a stale start.
declare global {
  var __poVoiceMicSlotV1: { lease?: BrowserMicLease } | undefined;
}
const slot = (globalThis.__poVoiceMicSlotV1 ??= {} as { lease?: BrowserMicLease });

export function acquireBrowserMic(owner: MicOwner, signal?: AbortSignal): BrowserMicLease {
  signal?.throwIfAborted();
  if (slot.lease) throw new Error('Browser microphone is already in use.');
  let pending: Promise<void> | undefined;
  let releasing: Promise<void> | undefined;
  let failed = false;

  function check(current?: AbortSignal): void {
    signal?.throwIfAborted();
    current?.throwIfAborted();
    if (releasing || failed) throw new DOMException('Microphone capture cancelled.', 'AbortError');
  }

  function stopUnclaimed(stream: MicStream): void {
    failed = true;
    const errors: unknown[] = [];
    for (const track of stream.getTracks()) {
      try {
        track.stop();
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length) throw new AggregateError(errors, 'Microphone release failed.');
    failed = false;
  }

  async function request<S extends MicStream, T>(
    grant: () => Promise<S>,
    current: AbortSignal | undefined,
    read: (stream: S) => T | Promise<T>,
    probe: boolean,
  ): Promise<T> {
    check(current);
    if (pending) throw new Error('Browser microphone request is already pending.');
    const pendingHandle = createBrowserCallback<void>();
    const finish = (): void => pendingHandle.resolve();
    pending = pendingHandle.promise;
    try {
      const stream = await grant();
      let adopted = false;
      try {
        check(current);
        const result = await read(stream);
        check(current);
        adopted = !probe;
        return result;
      } finally {
        if (!adopted) {
          stopUnclaimed(stream);
        }
      }
    } finally {
      pending = undefined;
      finish();
    }
  }

  const lease: BrowserMicLease = {
    owner,
    open: (grant, current) => request(grant, current, (stream) => stream, false),
    probe: (grant, read, current) => request(grant, current, read, true),
    release() {
      // Browser permission prompts cannot be cancelled. Keep the slot until late tracks stop.
      return (releasing ??= Promise.resolve(pending).then(() => {
        if (failed) throw new Error('Microphone release failed.');
        if (slot.lease === lease) delete slot.lease;
      }));
    },
  };
  slot.lease = lease;
  return lease;
}
