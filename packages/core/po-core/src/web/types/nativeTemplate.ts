import type { Store } from '@tanstack/store';
import type { ComponentType, ReactNode } from 'react';

import type { WebTemplateRailActions, WebTemplateRailWorkspace } from './template';
import type {
  ChildConversationSpec,
  SessionLiveStatus,
  ComposerCapture,
  ToolRendererContribution,
  WebPluginContextItem,
  WebPluginSlotProps,
} from './webPlugin';

/**
 * The cockpit rail's actions a phone session list can call. The same names and results as
 * `WebTemplateRailActions`, so a template's menus behave as the cockpit's do. The app owns the
 * sheets these open (new session, resume); the template owns its own menus and confirmations.
 */
export type NativeTemplateSessionsActions = Pick<
  WebTemplateRailActions,
  | 'openSession'
  | 'renameSession'
  | 'restartSession'
  | 'removeSession'
  | 'resumeSession'
  | 'createSession'
  | 'resumeInWorkspace'
  | 'deleteWorkspace'
> &
  // Optional because the computer may not offer them; a screen hides the entries it cannot run.
  Partial<
    Pick<
      WebTemplateRailActions,
      | 'moveSession'
      | 'openSessionSharing'
      | 'addCoordinator'
      | 'setSessionRole'
      | 'createGeneralSession'
      | 'discoverWorkspaces'
      | 'addDeclaredWorkspaces'
      | 'addWorkspace'
      | 'searchDirectories'
      | 'listDirectory'
      | 'setSessionGroups'
      | 'renameGroup'
      | 'deleteGroup'
      | 'refreshHostSessions'
      | 'removePendingSetup'
      | 'setSessionPinned'
    >
  >;

/**
 * What the phone app hands a template's session list.
 *
 * The app keeps the navigation stack, the tab and the screen title, so a template renders the
 * screen body, its title control and its notices. The data is the cockpit rail's, built by the
 * same model, so a session card means the same thing on both hosts.
 */
export interface NativeTemplateSessionsProps {
  /** Host order; the legacy group, when present, is last. */
  workspaces: readonly WebTemplateRailWorkspace[];
  openSession: (sessionId: string) => void;
  /** Opens one qualified workspace without changing the focused session. */
  openWorkspace?: (workspaceId: string) => void;
  actions: NativeTemplateSessionsActions;
  /** Which computer owns each id, and what each computer can do. IDs stay qualified. */
  hostPresentation?: {
    /** Initial display filter only. An unknown or forgotten computer falls back to All. */
    initialHostId?: string;
    hosts: readonly {
      id: string;
      label: string;
      status: 'connected' | 'connecting' | 'disconnected' | 'update_required';
      /** Whether HTTP actions can run on this computer right now, even while its live feed is still connecting. */
      ready?: boolean;
      /** Whether the first live-feed sessions frame did not arrive within the initial wait window. */
      stalled?: boolean;
      onRetry: () => void;
      /** Creates on this computer, independently of the display filter. */
      createGeneralSession?: () => void;
      /** Opens the add-assistant sheet for this computer's Home, independently of the display filter. */
      createCoordinator?: () => ReturnType<NonNullable<WebTemplateRailActions['addCoordinator']>>;
      addWorkspaceActions?: Pick<WebTemplateRailActions, 'addWorkspace' | 'searchDirectories' | 'listDirectory'> &
        Partial<Pick<WebTemplateRailActions, 'discoverWorkspaces' | 'addDeclaredWorkspaces'>>;
    }[];
    /** Ownership for workspace and session IDs, not a transport selection. */
    hostForId: Readonly<Record<string, string>>;
  };
  /** Places one control beside the app's own screen title; `null` clears it. Absent: keep it in the body. */
  setHeaderAction?: (action: ReactNode) => void;
  /** Compatibility notices about the computers' plugins, for the list to show above its sessions. */
  notices?: readonly { id: string; message: string }[];
  /** Set while every session is unreachable until the phone app updates; the list says why. */
  updateRequired?: string;
  /** Whether the list's group of workspaces without sessions is open, kept on this phone. */
  otherWorkspacesOpen?: boolean;
  setOtherWorkspacesOpen?: (open: boolean) => void;
  /** How the list is arranged, kept on this phone; absent is `workspaces`. */
  sessionView?: NativeSessionView;
  setSessionView?: (view: NativeSessionView) => void;
  /** Ordered host-qualified pinned session IDs (newest pin first), kept on this phone. */
  pinnedSessionIds?: readonly string[];
  /** Inline error when saving a pin preference failed. */
  pinError?: string;
}

/** `workspaces` groups sessions under their workspace; `sessions` is one list, waiting first, then latest change. */
export type NativeSessionView = 'workspaces' | 'sessions';

/** A question Po is waiting on, answered from the session screen. */
export interface NativeTemplateAsk {
  id: string;
  method?: 'select' | 'confirm' | 'input' | 'editor';
  title: string;
  body?: string;
  placeholder?: string;
  options: readonly { id: string; label: string }[];
}

/** What the app's own session header shows, so a template that replaces it can show the same. */
export interface NativeTemplateSessionHeader {
  title: string;
  status: string;
  clock?: { label: string; since: number };
  /** Approvals and failed background work waiting in Activity. */
  waiting: number;
  busy: boolean;
  openActivity: () => void;
}

/** The composer row's options and run controls. */
export interface NativeTemplateComposerOptions {
  /** Runtime controls subscribe here, outside the navigator and transcript. */
  live?: boolean;
  searchFiles?: (query: string) => Promise<string[]>;
  /** Stores a picked file on the computer and returns its path. */
  uploadAttachment?: (
    sessionId: string,
    file: { name: string; mimeType: string; bytes: Uint8Array<ArrayBuffer> },
  ) => Promise<{ path: string; mimeType: string; size: number }>;
  /** A run is in progress: Send steers it and Abort stops it. */
  running?: boolean;
  onAbort?: () => void;
  /** The current preset, shown on the options button. */
  preset?: string;
  onOpenOptions?: () => void;
  /** Images staged for the next message. */
  captures?: readonly ComposerCapture[];
  onRemoveCapture?: (capture: ComposerCapture) => void;
}

/**
 * What the phone app hands a template's session screen on the conversation route.
 * `SessionScreenProps` in `@agimon-ai/po-native-dashboard` extends this, so the two cannot drift.
 * The app keeps navigation, the back control, the Activity stack and its sheets.
 */
export interface NativeTemplateSessionProps {
  sessionId: string;
  slotProps?: WebPluginSlotProps;
  /** The app's default header content. */
  header?: NativeTemplateSessionHeader;
  /** Replaces the header title and right control; `null` restores the app's default. */
  setHeader?: (header: { title?: ReactNode; right?: ReactNode } | null) => void;
  /** Returning false (or a promise resolving to false) means it was not sent, so the draft stays. */
  onSend: (text: string, targetOperationId?: string) => boolean | void | Promise<boolean | void>;
  draft?: string;
  onDraftChange?: (text: string) => void;
  draftStore?: Store<Record<string, string>>;
  /** The runtime conversation subscribes inside the transcript, never in its navigator. */
  liveTranscript?: boolean;
  panel?: ReactNode;
  retainComposer?: boolean;
  /** Finished step panels are history, with no dialog, wake or composition controls. */
  readOnly?: boolean;
  contextItems?: readonly WebPluginContextItem[];
  onRemoveContext?: (source: string, id: string) => void;
  /** Plugin tool cards; undefined shows the plain text fallback. */
  sessionToolRenderer?: (
    sessionId: string,
    toolName: string,
    statuses?: Readonly<Record<string, string>>,
    details?: unknown,
  ) => ToolRendererContribution | undefined;
  statuses?: Readonly<Record<string, string>>;
  ask?: NativeTemplateAsk;
  onAnswer?: (askId: string, value: string) => void;
  onCancel?: (askId: string) => void;
  dialogValue?: string;
  onDialogValueChange?: (value: string) => void;
  /** Why the last reply to the prompt did not leave the phone. */
  promptError?: string;
  /** The session state a plugin prompt renderer reads; the dashboard narrows its shape. */
  promptInput?: {
    dialog: unknown;
    entries: readonly unknown[];
    activeTools: readonly unknown[];
    statuses: Readonly<Record<string, string>>;
  };
  activity?: string;
  error?: string;
  composer?: NativeTemplateComposerOptions;
  /** Present while the session is stopped: its saved history shows, and it can be woken. */
  stopped?: { onWake: () => void; waking: boolean; error?: string; folder: string };
  /** Present while Po on the computer is unreachable: sends are held and Restore is one tap away. */
  offline?: { onRestore: () => void; restoring?: boolean };
  /** Loads the images a reply names and opens the files it links; without it both stay inert. */
  markdown?: NativeTemplateMarkdown;
}

/** How a phone template's Markdown loads images and opens file links, shared with native tool cards. */
export interface NativeTemplateMarkdown {
  loadImage?: (path: string) => Promise<{ url: string; dispose(): void }>;
  onFileLink?: (text: string, explicit?: boolean) => (() => void) | undefined;
}

export interface NativeTemplateChildConversationProps {
  ownerSessionId: string;
  spec: ChildConversationSpec;
  slotProps?: WebPluginSlotProps;
  ownerLiveStatus: SessionLiveStatus;
  childSourceLiveStatus: SessionLiveStatus;
  markdown?: NativeTemplateMarkdown;
  sessionToolRenderer?: NativeTemplateSessionProps['sessionToolRenderer'];
  statuses?: Readonly<Record<string, string>>;
  offline?: NativeTemplateSessionProps['offline'];
  foreground: boolean;
}

/** A v2 phone layout draws both screens, so the list and the conversation always come from one template. */
export interface NativeTemplateScreens {
  sessions: ComponentType<NativeTemplateSessionsProps>;
  session: ComponentType<NativeTemplateSessionProps>;
  childConversation?: ComponentType<NativeTemplateChildConversationProps>;
}

/** A phone layout offered by an admitted package, chosen with `native.template`. */
export interface NativeTemplateContribution {
  id: string;
  label: string;
  description: string;
  translateCopy?: (t: (key: string, fallback: string) => string) => { label: string; description: string };
  contractVersion: 2;
  screens: NativeTemplateScreens;
}
