import type { ConfigLayerName } from '../../types/config';
import type { ConfigEditApproval, ConfigStoreLevel, ConfigWriteRefusal } from '../configStore/type';

export interface ConfigEditPolicyRequest {
  readonly layer: ConfigLayerName;
  readonly keyPaths: readonly (readonly string[])[];
  /** Whether this workspace may set `review.features`; host writes ignore it. */
  readonly reviewFeaturesTrusted?: boolean;
  readonly approval?: ConfigEditApproval;
}

export type ConfigEditDecision =
  | { readonly allowed: true }
  | {
      readonly allowed: false;
      readonly reason: Extract<
        ConfigWriteRefusal,
        'layer-scope' | 'session-allowlist' | 'review-trust' | 'mount-scope'
      >;
      readonly message: string;
      readonly keyPath?: string;
    };

export type { ConfigStoreLevel };
