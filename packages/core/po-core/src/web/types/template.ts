import type { ComponentType, ReactNode, RefCallback } from 'react';

/** A setup-only child reservation shown under its parent; it has no runtime of its own. */
export interface WebTemplateRailPendingSetup {
  id: string;
  name: string;
  /** Display copy such as "automatic worktree provisioning". */
  status: string;
  failed: boolean;
  /** What to do next, present once a setup failed or was interrupted. */
  recovery?: string;
}

/** Independent Voice presence shown alongside a session card's status without changing running/phase priority. */
export interface WebTemplateRailVoicePresence {
  mode: 'live' | 'daily';
  state: 'connecting' | 'active' | 'muted';
}
/** Session navigation data available to optional dashboard views. */
export interface WebTemplateRailSession {
  assistantOff?: boolean;
  id: string;
  name: string;
  /** Runtime caller rights. Optional only for standalone template previews. */
  canInteract?: boolean;
  /** 1-based position across the whole rail; digits 1-9 focus it. 0 for a workflow step, which takes no digit. */
  ordinal: number;
  active: boolean;
  /** Rendered under its parent session: one fixed indent, never multiplied by depth. */
  nested: boolean;
  /** The row a nested session renders under. Absent at the top level. */
  parentId?: string;
  /** The spawning package's label for a nested session, such as "worktree". */
  provenance?: string;
  /** The run and job a workflow step's session works on. Absent for other sessions and from an older host. */
  workflowStep?: { runId: string; workflow: string; job: string; step: string; parentJob?: string };
  /** Unfinished workflow runs this session owns or launched. Absent from an older host. */
  workflows?: readonly {
    runId: string;
    name: string;
    state: 'running' | 'paused' | 'waiting';
    job?: string;
  }[];
  /** True when the session's raw parent chain crossed a hidden workflow step before reparenting. */
  viaWorkflowStep?: true;
  /** The session is its workspace's coordinator, the home coordinator in the internal session workspace. */
  coordinator?: boolean;
  /** Shared model hint for changing coordinator role. Absent hides the control; the server authorizes it. */
  coordinatorEligible?: boolean;
  /** The session is a persistent assistant rather than a one-off session. Templates draw the assistant mark for it. */
  assistant?: boolean;
  /**
   * Who an assistant is. Show `name` first and `role` before the status; `name` above stays the session title.
   * Absent for an ordinary session.
   */
  identity?: { name: string; role: string; initials: string };
  /** An assistant that is asleep between wake periods: it keeps its record but runs nothing until it wakes. */
  dormant?: boolean;
  /** How often a dormant assistant wakes, in milliseconds. Absent when it wakes only on demand. */
  wakePeriodMs?: number;
  /** Display copy as of when the rail was built; its elapsed part goes stale. */
  status: string;
  /**
   * The status line's ageing form, present while it shows elapsed time: render
   * LiveDuration with it in place of `status`, so the copy stays current
   * without rebuilding the rail.
   */
  clock?: { label: string; since: number };
  /** The card shows it as running: a display fact, never a permission. Absent from an older host. */
  running?: boolean;
  /** Names shown on hover only when idle with wakeable jobs. */
  backgroundJobs?: readonly string[];
  /** Semantic tone for non-default status cues (e.g. paused workflow) without implying an ask. */
  statusTone?: 'running' | 'paused' | 'waiting' | 'failed';
  /** Optional independent Voice presence for the owning session. Absent when Voice is inactive or on older hosts. */
  voicePresence?: WebTemplateRailVoicePresence;
  awaitingInput: boolean;
  /**
   * How many things wait on the person: each pending approval, an open question, and
   * background work that needs them. Absent when nothing waits; templates show it as a count.
   */
  waitingCount?: number;
  /** Epoch ms the session last moved. Absent from an older host; templates sort those last. */
  lastActivityAt?: number;
  restarting: boolean;
  /**
   * Restart (Reload extensions) is refused while a turn runs, because closing the
   * session aborts the turn. Templates disable the control when true.
   */
  restartBlocked?: boolean;
  /** Same-computer registered destinations. Absent when the source cannot move. */
  move?: {
    workspaceName: string;
    blocked: boolean;
    destinations: readonly { id: string; name: string; root: string }[];
  };
  /** A failed restart; the template shows its own errors for actions it awaits. */
  error?: string;
  git?: { branch: string; dirty: boolean };
  /** User-assigned groups, shown under the branch line. Absent when the session has none. */
  groups?: readonly string[];
  profile?: {
    name: string;
    /** Display name, falling back to the profile name. */
    label: string;
    initials: string;
    /** Ready-to-render image URL; absent while loading or when the profile has no icon. */
    avatarUrl?: string;
  };
  pendingSetups: readonly WebTemplateRailPendingSetup[];
  /** True when this top-level regular or coordinator session is pinned by the person on this device. */
  pinned?: boolean;
  /** True when this session can be pinned (top-level regular and coordinator sessions only). */
  pinEligible?: boolean;
}

/** A pinned top-level regular or coordinator session projected against the currently visible rail workspaces. */
export interface WebTemplateRailPinnedSession {
  session: WebTemplateRailSession;
  workspaceId?: string;
  workspaceName?: string;
  hostId?: string;
  hostLabel?: string;
}

export interface WebTemplateRailWorkspace {
  /** Internal session backing workspace: render its sessions without workspace chrome. */
  kind?: 'session';
  id: string;
  name: string;
  root: string;
  available: boolean;
  /** Sessions recorded without a workspace; offers no create or workspace menu. */
  legacy: boolean;
  /** Its sessions run in a sandbox, which keeps its own records: offers no coordinator. */
  sandboxed?: boolean;
  /** Shared model hint that a new assistant here could act as coordinator. The host's add-assistant dialog decides; templates need not read it. */
  canAddCoordinator?: boolean;
  /** Set only when it has at least two top-level sessions, every one reports git, and all match on branch and dirty. */
  git?: { branch: string; dirty: boolean };
  sessions: readonly WebTemplateRailSession[];
}

/** Resolves undefined on success, or the reason the action failed. */
export type WebTemplateRailResult = Promise<{ error: string } | undefined>;

export type SessionGroupBulkFailureKind = 'validation' | 'partial' | 'unreachable' | 'forbidden' | 'failed';

/** Structured outcome for host-scoped group rename or delete operations. */
export type SessionGroupBulkResult =
  | { ok: true; sessions: number }
  | {
      error: string;
      kind: SessionGroupBulkFailureKind;
      status?: number;
      sessions?: number;
      failed?: readonly string[];
    };

export type SessionGroupBulkActionResult = Promise<SessionGroupBulkResult | { error: string } | undefined>;

export interface WebTemplateRailDirectoryListing {
  path: string;
  parent?: string;
  directories: readonly string[];
}

export interface WebTemplateRailWorkspaceDeclaration {
  name: string;
  instructions?: string;
  workspaceId?: string;
}

export type WebTemplateRailWorkspaceDiscovery =
  | { root: string; declarations: readonly WebTemplateRailWorkspaceDeclaration[] }
  | { unsupported: true }
  | { error: string };

export interface WebTemplateRailDeclaredWorkspaceResult {
  name: string;
  workspaceId?: string;
  error?: string;
}

/** Everything the rail can ask the host to do. Actions that navigate also close a drawer rail. */
export interface WebTemplateRailActions {
  openSession: (sessionId: string) => void;
  renameSession: (sessionId: string, name: string) => void;
  /** Replaces the session's groups, live or dormant. The server trims, deduplicates, and rejects invalid names. */
  setSessionGroups: (sessionId: string, groups: readonly string[]) => WebTemplateRailResult;
  /** Renames a group across writable sessions on one host. */
  renameGroup: (from: string, to: string, hostId?: string) => SessionGroupBulkActionResult;
  /** Removes a group from writable sessions on one host. */
  deleteGroup: (name: string, hostId?: string) => SessionGroupBulkActionResult;
  /** Refreshes validated workspace and session summaries for one host. */
  refreshHostSessions?: (hostId?: string) => WebTemplateRailResult;
  restartSession: (sessionId: string) => void;
  openMoveSession?: (sessionId: string) => void;
  /** Opens sharing for this exact session and host; permissions are read from that server. */
  openSessionSharing?: (sessionId: string) => void;
  /** Moves and restarts in the destination, preserving session identity and history. */
  moveSession?: (sessionId: string, workspaceId: string) => WebTemplateRailResult;
  removeSession: (sessionId: string) => WebTemplateRailResult;
  /** Opens the session history request, rendered by the selected dashboard. */
  resumeSession: (sessionId: string) => void;
  /** Opens a workspace's new-session request, including a plugin's `new-session` fill. */
  createSession: (workspaceId: string) => void;
  /** Opens plain session creation without choosing or displaying a workspace. */
  createGeneralSession?: () => void;
  /**
   * Opens the host's add-assistant dialog: Home without a workspace id, else that workspace. Host id explicitly selects a
   * computer. The person chooses a profile and whether the assistant acts as coordinator; the name predates that choice.
   */
  addCoordinator?: (workspaceId?: string, hostId?: string) => WebTemplateRailResult;
  /** Promotes a session to coordinator, demoting any other in its workspace, or demotes it. */
  setSessionRole?: (
    sessionId: string,
    coordinator: boolean,
    expectedCoordinatorSessionIds?: readonly string[],
    assistant?: boolean,
  ) => WebTemplateRailResult;
  /** Pins or unpins a top-level regular or coordinator session for quick access in this person's rail. */
  setSessionPinned?: (sessionId: string, pinned: boolean) => WebTemplateRailResult;
  resumeInWorkspace: (workspaceId: string) => void;
  openWorkspaceSettings: (workspaceId: string) => void;
  /** Opens a workspace dashboard. Absent on hosts that only support session navigation. */
  openWorkspace?: (workspaceId: string) => void;
  deleteWorkspace: (workspaceId: string) => WebTemplateRailResult;
  openAddWorkspace: () => void;
  closeAddWorkspace: () => void;
  /** Admits a folder, or with no path creates `~/.po/workspace/<name>`. The host closes the dialog on success. */
  addWorkspace: (input: { name: string; path?: string; instructions?: string }) => WebTemplateRailResult;
  discoverWorkspaces?: (path: string) => Promise<WebTemplateRailWorkspaceDiscovery>;
  addDeclaredWorkspaces?: (input: { path: string; names: readonly string[] }) => Promise<{
    results: readonly WebTemplateRailDeclaredWorkspaceResult[];
  }>;
  searchDirectories: (query: string) => Promise<readonly string[]>;
  /** Lists a folder's visible child directories; home when no path is given. */
  listDirectory: (path?: string) => Promise<WebTemplateRailDirectoryListing | { error: string }>;
  removePendingSetup: (sessionId: string, setupId: string) => WebTemplateRailResult;
  /** Opens the Home screen at `/`, where plugins' `home-apps` cards live. */
  openHome: () => void;
  openSettings: () => void;
  /** Plugin menu items for a session; render first inside the session menu's content. */
  renderSessionMenuItems: (sessionId: string) => ReactNode;
}

/** Shared rail state and actions. A dashboard chooses its presentation and dialogs. */
export interface WebTemplateRail {
  /** Internal session groups first, then host workspace order; the legacy group, when present, is last. */
  workspaces: readonly WebTemplateRailWorkspace[];
  /** Visible pinned top-level regular and coordinator sessions, ordered newest pin first. */
  pinnedSessions?: readonly WebTemplateRailPinnedSession[];
  /** Inline error when saving a pin preference failed. */
  pinError?: string;
  /** Home add-assistant targets, one per computer. `coordinated` tells whether that computer's Home already has a coordinator. */
  coordinatorHosts?: readonly { hostId?: string; label: string; coordinated: boolean }[];
  /** Plugin fills for the rail region. */
  pluginContent: ReactNode;
  /** True while the Home screen is shown, so the rail can mark its Home row. */
  homeActive: boolean;
  /** Pending cards that can be acted on from Home. Zero or absent hides the badge. */
  homeAttentionCount?: number;
  /**
   * Present while the add-workspace dialog is open. Render it at the layout root,
   * never inside a drawer that can unmount while closed.
   */
  addWorkspace?: { suggestedPaths: readonly string[] };
  /** Attach to the navigation scroller to preserve its position across scope remounts. */
  scrollRef?: RefCallback<HTMLElement>;
  actions: WebTemplateRailActions;
}

export type VerifiedOwnerSignal = { authGeneration: string } & (
  | { status: 'verified-account'; ownerKey: string }
  | { status: 'unresolved' | 'local-only' }
);
interface HomeHost {
  id: string;
  name: string;
  admittedPluginIds?: readonly string[];
  openOnHostUrl?: string;
}
export interface HostInventoryState {
  status: 'loading' | 'available' | 'error';
  hosts: readonly (HomeHost & { connectivity: 'connected' | 'reconnecting' | 'offline' })[];
  retry(): void;
}

/** A complete dashboard application. The host owns runtime, routes and durable state, never its normal UI. */
export interface WebTemplateContribution {
  id: string;
  label: string;
  description: string;
  /** Optional secondary picker copy about other platforms, such as which layout the phone uses instead. */
  platformNote?: string;
  /** Picker copy, resolved with the current locale. The fallback metadata and id stay unchanged. */
  translateCopy?: (t: (key: string, fallback: string) => string) => {
    label: string;
    description: string;
    platformNote?: string;
  };
  /** 3 since remote access left the rail: it is the `rail-status` slot and its own overlays now. */
  contractVersion: 3;
  graphics?: 'webgl2-v1';
  /** Return to the last admitted parent or Home instead of opening an unrelated session. */
  workspaceFallback?: boolean;
  app: ComponentType<{
    ownerSignal?: VerifiedOwnerSignal;
    hostInventory?: HostInventoryState;
    missingSessionNotice?: { name?: string; workspaceId?: string };
    isSignedInWorkerOrigin?: boolean;
    accountSettings?: ReactNode;
    /** The local presentation API admits host management; remote and hosted shells leave it unavailable. */
    hostManagement?: 'loading' | 'available' | 'unavailable';
    homeHosts?: readonly HomeHost[];
  }>;
  /**
   * A decorative miniature of the layout for the settings picker, drawn with theme token classes so it
   * follows the active theme. It fills its box; the host sizes and labels it. Omit it for a text-only card.
   */
  preview?: ComponentType;
}
