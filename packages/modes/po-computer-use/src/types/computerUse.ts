import type { ComputerUseSessionView } from './computerUseApi';

export interface ComputerUseSessionClient {
  state(signal?: AbortSignal): Promise<ComputerUseSessionView>;
  subscribeStatus?(listener: (state: ComputerUseSessionView) => void): () => void;
  observe(signal?: AbortSignal, options?: ComputerUseObservationOptions): Promise<ComputerUseObservation>;
  act(action: ComputerUseAction, signal?: AbortSignal, stillCurrent?: () => boolean): Promise<unknown>;
  stop(signal?: AbortSignal): Promise<ComputerUseSessionView>;
}

export interface ComputerUseObservationOptions {
  includeScreenshot?: boolean;
  /** Listen to other apps from now on and return their sound, or stop listening. Needs hear access. */
  hear?: boolean;
  /** Return only the outline: containers and interactive elements, without leaf text. */
  skeleton?: boolean;
  /** Observe only this subtree: an element ref, or on the desktop a root such as `dock` or `menubar`. */
  root?: string;
  /** Keep elements whose label contains this text, ignoring case. */
  label?: string;
  /** Keep elements with exactly this accessibility role, such as `AXButton`. */
  role?: string;
  /** Skip this many matching elements; pass the previous `nextOffset`. */
  offset?: number;
  /** At most this many elements, 1 to 500. */
  limit?: number;
}

export const COMPUTER_USE_PHASES = [
  'inactive',
  'requesting',
  'awaiting_confirmation',
  'activating',
  'active',
  'stopping',
  'failed',
] as const;

export type ComputerUsePhase = (typeof COMPUTER_USE_PHASES)[number];

export interface ComputerUseSessionIdentity {
  readonly sessionId: string;
  readonly runtimeId: string;
  readonly modeEpoch: string;
}

export interface ComputerUseTarget {
  readonly bundleId: string;
  readonly applicationName: string;
  readonly processId: number;
  readonly windowId: string;
  readonly windowTitle: string;
}

export interface ComputerUseGrant {
  readonly runId: string;
  readonly grantId: string;
  readonly hostGeneration: string;
  readonly targetGeneration: string;
  readonly expiresAt: number;
}

export interface ComputerUseElement {
  readonly ref: string;
  readonly role: string;
  readonly label?: string;
  readonly value?: string;
  readonly enabled: boolean;
  readonly secure: boolean;
  readonly focused?: boolean;
  readonly fullscreen?: boolean;
  /** On a window: true only for the one that receives the keyboard. */
  readonly front?: boolean;
  /** The state a control is in now. Absent when the app reports none, which is not the same as false. */
  readonly expanded?: boolean;
  readonly selected?: boolean;
  readonly checked?: boolean;
  readonly actions: readonly ComputerUseActionKind[];
  /** Native accessibility actions `perform` may run, such as `AXShowMenu`. */
  readonly nativeActions?: readonly string[];
}

export interface ComputerUseObservation {
  readonly runId: string;
  readonly snapshotId: string;
  readonly targetGeneration: string;
  readonly applicationName: string;
  readonly bundleId: string;
  readonly windowTitle: string;
  readonly elements: readonly ComputerUseElement[];
  /** On the desktop: the apps that are open, by name, also when their windows are elsewhere. `launch` brings one forward. */
  readonly openApps?: readonly string[];
  /** More elements exist than this page holds, or the scan stopped at its budget. */
  readonly truncated?: boolean;
  /** The `offset` of the next page, present when this page filled up. */
  readonly nextOffset?: number;
  readonly screenshot?: {
    readonly mimeType: 'image/png' | 'image/jpeg';
    readonly data: string;
  };
  /** A recording can end while computer access continues. */
  readonly recordingEnded?: true;
  readonly recordingFailed?: true;
  /** Sound from other apps as a base64 WAV file. Only the Fast computer use switch receives it. */
  readonly sound?: string;
  readonly soundFailed?: string;
  /** The `artifact:` path of this screenshot when the caller asked to save it. */
  readonly screenshotArtifact?: string;
}

export type ComputerUseActionKind =
  | 'press'
  | 'focus'
  | 'set_value'
  | 'scroll'
  | 'perform'
  | 'expand'
  | 'collapse'
  | 'toggle'
  | 'check'
  | 'uncheck'
  | 'select'
  | 'scroll_to'
  | 'enter_fullscreen'
  | 'exit_fullscreen'
  | 'key_press'
  | 'type';

export type ComputerUseAction =
  | {
      readonly kind:
        | 'press'
        | 'focus'
        | 'expand'
        | 'collapse'
        | 'toggle'
        | 'check'
        | 'uncheck'
        | 'scroll_to'
        | 'enter_fullscreen'
        | 'exit_fullscreen';
      readonly snapshotId: string;
      readonly elementRef: string;
    }
  | {
      readonly kind: 'set_value' | 'select';
      readonly snapshotId: string;
      readonly elementRef: string;
      readonly value: string;
    }
  | {
      readonly kind: 'key_press';
      readonly snapshotId: string;
      readonly elementRef: string;
      readonly key: 'Enter' | 'Tab' | 'Escape';
      readonly text?: string;
    }
  | {
      readonly kind: 'type';
      readonly snapshotId: string;
      readonly elementRef: string;
      readonly text: string;
    }
  | {
      readonly kind: 'scroll';
      readonly snapshotId: string;
      readonly elementRef: string;
      readonly direction: 'up' | 'down' | 'left' | 'right';
      /** `line`, `page`, or a whole number from 1 to 100. */
      readonly amount: 'line' | 'page' | number;
    }
  | {
      readonly kind: 'perform';
      readonly snapshotId: string;
      readonly elementRef: string;
      /** One of the element's `nativeActions`. */
      readonly action: string;
    }
  | {
      /** Brings an open app forward or opens an installed one, on a whole-desktop grant. Never a system security app. */
      readonly kind: 'launch';
      /** A bundle id such as `com.openai.chat`, or the app name as it appears in Applications. */
      readonly app: string;
    };

export type ComputerUseFailureCode =
  | 'busy_in_another_session'
  | 'desktop_unavailable'
  | 'permission_required_on_mac'
  | 'confirmation_denied'
  | 'confirmation_expired'
  | 'target_invalid'
  | 'target_lost'
  | 'recording_failed'
  | 'trace_failed'
  | 'grant_expired'
  | 'stale_request'
  | 'outcome_uncertain'
  | 'internal_error';

export interface ComputerUseState {
  readonly revision: number;
  readonly phase: ComputerUsePhase;
  readonly identity: ComputerUseSessionIdentity;
  readonly requestId?: string;
  readonly target?: ComputerUseTarget;
  readonly grant?: ComputerUseGrant;
  readonly failure?: {
    readonly code: ComputerUseFailureCode;
    readonly message: string;
  };
}

export type ComputerUseStateEvent =
  | {
      readonly type: 'request';
      readonly requestId: string;
      readonly target: ComputerUseTarget;
    }
  | { readonly type: 'await_confirmation'; readonly requestId: string }
  | { readonly type: 'confirm'; readonly requestId: string }
  | { readonly type: 'deny'; readonly requestId: string }
  | {
      readonly type: 'activated';
      readonly requestId: string;
      readonly grant: ComputerUseGrant;
    }
  | { readonly type: 'stop' }
  | { readonly type: 'stopped' }
  | {
      readonly type: 'fail';
      readonly code: ComputerUseFailureCode;
      readonly message: string;
    }
  | { readonly type: 'reset' };
