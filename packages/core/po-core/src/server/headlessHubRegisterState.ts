import type { PoHeadlessSelection } from '../exports/headless';
import type { PoAppliedProfileIdentity, PoSessionAttention } from '../exports/hubChannel';
import type { PoPlatform } from '../schemas/platform';
import type { PoSessionLifecycleAttempt } from '../services/sessionLifecycle/type';
import type { HeadlessSessionHost } from '../systems/main/types/headlessSessionHost';
import type { HeadlessHubSession, HeadlessProfileIdentity, SessionProfileIdentityOutcome } from './headlessHubTypes';

type ProfileResolutionMode = 'selection' | 'authoritative-rebind' | 'refresh';

/** One registration's shared closure state: every mutable local and inner closure of the hub's register. */
export interface HeadlessHubRegisterState {
  readonly session: HeadlessHubSession;
  readonly attempt: PoSessionLifecycleAttempt;
  readonly publishCompositions: (() => Pick<HeadlessHubSession, 'webComposition' | 'nativeComposition'>) | undefined;
  readonly sandboxed: boolean;
  readonly gitShell: ReturnType<PoPlatform['env']> | undefined;
  current: HeadlessHubSession;
  attentionDialog: PoSessionAttention['dialog'];
  inferredWaiting: boolean;
  registered: boolean;
  selected: Pick<PoHeadlessSelection, 'preset' | 'extraLayers'> | undefined;
  /** Advanced only after a publish succeeds, so a failed preset is retried on its next selection. */
  publishedKey: string | undefined;
  selectedProfileName: string | undefined;
  appliedOwnerKey: string | undefined;
  profileApplySeq: number;
  refreshGit: () => void;
  publishGroups: () => void;
  publishAttention: () => void;
  receivePresentation: Parameters<HeadlessSessionHost['onPresentationFrame']>[0];
  root: () => string;
  applyCompositions: (force?: boolean) => boolean;
  commitPresentation: (profileName: string | undefined, identity: HeadlessProfileIdentity | undefined) => boolean;
  resolveIdentity: (
    profileName: string,
    mode: ProfileResolutionMode,
    appliedProfile: PoAppliedProfileIdentity | undefined,
    passCache?: Map<string, unknown>,
  ) => SessionProfileIdentityOutcome | Promise<SessionProfileIdentityOutcome>;
  applyOutcome: (
    profileName: string,
    mode: ProfileResolutionMode,
    outcome: SessionProfileIdentityOutcome,
    seq: number,
    passEpoch?: number,
  ) => boolean;
  runProfileResolution: (
    profileName: string,
    mode: ProfileResolutionMode,
    appliedProfile: PoAppliedProfileIdentity | undefined,
    resolutionOptions?: {
      readonly passEpoch?: number;
      readonly passCache?: Map<string, unknown>;
      readonly emitOnAsync?: boolean;
    },
  ) => boolean | Promise<void>;
  applySelection: (selection: PoHeadlessSelection) => void;
}
