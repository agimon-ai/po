/** Design-only values. These fixtures never read or write host configuration. */
export const settingsDefaults = {
  teamId: 'ABCDE12345',
  physicalAllowed: true,
  maxRunning: '2',
  maxStored: '4',
  model: 'iPhone 16 Pro',
  runtime: 'iOS 18.5',
  warmCount: '0',
  idleMinutes: '10',
  queueSeconds: '120',
};

export const simulatorFields = [
  { key: 'maxRunning', label: 'Running limit', detail: 'Maximum simulators running at once.' },
  { key: 'maxStored', label: 'Stored limit', detail: 'Maximum Po-owned simulators kept on this computer.' },
] as const;

export const advancedFields = [
  { key: 'warmCount', label: 'Keep warm', detail: 'Idle simulators to keep ready.' },
  { key: 'idleMinutes', label: 'Idle timeout (minutes)', detail: 'Stop an unused Po-owned simulator after this long.' },
  { key: 'queueSeconds', label: 'Queue timeout (seconds)', detail: 'How long a session can wait for a simulator.' },
] as const;

export const settingsStates = {
  ready: { text: 'Saved settings (fixture). Runner signing has not been checked.', tone: 'info' as const },
  loading: { text: 'Loading iOS settings (fixture).', tone: 'info' as const },
  dirty: { text: 'Unsaved changes (fixture).', tone: 'warning' as const },
  saving: { text: 'Saving changes on your computer (fixture).', tone: 'info' as const },
  conflict: {
    text: 'Settings changed on your computer. Review the current values before saving again.',
    tone: 'warning' as const,
  },
  'host-changed': {
    text: 'Changed on this computer: Running limit. Your other edits are kept.',
    tone: 'warning' as const,
  },
  unreachable: {
    text: 'Your computer is unreachable. Your draft stays here; nothing can be saved yet.',
    tone: 'error' as const,
  },
  pending: {
    text: 'Saved (fixture). The running iOS service still uses the previous settings. Restart it when ready.',
    tone: 'warning' as const,
  },
};

export type SettingsFixtureState = keyof typeof settingsStates;
export const settingsMockupNotice = 'Interactive mockup. No settings, signing files or devices are changed.';
export const settingsSaveNotice = 'Mockup: these changes would be saved globally. No configuration was written.';
export const physicalAvailabilityNote =
  'Every acquisition still asks for human approval. Excluding a phone does not revoke an active lease. Phones are never erased.';
export const simulatorOwnershipNote = 'Only Po-owned simulators are managed. Your personal simulators are left alone.';

export const fixturePhoneUdid = '00008110-001A000000000001';
export const fixtureStatus = {
  active: true,
  configFile: '/fixture/.po/config.yaml',
  applied: {
    pool: {
      minBooted: 0,
      maxBooted: 2,
      maxDevices: 4,
      idleShutdownMinutes: 10,
      waitTimeoutSeconds: 120,
      deviceType: 'iPhone 16 Pro',
      runtime: 'iOS 18.5',
    },
    developmentTeam: 'ABCDE12345',
    availability: {},
  },
  phones: [
    {
      udid: fixturePhoneUdid,
      name: 'Test iPhone',
      paired: true,
      connected: true,
      leased: false,
      availability: 'available' as const,
    },
  ],
  runtimes: ['iOS 18.5', 'iOS 18.4'].map((name) => ({
    identifier: name,
    name,
    isAvailable: true,
    models: ['iPhone 16 Pro', 'iPhone 16'].map((name) => ({ identifier: name, name })),
  })),
};
