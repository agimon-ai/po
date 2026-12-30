import type { DesktopComputerUsePolicySnapshot } from '../types/computerUse';

type Fields = Record<string, unknown>;
export function record(value: unknown): Fields | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Fields) : undefined;
}
export function exactKeys(value: Fields, allowed: readonly string[], label = 'action'): void {
  if (Object.keys(value).some((key) => !allowed.includes(key)))
    throw new Error('The ' + label + ' contains unsupported fields.');
}
function positive(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) > 0;
}
function text(value: unknown, max = 256): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max && !value.includes('\0');
}
export function speed(value: unknown) {
  return ['slow', 'normal', 'fast', 'instant'].includes(value as string);
}
export type LiveGrant = {
  attempt: string;
  target: Fields;
  recorded: boolean;
  vision: boolean;
  control: boolean;
  hybridInput: boolean;
  epoch: number;
  paused: boolean;
  sealed: boolean;
};
export function allowed(live: LiveGrant, policy: DesktopComputerUsePolicySnapshot) {
  const p = policy.liveDesktop;
  return (
    policy.enabled &&
    p.enabled &&
    (!live.vision || p.vision) &&
    (!live.control || p.control) &&
    (!live.hybridInput || p.hybridInput)
  );
}
export function validateLive(a: Fields, now: number): LiveGrant {
  exactKeys(
    a,
    [
      'requestId',
      'activationAttemptId',
      'activationGeneration',
      'target',
      'durationSeconds',
      'createdAt',
      'expiresAt',
      'grantMode',
      'retention',
      'recordingAudio',
      'capabilities',
      'cursorSpeed',
      'keepTrace',
    ],
    'activation',
  );
  const t = record(a.target),
    c = record(a.capabilities);
  if (
    !text(a.activationAttemptId, 128) ||
    !positive(a.activationGeneration) ||
    !t ||
    !c ||
    !positive(a.createdAt) ||
    !positive(a.expiresAt) ||
    a.createdAt > now + 5000 ||
    a.expiresAt <= now ||
    a.expiresAt <= a.createdAt ||
    a.expiresAt - a.createdAt > 120000 ||
    ![300, 900, 1800].includes(a.durationSeconds as number) ||
    !speed(a.cursorSpeed) ||
    a.keepTrace !== false ||
    a.recordingAudio !== 'none' ||
    (a.retention !== 'ephemeral' && a.retention !== 'record')
  )
    throw new Error('Invalid Live confirmation.');
  exactKeys(c, ['vision', 'control', 'hybridInput'], 'capabilities');
  if (
    typeof c.vision !== 'boolean' ||
    typeof c.control !== 'boolean' ||
    typeof c.hybridInput !== 'boolean' ||
    (!c.control && !c.vision) ||
    c.hybridInput ||
    (t.scope === 'display' && c.control) ||
    (!c.vision && a.retention === 'record')
  )
    throw new Error('Invalid Live capabilities.');
  if (t.scope === 'display') {
    exactKeys(
      t,
      ['scope', 'displayId', 'displayName', 'bounds', 'backingScaleFactor', 'topologyFingerprint'],
      'display',
    );
    const b = record(t.bounds);
    if (
      !positive(t.displayId) ||
      !text(t.displayName) ||
      !text(t.topologyFingerprint, 1024) ||
      !Number.isFinite(t.backingScaleFactor) ||
      Number(t.backingScaleFactor) <= 0 ||
      !b ||
      !['x', 'y', 'width', 'height'].every((k) => Number.isFinite(b[k])) ||
      Number(b.width) <= 0 ||
      Number(b.height) <= 0
    )
      throw new Error('Invalid pinned display.');
    exactKeys(b, ['x', 'y', 'width', 'height'], 'bounds');
  } else {
    exactKeys(t, ['bundleId', 'processId', 'windowId', 'applicationName', 'windowTitle'], 'window');
    if (
      !text(t.bundleId, 512) ||
      !positive(t.processId) ||
      !text(t.windowId) ||
      !text(t.applicationName) ||
      !text(t.windowTitle, 1024)
    )
      throw new Error('Invalid Live window.');
  }
  return {
    attempt: a.activationAttemptId,
    target: t,
    recorded: a.retention === 'record',
    vision: c.vision,
    control: c.control,
    hybridInput: c.hybridInput,
    epoch: 1,
    paused: false,
    sealed: false,
  };
}
export function validFence(live: LiveGrant, grantId: string, p: Fields, now: number) {
  const f = record(p.executionFence),
    t = live.target;
  return (
    live.control &&
    !live.paused &&
    !live.sealed &&
    p.epoch === live.epoch &&
    f?.epoch === live.epoch &&
    f.grantId === grantId &&
    positive(f.expiresAt) &&
    f.expiresAt > now + 1500 &&
    positive(f.authorizedAt) &&
    f.authorizedAt <= now &&
    f.authorizedAt + 60000 > now + 1500 &&
    text(f.fingerprint, 64) &&
    /^[a-f0-9]{64}$/u.test(f.fingerprint) &&
    text(f.bundleId, 512) &&
    positive(f.processId) &&
    text(f.windowId) &&
    positive(f.displayId) &&
    text(f.topologyFingerprint, 1024) &&
    positive(f.targetGeneration) &&
    text(f.role) &&
    t.scope !== 'display' &&
    f.bundleId === t.bundleId &&
    f.processId === t.processId &&
    f.windowId === t.windowId
  );
}
