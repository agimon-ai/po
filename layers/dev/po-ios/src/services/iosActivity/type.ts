import type { Path } from 'effect';
import type { Digest } from 'effect/crypto';

import type { IosActivityPayload, IosBuildView, IosFrameReply } from '../../types/iosUi';
import type { InventoryPool } from '../devicePool/type';
import type { IosInvocation } from '../iosInvocation';

export interface IosActivityOptions {
  readonly invocation: IosInvocation;
  readonly owner: string;
  readonly pool: () => InventoryPool | undefined;
  readonly latestBuild?: () => Promise<IosBuildView | undefined>;
  readonly path: Path.Path;
  readonly digest: typeof Digest.Digest.Service;
  files(): Promise<
    | undefined
    | {
        directory: string;
        read(filePath: string, maxBytes: number): Promise<Uint8Array>;
        remove(filePath: string): Promise<void>;
      }
  >;
}

export interface IosActivityReader {
  readonly retirement?: AbortSignal;
  read(signal?: AbortSignal): Promise<IosActivityPayload>;
}

export interface IosActivityRuntime extends IosActivityReader {
  frame(leaseId: string, since?: string, signal?: AbortSignal): Promise<IosFrameReply>;
  dispose(): Promise<void>;
}
