export interface SessionGitStatus {
  readonly branch: string;
  /** True when tracked files have uncommitted changes. Untracked files are ignored to keep large trees cheap. */
  readonly dirty: boolean;
}

export interface HeadlessSessionProfile {
  readonly name: string;
  readonly displayName?: string;
  /** Changes whenever the icon does, so a client can cache the avatar by it. */
  readonly iconVersion?: string;
}

export interface NotificationDeliveryReceipt {
  readonly recipientId: string;
  readonly sessionId: string;
  readonly eventKey: string;
  readonly receivedAt: number;
}
