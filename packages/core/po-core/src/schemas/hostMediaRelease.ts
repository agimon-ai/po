import type { PoHubMediaRegistration } from './hubChannelConnection';

export type HostMediaProvenance = Omit<PoHubMediaRegistration, 'authorizeSessionOwner'>;
export type HostMediaObligation = 'device' | 'provider' | 'desktop' | 'sessionRevocation';

interface Retirement {
  readonly sessionId: string;
  readonly retirementGeneration: number;
}
interface Acquisition {
  readonly provenance?: HostMediaProvenance;
  readonly acquisitionToken?: string;
}
export interface HostMediaReleaseStatus extends Retirement {
  readonly obligations: readonly HostMediaObligation[];
}
export interface HostMediaRecovery extends Retirement, Acquisition {
  readonly obligation: HostMediaObligation;
  readonly ownerAuthorized?: boolean;
  readonly confirmLocalReset?: boolean;
  readonly hardwareReleased?: boolean;
  readonly peerClosed?: boolean;
  readonly teardownError?: string;
}
export interface HostMediaReleaseStore {
  begin(input: Acquisition & { readonly sessionId: string }): number;
  updateAcquisition(input: Retirement & Acquisition): void;
  require(
    input: Retirement & {
      readonly obligation: HostMediaObligation;
      readonly desktopTarget?: DesktopRevocationTarget;
      readonly terminationMode?: 'server_hangup' | 'client_peer_close';
      /** Only true for confirmed cleanup, including pre-SDP abort for client_peer_close. */
      readonly cleanup?: () => Promise<boolean>;
    },
  ): void;
  status(sessionId: string): readonly HostMediaReleaseStatus[];
  blocked(input: {
    readonly sessionId: string;
    readonly provenance?: HostMediaProvenance;
    readonly excludeRetirementGeneration?: number;
  }): boolean;
  recover(input: HostMediaRecovery): Promise<boolean>;
  /** Forget an idle generation, never outstanding obligations. */
  end(input: Retirement): void;
}
export interface DesktopRevocationTarget {
  readonly sessionId: string;
  readonly activationAttemptId: string;
  readonly grantId?: string;
}
export interface DesktopRevocationCoordinator {
  stopGrant(target: DesktopRevocationTarget): Promise<boolean>;
  verifyRevoked(target: DesktopRevocationTarget): Promise<boolean>;
}
