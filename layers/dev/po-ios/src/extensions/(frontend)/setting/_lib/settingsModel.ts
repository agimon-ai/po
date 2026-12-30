import { IOS_POOL_DEFAULTS } from '../../../../constants/ios';
import type { IosSettingsDraft, IosSettingsStatus } from '../../../../types/iosSettings';

export const poolFields = (
  t: (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) => string = (_key, fallback) =>
    fallback,
) =>
  [
    {
      key: 'maxRunning',
      path: 'maxBooted',
      label: t('ios.ui.runningLimit', 'Running limit'),
      detail: t('ios.ui.maximumSimulatorsRunningAtOnce', 'Maximum simulators running at once.'),
    },
    {
      key: 'maxStored',
      path: 'maxDevices',
      label: t('ios.ui.storedLimit', 'Stored limit'),
      detail: t('ios.ui.maximumPoOwnedSimulatorsKeptOnThis', 'Maximum Po-owned simulators kept on this computer.'),
    },
    {
      key: 'warmCount',
      path: 'minBooted',
      label: t('ios.ui.keepWarm', 'Keep warm'),
      detail: t('ios.ui.idleSimulatorsToKeepReady', 'Idle simulators to keep ready.'),
    },
    {
      key: 'idleMinutes',
      path: 'idleShutdownMinutes',
      label: t('ios.ui.idleTimeoutMinutes', 'Idle timeout (minutes)'),
      detail: t('ios.ui.stopAnUnusedPoOwnedSimulatorAfter', 'Stop an unused Po-owned simulator after this long.'),
    },
    {
      key: 'queueSeconds',
      path: 'waitTimeoutSeconds',
      label: t('ios.ui.queueTimeoutSeconds', 'Queue timeout (seconds)'),
      detail: t('ios.ui.howLongASessionCanWaitFor', 'How long a session can wait for a simulator.'),
    },
  ] as const;
export const physicalAvailabilityNote =
  'Every acquisition still asks for human approval. Excluding a phone does not revoke an active lease. Phones are never erased.';
export const simulatorOwnershipNote = 'Only Po-owned simulators are managed. Your personal simulators are left alone.';
export const safeUdid = (value: string) => /^(?:[a-fA-F0-9]{8}-[a-fA-F0-9]{16}|[a-fA-F0-9]{40})$/.test(value);
export const settingPaths = {
  teamId: ['ios', 'device', 'developmentTeam'],
  model: ['ios', 'pool', 'deviceType'],
  runtime: ['ios', 'pool', 'runtime'],
} as const;
export type SettingsRead = { draft: IosSettingsDraft; hash: string };
type Request = (input: string, init?: RequestInit) => Promise<Response>;
export const emptyDraft = (): IosSettingsDraft => ({
  teamId: '',
  model: '',
  runtime: '',
  availability: {},
  maxRunning: String(IOS_POOL_DEFAULTS.maxBooted),
  maxStored: String(IOS_POOL_DEFAULTS.maxDevices),
  warmCount: String(IOS_POOL_DEFAULTS.minBooted),
  idleMinutes: String(IOS_POOL_DEFAULTS.idleShutdownMinutes),
  queueSeconds: String(IOS_POOL_DEFAULTS.waitTimeoutSeconds),
});
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
export async function readSettings(
  request: Request,
  udids: readonly string[],
  t: (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) => string = (_key, fallback) =>
    fallback,
): Promise<SettingsRead> {
  const search = new URLSearchParams({ repoRoot: '' });
  const paths: Array<{ key: keyof Omit<IosSettingsDraft, 'availability'>; path: readonly string[] }> = [
    ...Object.entries(settingPaths).map(([key, path]) => ({ key: key as keyof typeof settingPaths, path })),
    ...poolFields().map((field) => ({ key: field.key, path: ['ios', 'pool', field.path] })),
  ];
  for (const { path } of paths) search.append('key', path.join('.'));
  for (const udid of udids.filter(safeUdid)) search.append('key', `ios.device.availability.${udid}`);
  const response = await request(`/api/settings?${search}`);
  const body: unknown = await response.json();
  if (
    !response.ok ||
    !record(body) ||
    !record(body.values) ||
    !record(body.hashes) ||
    typeof body.hashes.host !== 'string'
  )
    throw new Error(
      t('ios.ui.couldNotReadHostIOSSettingsYour', 'Could not read host iOS settings. Your draft is unchanged.'),
    );
  const values = body.values;
  const draft = emptyDraft();
  const valueAt = (path: readonly string[]) => {
    const entry = values[path.join('.')];
    return record(entry) && typeof entry.value === 'string' ? entry.value : undefined;
  };
  for (const { key, path } of paths) draft[key] = valueAt(path) ?? draft[key];
  for (const udid of udids.filter(safeUdid)) {
    draft.availability[udid] =
      valueAt(['ios', 'device', 'availability', udid]) === 'excluded' ? 'excluded' : 'available';
  }
  return { draft, hash: body.hashes.host };
}

export type ScalarSettingKey = keyof Omit<IosSettingsDraft, 'availability'>;

const poolKeySet = new Set<string>(['maxRunning', 'maxStored', 'warmCount', 'idleMinutes', 'queueSeconds']);

export function sameSetting(key: ScalarSettingKey, a: string, b: string): boolean {
  if (poolKeySet.has(key) && /^\d+$/.test(a) && /^\d+$/.test(b)) return Number(a) === Number(b);
  return a === b;
}

export function sameDraft(a: IosSettingsDraft, b: IosSettingsDraft): boolean {
  const keys: ScalarSettingKey[] = [
    'teamId',
    'model',
    'runtime',
    'maxRunning',
    'maxStored',
    'warmCount',
    'idleMinutes',
    'queueSeconds',
  ];
  if (keys.some((key) => !sameSetting(key, a[key], b[key]))) return false;
  const udids = new Set([...Object.keys(a.availability), ...Object.keys(b.availability)]);
  for (const udid of udids) {
    if ((a.availability[udid] ?? 'available') !== (b.availability[udid] ?? 'available')) return false;
  }
  return true;
}

export function rebaseDraft(
  before: IosSettingsDraft,
  mine: IosSettingsDraft,
  fresh: IosSettingsDraft,
): { draft: IosSettingsDraft; hostChanged: string[] } {
  const hostChanged: string[] = [];
  const next: IosSettingsDraft = { ...fresh, availability: {} };
  const keys: ScalarSettingKey[] = [
    'teamId',
    'model',
    'runtime',
    'maxRunning',
    'maxStored',
    'warmCount',
    'idleMinutes',
    'queueSeconds',
  ];
  for (const key of keys) {
    next[key] = !sameSetting(key, mine[key], before[key]) ? mine[key] : fresh[key];
    if (!sameSetting(key, fresh[key], before[key])) hostChanged.push(key);
  }
  const udids = new Set([
    ...Object.keys(before.availability),
    ...Object.keys(mine.availability),
    ...Object.keys(fresh.availability),
  ]);
  for (const udid of udids) {
    const bVal = before.availability[udid] ?? 'available';
    const mVal = mine.availability[udid] ?? 'available';
    const fVal = fresh.availability[udid] ?? 'available';
    const chosen = mVal !== bVal ? mVal : fVal;
    if (udid in fresh.availability || udid in mine.availability) next.availability[udid] = chosen;
    if (fVal !== bVal) hostChanged.push(udid);
  }
  return { draft: next, hostChanged };
}

export function settingFieldLabel(
  key: string,
  status: IosSettingsStatus | undefined,
  t: (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) => string = (_key, fallback) =>
    fallback,
): string {
  if (key === 'teamId') return t('ios.ui.appleDevelopmentTeamID', 'Apple Development Team ID');
  if (key === 'model') return t('ios.ui.defaultModel', 'Default model');
  if (key === 'runtime') return t('ios.ui.defaultRuntime', 'Default runtime');
  const pool = poolFields(t).find((field) => field.key === key);
  if (pool) return pool.label;
  return status?.phones.find((phone) => phone.udid === key)?.name || key;
}

/** Scalar edits only. The host validates and atomically writes the complete document. */
export function settingsEdits(
  draft: IosSettingsDraft,
  saved: IosSettingsDraft,
  t: (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) => string = (_key, fallback) =>
    fallback,
) {
  const edits: Array<{ keyPath: readonly string[]; value: string | number | null }> = [];
  if (draft.teamId && !/^[A-Z0-9]{10}$/.test(draft.teamId))
    throw new Error(
      t('ios.ui.teamIDMustContain10UppercaseLetters', 'Team ID must contain 10 uppercase letters or digits.'),
    );
  for (const [key, keyPath] of Object.entries(settingPaths) as Array<[keyof typeof settingPaths, readonly string[]]>) {
    if (!sameSetting(key, draft[key], saved[key])) edits.push({ keyPath, value: draft[key] || null });
  }
  for (const field of poolFields(t)) {
    const value = Number(draft[field.key]);
    const minimum = field.key === 'warmCount' || field.key === 'queueSeconds' ? 0 : 1;
    if (!/^\d+$/.test(draft[field.key]) || !Number.isSafeInteger(value) || value < minimum)
      throw new Error(
        t('ios.ui.minimumWholeNumber', '{label} must be a whole number of at least {minimum}.', {
          label: field.label,
          minimum,
        }),
      );
    if (!sameSetting(field.key, draft[field.key], saved[field.key]))
      edits.push({ keyPath: ['ios', 'pool', field.path], value });
  }
  if (Number(draft.warmCount) > Number(draft.maxRunning) || Number(draft.maxRunning) > Number(draft.maxStored))
    throw new Error(
      t(
        'ios.ui.keepWarmMustNotExceedTheRunning',
        'Keep warm must not exceed the running limit, and the running limit must not exceed the stored limit.',
      ),
    );
  for (const [udid, value] of Object.entries(draft.availability)) {
    if (!safeUdid(udid) || (value !== 'available' && value !== 'excluded'))
      throw new Error(t('ios.ui.invalidPhoneAvailability', 'Invalid phone availability.'));
    if (value !== (saved.availability[udid] ?? 'available'))
      edits.push({ keyPath: ['ios', 'device', 'availability', udid], value });
  }
  if (edits.length > 100) throw new Error(t('ios.ui.saveAtMost100SettingsAtA', 'Save at most 100 settings at a time.'));
  return edits;
}

export function pendingActivation(draft: IosSettingsDraft, status?: IosSettingsStatus): boolean {
  if (!status?.active || !status.applied) return true;
  const applied = status.applied;
  return (
    draft.teamId !== (applied.developmentTeam ?? '') ||
    draft.model !== (applied.pool.deviceType ?? '') ||
    draft.runtime !== (applied.pool.runtime ?? '') ||
    poolFields().some((field) => Number(draft[field.key]) !== applied.pool[field.path]) ||
    Object.entries(draft.availability).some(([udid, state]) => state !== (applied.availability[udid] ?? 'available'))
  );
}

/** The settings host may reconnect to a different version, so reject malformed replies. */
export function parseSettingsStatus(value: unknown): IosSettingsStatus | undefined {
  if (
    !record(value) ||
    typeof value.active !== 'boolean' ||
    typeof value.configFile !== 'string' ||
    !Array.isArray(value.phones) ||
    !Array.isArray(value.runtimes)
  )
    return undefined;
  if (value.inventoryError !== undefined && typeof value.inventoryError !== 'string') return undefined;
  if (value.runtimeError !== undefined && typeof value.runtimeError !== 'string') return undefined;
  const choice = (item: unknown) =>
    record(item) && typeof item.identifier === 'string' && typeof item.name === 'string';
  if (
    value.phones.some(
      (phone) =>
        !record(phone) ||
        typeof phone.udid !== 'string' ||
        typeof phone.name !== 'string' ||
        typeof phone.paired !== 'boolean' ||
        typeof phone.connected !== 'boolean' ||
        typeof phone.leased !== 'boolean' ||
        (phone.availability !== 'available' && phone.availability !== 'excluded'),
    )
  )
    return undefined;
  if (
    value.runtimes.some(
      (runtime) =>
        !record(runtime) ||
        !choice(runtime) ||
        typeof runtime.isAvailable !== 'boolean' ||
        !Array.isArray(runtime.models) ||
        runtime.models.some((model) => !choice(model)),
    )
  )
    return undefined;
  if (value.applied !== undefined) {
    const applied = value.applied;
    if (!record(applied) || !record(applied.pool) || !record(applied.availability)) return undefined;
    const pool = applied.pool;
    if (poolFields().some((field) => typeof pool[field.path] !== 'number' || !Number.isSafeInteger(pool[field.path])))
      return undefined;
    if (
      (pool.deviceType !== undefined && typeof pool.deviceType !== 'string') ||
      (pool.runtime !== undefined && typeof pool.runtime !== 'string')
    )
      return undefined;
    if (applied.developmentTeam !== undefined && typeof applied.developmentTeam !== 'string') return undefined;
    if (
      Object.entries(applied.availability).some(
        ([udid, state]) => !safeUdid(udid) || (state !== 'available' && state !== 'excluded'),
      )
    )
      return undefined;
  }
  return value as unknown as IosSettingsStatus;
}
