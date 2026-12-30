import type { PoApiScope } from '../schemas/packageApi';

/** Optional data on a Home attention fill. Read the same actionable items as its card, without fetching. */
export interface HomeAttentionCountSource {
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => number;
}
/** Host-owned declarations are visible throughout the client scope tree. */
export const HOST_SLOT_METADATA = {
  home: { slot: 'home', scope: 'host', description: 'Typed Home content and launch contributions.', kind: 'data' },
  homeApps: {
    slot: 'home-apps',
    scope: 'host',
    description: 'Plugin cards on Home. Set data.column to side for the narrow column.',
    parent: 'home',
    kind: 'component',
  },
  dashboardTiles: {
    slot: 'dashboard-tiles',
    scope: 'host',
    description: 'Host-framed body-only tiles on Home and workspace dashboards.',
    kind: 'component',
  },
  homeAttention: {
    slot: 'home-attention',
    scope: 'host',
    description: 'Plugin-framed Home cards for things waiting on the person.',
    parent: 'home',
    kind: 'component',
  },
  overlay: {
    slot: 'overlay',
    scope: 'host',
    description: 'Overlays above the cockpit, such as a microphone dialog.',
    kind: 'component',
  },
  rail: {
    slot: 'rail',
    scope: 'host',
    description:
      'Plugin navigation items. Web templates group rail fills under Apps (collapsed by default); native shows them directly in the drawer. See help-how-to-create-plugin.',
    kind: 'component',
  },
  railStatus: {
    slot: 'rail-status',
    scope: 'host',
    description:
      'Status controls in the cockpit rail, such as remote access. A template may place the slot in several spots, each inside an element whose data-rail-status names it (elegant-action, elegant-banner, advanced-action, advanced-banner, desktop-action); a fill reads the name and draws to match. Web only.',
    kind: 'component',
  },
  context: {
    slot: 'context',
    scope: 'host',
    description: 'Context panels beside the session conversation.',
    kind: 'component',
  },
  selectionBar: {
    slot: 'selection-bar',
    scope: 'host',
    description: 'Actions for the current text selection.',
    kind: 'component',
  },
  activity: {
    slot: 'activity',
    scope: 'host',
    description: 'Session activity panels, with explicit child slots for activity groups.',
    kind: 'component',
  },
  activityPromo: {
    slot: 'activity-promo',
    scope: 'host',
    description: 'Compact actions inside the activity promo card, such as Explore.',
    parent: 'activity',
    kind: 'component',
  },
  conversationStrip: {
    slot: 'conversation-strip',
    scope: 'host',
    description:
      'A one-line strip above a session conversation, such as the workflow run a step session belongs to. Render nothing when it does not apply.',
    kind: 'component',
  },
  outbackVoice: {
    slot: 'outback.voice',
    scope: 'host',
    description: 'Hands-free voice controls in the Outback dock, separate from composer dictation.',
    kind: 'component',
  },
  composerActions: {
    slot: 'composer-actions',
    scope: 'host',
    description: 'Action controls beside the session composer.',
    kind: 'component',
  },
  composerMenu: {
    slot: 'composer-menu',
    scope: 'host',
    description: 'Items in the session composer menu.',
    kind: 'component',
  },
  composerAttention: {
    slot: 'composer-attention',
    scope: 'host',
    description: 'Nonblocking session attention alongside the composer.',
    kind: 'component',
  },
  dialogPrompt: {
    slot: 'dialog-prompt',
    scope: 'host',
    description: 'Typed data fills that claim synchronous blocking dialogs independently of a tool card.',
    kind: 'data',
  },
  sessionSetupActions: {
    slot: 'session-setup-actions',
    scope: 'host',
    description:
      'Typed data fills that claim a pending session setup and remove it through the host transport, for web or native.',
    kind: 'data',
  },
  messageContextCard: {
    slot: 'message-context-card',
    scope: 'host',
    description:
      "Draws a structured context item (such as an Author capture) as a card in a message's attachment stack. Web and native.",
    kind: 'data',
  },
  sessionMenu: { slot: 'session-menu', scope: 'host', description: 'Items in the session menu.', kind: 'component' },
  sessionHeaderActions: {
    slot: 'session-header-actions',
    scope: 'host',
    description:
      "Controls in the phone session header beside Activity, for the header's session. The phone passes `dashboardApi` bound to the session's own computer. Native only; web session actions go in session-menu.",
    kind: 'component',
  },
  newSession: {
    slot: 'new-session',
    scope: 'host',
    description: 'A workspace fill replacing the host new-session dialog.',
    kind: 'component',
  },
  page: {
    slot: 'page',
    scope: 'host',
    description: 'A full page at /page/<fill id> in the main area beside the sidebar.',
    kind: 'component',
  },
  // Customisation slots every template gets: the host renders them, so a person's own package
  // changes whichever template is selected without forking it.
  backdrop: {
    slot: 'backdrop',
    scope: 'host',
    description:
      'A background behind the whole cockpit. Only the one chosen in web.backdrop shows (Po bamboo by default); data { label, description } names it in Settings.',
    kind: 'component',
  },
  ambient: {
    slot: 'ambient',
    scope: 'host',
    description: 'Invisible, always-mounted fills for app-wide extras such as music. Web only.',
    kind: 'component',
  },
  composerRegion: {
    slot: 'composer-region',
    scope: 'host',
    description:
      'Wraps the session composer. Each fill receives the region as children and may decorate or replace it.',
    kind: 'component',
  },
  emptyStateRegion: {
    slot: 'empty-state-region',
    scope: 'host',
    description:
      'Wraps the empty conversation. Each fill receives the region as children and may decorate or replace it.',
    kind: 'component',
  },
  onboardingRegion: {
    slot: 'onboarding-region',
    scope: 'host',
    description:
      'Wraps the full-window first-run setup shown in place of the template: on the web while the host has no session and no workspace, on a phone until it pairs a computer. Each fill receives the setup as children and may decorate or replace it.',
    kind: 'component',
  },
  accountRegion: {
    slot: 'account-region',
    scope: 'host',
    description:
      "Wraps the account entry: at the foot of the web rail where this Po can sign in to Po, and Settings' Account row on a phone. Each fill receives the entry as children and may decorate or replace it.",
    kind: 'component',
  },
} as const;

export const HOST_SLOTS = Object.fromEntries(
  Object.entries(HOST_SLOT_METADATA).map(([key, declaration]) => [key, declaration.slot]),
) as { readonly [K in keyof typeof HOST_SLOT_METADATA]: (typeof HOST_SLOT_METADATA)[K]['slot'] };

/**
 * The `data-po-region` names templates put on their layout roots: the documented hooks a
 * person's own CSS targets. Test ids are not a contract; these are.
 */
export const PO_REGIONS = {
  rail: 'rail',
  header: 'header',
  content: 'content',
  composer: 'composer',
  controls: 'controls',
  activity: 'activity',
  settings: 'settings',
  backdrop: 'backdrop',
} as const;

export type PoRegion = (typeof PO_REGIONS)[keyof typeof PO_REGIONS];

/**
 * The drag data type for a Po file reference moved between plugins, such as an
 * Artifacts row dropped on a canvas board. The value is `JSON.stringify` of a
 * `PoDragReference`; sources also set `text/plain` to `@<reference>` so a plain
 * text field receives the mention.
 */
export const PO_REFERENCE_DRAG_TYPE = 'application/x-po-reference';

export interface PoDragReference {
  /** The session whose files `reference` resolves against. */
  sessionId: string;
  /** A reference such as `artifact:<path>`. */
  reference: string;
}

/** The keyed slot an activity group explicitly declares, not a dotted-name hierarchy inference. */
export function activityGroupSlot(name: string): string {
  return `${HOST_SLOTS.activity}.${name}`;
}

export function activityGroupSlotMetadata(name: string, scope: PoApiScope) {
  return {
    slot: activityGroupSlot(name),
    description: `Activity sections in the ${name} group.`,
    parent: HOST_SLOTS.activity,
    kind: 'component' as const,
    scope,
  };
}
