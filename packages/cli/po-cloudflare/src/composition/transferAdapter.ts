import { DestinationTaken } from '../dataTypes/doFileSystemErrors';
import type { DoFileStorage } from './doFileSystem';
import { TransferOps, type TransferIO, type TransferPin } from './transferOps';

export type SourcePin = Omit<TransferPin, 'srcAuthority' | 'srcKey' | 'dstAuthority' | 'dstKey'>;

export interface TransferEndpoint extends TransferIO {
  readonly authority: string;
  pin(key: string): Promise<SourcePin | null>;
}

/** Resolve both ends again on recovery, but never substitute a newly mounted authority. */
export class TransferAdapter {
  private readonly ops: TransferOps;

  constructor(
    storage: DoFileStorage,
    private readonly resolve: (key: string) => TransferEndpoint | undefined,
    private readonly armRecovery?: () => Promise<void>,
  ) {
    this.ops = new TransferOps(storage, {
      openPinned: (op) => this.endpoint(op.srcKey, op.srcAuthority).openPinned(op),
      publishExclusive: async (op, stream) => {
        try {
          return await this.endpoint(op.dstKey, op.dstAuthority).publishExclusive(op, stream);
        } finally {
          if (!stream.locked) await stream.cancel().catch(() => undefined);
        }
      },
      probe: (op) => this.endpoint(op.dstKey, op.dstAuthority).probe(op),
      proveSettled: async (op) => this.endpoint(op.dstKey, op.dstAuthority).proveSettled?.(op) ?? false,
      deletePinned: (op) => this.endpoint(op.srcKey, op.srcAuthority).deletePinned(op),
    });
  }

  private endpoint(key: string, authority?: string) {
    const endpoint = this.resolve(key);
    if (!endpoint?.authority || (authority !== undefined && endpoint.authority !== authority))
      throw new Error('Transfer authority unavailable or changed');
    return endpoint;
  }

  async move(srcKey: string, dstKey: string) {
    const source = this.endpoint(srcKey);
    const destination = this.endpoint(dstKey);
    const pin = await source.pin(srcKey);
    if (!pin) return;
    await this.armRecovery?.();
    try {
      await this.ops.move({
        ...pin,
        srcKey,
        dstKey,
        srcAuthority: source.authority,
        dstAuthority: destination.authority,
      });
    } catch (error) {
      if (error instanceof Error && error.message === 'Transfer destination already exists')
        throw new DestinationTaken({ target: dstKey });
      throw error;
    }
  }

  recover() {
    return this.ops.recover();
  }
}
