/** Deterministic design data only. No URLs, device IDs or runtime leases. */
export const BUILD = { name: 'Meadow.ipa', number: 48, size: '134 MB', identity: 'meadow-build-48' } as const;

export const ACTIVITY_STATES = {
  ready: { note: '', action: 'Download build', blocked: false },
  empty: { note: 'No build is registered for this session.', action: 'Download build', blocked: true },
  pending: { note: '', action: 'Download build', blocked: true },
  'approval-pending': {
    note: '',
    action: 'Download build',
    blocked: false,
  },
  'preparing-link': {
    note: '',
    action: 'Download build',
    blocked: false,
  },
  expired: {
    note: '',
    action: 'Download build',
    blocked: false,
  },
  revoked: {
    note: '',
    action: 'Download build',
    blocked: false,
  },
  'build-changed': {
    note: '',
    action: 'Download build',
    blocked: false,
  },
  'remote-off': {
    note: '',
    action: 'Download build',
    blocked: false,
  },
  offline: {
    note: '',
    action: 'Download build',
    blocked: false,
  },
  'other-session': {
    note: '',
    action: 'Download build',
    blocked: false,
  },
  unavailable: {
    note: '',
    action: 'Download build',
    blocked: false,
  },
} as const;
export type ActivityState = keyof typeof ACTIVITY_STATES;

export const DOWNLOAD_LINK_NOTE = 'Links expire after 10 minutes. Anyone with the link can download.';

export const VIEWER_STATES = {
  current: {
    status: 'Updated just now',
    note: "Po controls this session's simulator.",
    placeholder: '',
    frame: true,
  },
  connecting: {
    status: 'Waiting for first frame',
    note: "Po controls this session's simulator.",
    placeholder: 'Connecting to the simulator screen.',
    frame: false,
  },
  retrying: {
    status: 'Connection unavailable',
    note: "Po controls this session's simulator.",
    placeholder: 'Trying to reconnect.',
    frame: false,
  },
  hidden: {
    status: 'Capture paused while hidden',
    note: "Po controls this session's simulator.",
    placeholder: 'Screen updates resume when this tab is visible.',
    frame: false,
  },
  'inventory-error': {
    status: 'Connection unavailable',
    note: undefined,
    placeholder: "Po cannot read this session's devices right now. The view resumes when it can.",
    frame: false,
  },
  'capture-unavailable': {
    status: 'Screen capture unavailable',
    note: "Po controls this session's simulator.",
    placeholder: "Po cannot capture this simulator's screen.",
    frame: false,
  },
  released: {
    status: 'Device released or ownership changed',
    note: undefined,
    placeholder: 'This simulator is no longer held by this session. Close this view; ask Po if you need it again.',
    frame: false,
  },
} as const;
export type ViewerState = keyof typeof VIEWER_STATES;

export function inventoryFixture(count: number) {
  const sameModel =
    count >= 4
      ? [
          {
            id: 'sim-owned-3F9A21',
            kind: 'simulator' as const,
            state: 'owned' as const,
            name: 'iPhone 16 Pro',
            detail: 'iOS 18.5 · Running',
            identity: '3F9A21',
            canView: true,
          },
          {
            id: 'sim-owned-B07C5E',
            kind: 'simulator' as const,
            state: 'owned' as const,
            name: 'iPhone 16 Pro',
            detail: 'iOS 18.5 · Running',
            identity: 'B07C5E',
            canView: true,
          },
        ]
      : [];
  const remaining = Math.max(0, count - sameModel.length);
  return [
    ...sameModel,
    ...Array.from({ length: remaining }, (_, index) => ({
      id: `sim-${index}`,
      kind: 'simulator' as const,
      state: (index === 0 && sameModel.length === 0 ? 'owned' : 'available') as 'owned' | 'available',
      name: index === 1 ? 'iPhone 16' : 'iPhone 16 Pro',
      detail: index === 0 && sameModel.length === 0 ? 'iOS 18.5 · Running' : 'iOS 18.5 · Not running',
      ...(remaining + sameModel.length > 1 && index !== 1
        ? {
            identity: `po-pool-${index === 0 ? '2abe9e54' : index.toString(16).padStart(8, '0')}`,
          }
        : {}),
      canView: index === 0 && sameModel.length === 0,
    })),
    {
      id: 'phone-1',
      kind: 'device' as const,
      state: 'disconnected' as const,
      name: 'Tess’s iPhone',
      detail: 'iPhone 11 Pro Max · iOS 26.5',
      canView: false,
    },
    {
      id: 'phone-2',
      kind: 'device' as const,
      state: 'disconnected' as const,
      name: 'iPhone',
      detail: 'iPhone 15 Pro · iOS 27.2.1',
      canView: false,
    },
  ];
}
