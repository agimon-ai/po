import type { PoHubMediaRegistration } from '@agimon-ai/po-core/hubChannel';
import { isPoClientToken } from '@agimon-ai/po-core/native';

export const VOICE_OWNERSHIP_PROTOCOL_VERSION = 5;
export const VOICE_OWNERSHIP_LEASE_MS = 15_000;
/** Allow browser permission and device selection to finish before ownership is acknowledged. */
export const VOICE_OWNERSHIP_COMMAND_TIMEOUT_MS = 30_000;
export const VOICE_PAIRED_COMMAND_TIMEOUT_MS = 35_000;
export const VOICE_TARGET_READY_MS = 10_000;
export const VOICE_COMMIT_GRACE_MS = 2_000;
export const VOICE_OWNERSHIP_HEARTBEAT_MS = 5_000;
export const MAX_HOP_BUDGET_MS = 90_000;
export const VOICE_OWNERSHIP_MAX_TARGETS = 32;
export const VOICE_OWNERSHIP_FRAME_TYPE = 'voice_ownership';
export const VOICE_OWNERSHIP_ROUTES = {
  state: '/hub/ownership/state',
  openDaily: '/hub/ownership/open-daily',
  command: '/hub/ownership/command',
  reject: '/hub/ownership/reject',
  sync: '/host/ownership/sync',
} as const;

export type VoiceOwnershipAction =
  | 'catalog'
  | 'prepare'
  | 'activate'
  | 'deactivate'
  | 'readiness'
  | 'fence'
  | 'commit-activation'
  | 'renew-activation';

export interface VoiceOwnershipRegistration {
  version: typeof VOICE_OWNERSHIP_PROTOCOL_VERSION;
  deviceId?: string;
  leaseId: string;
  revision: number;
  label: string;
  eligible: boolean;
  active: boolean;
}

export interface VoiceOwnershipTarget {
  sessionId?: string;
  handle: string;
  label: string;
  order: number;
}

export interface VoiceOwnershipDevice {
  logicalDeviceId: string;
  registrationId: string;
  registrationGeneration: number;
  label: string;
  deviceCatalogRevision: string;
}

export interface VoiceDeviceSelection {
  targetDeviceId?: string;
  registrationId?: string;
  deviceCatalogRevision?: string;
}

/** Resolve only within a host-authorized catalog. Never disclose whether another principal owns the device. */
export function resolveVoiceDevice(
  devices: readonly VoiceOwnershipDevice[],
  selection: VoiceDeviceSelection,
  revision: string,
): VoiceOwnershipDevice | undefined {
  if (
    selection.targetDeviceId === undefined &&
    selection.registrationId === undefined &&
    selection.deviceCatalogRevision === undefined
  )
    return undefined;
  if (!devices.length || !selection.targetDeviceId) throw new Error('deviceUnavailable');
  if ((selection.deviceCatalogRevision ?? revision) !== devices[0]!.deviceCatalogRevision)
    throw new Error('staleCatalog');
  const matches = devices.filter(
    (device) =>
      device.logicalDeviceId === selection.targetDeviceId &&
      (selection.registrationId === undefined || device.registrationId === selection.registrationId),
  );
  if (matches.length > 1) throw new Error('ambiguousDevice');
  if (!matches[0]) throw new Error('deviceUnavailable');
  return matches[0];
}

export interface VoiceOwnershipCommand {
  devices?: readonly VoiceOwnershipDevice[];
  version: typeof VOICE_OWNERSHIP_PROTOCOL_VERSION;
  commandId: string;
  activationRequestId?: string;
  /** Local monotonic clock only. Peer transport converts this to a signed remaining budget. */
  transactionDeadlineMono?: number;
  commitMode?: 'origin_commit';
  commitToken?: string;
  action: VoiceOwnershipAction;
  targets?: VoiceOwnershipTarget[];
  catalogRevision?: string;
  handoffId?: string;
  controllerId?: string;
  leaseId?: string;
  revision?: number;
}

export interface VoiceOwnershipAcknowledgement {
  version: typeof VOICE_OWNERSHIP_PROTOCOL_VERSION;
  commandId: string;
  action: VoiceOwnershipAction;
  ok: boolean;
  active: boolean;
  error?: string;
}

export interface VoiceOwnershipActivationRequest {
  version: typeof VOICE_OWNERSHIP_PROTOCOL_VERSION;
  requestId: string;
}

export const DAILY_TRANSFER_MS = 90_000;
export interface VoiceTransferEnvelope {
  transferId: string;
  sourceSessionId: string;
  targetSessionId: string;
  targetDeviceId: string;
  mode: 'dailyWork' | 'live';
  phase: 'waiting' | 'preparing' | 'rebinding' | 'committed' | 'failed' | 'cancelled' | 'held';
  heldCount: number;
  heldBytes?: number;
  deadlineMs: number;
  terminalOutcome: null | 'committed' | 'rolledBack' | 'cancelled' | 'expired' | 'failed';
}
export interface VoiceOwnershipHandoffRequest extends VoiceDeviceSelection {
  deadlineMs?: number;
  version: typeof VOICE_OWNERSHIP_PROTOCOL_VERSION;
  requestId: string;
  handle: string;
  catalogRevision: string;
}

export interface VoiceOwnershipSessionSnapshot {
  /** Trusted direct events only. Never parsed from the wire. */
  mediaRegistration?: PoHubMediaRegistration;
  devices?: readonly VoiceOwnershipDevice[];
  registration?: VoiceOwnershipRegistration;
  targets: VoiceOwnershipTarget[];
  catalogRevision?: string;
  activation?: VoiceOwnershipActivationRequest;
  handoff?: VoiceOwnershipHandoffRequest;
  pendingTransfer?: {
    request: VoiceOwnershipHandoffRequest;
    phase: 'waiting' | 'cancelled' | 'expired';
    heldCount: number;
  };
  acknowledgement?: VoiceOwnershipAcknowledgement;
}

const OWNERSHIP_SNAPSHOT_KEYS = [
  'devices',
  'registration',
  'targets',
  'catalogRevision',
  'activation',
  'handoff',
  'pendingTransfer',
  'acknowledgement',
] as const;

export function parseVoiceOwnershipSessionSnapshot(value: unknown): VoiceOwnershipSessionSnapshot | undefined {
  const input = record(value);
  if (input === undefined || !exact(input, OWNERSHIP_SNAPSHOT_KEYS)) return undefined;
  const registration = parseVoiceOwnershipRegistration(input.registration);
  const targets = parseVoiceOwnershipTargets(input.targets);
  const catalogRevision = input.catalogRevision === undefined ? undefined : idValue(input.catalogRevision);
  const activation = parseVoiceOwnershipActivationRequest(input.activation);
  const handoff = parseVoiceOwnershipHandoffRequest(input.handoff);
  const pending = record(input.pendingTransfer);
  if (
    input.pendingTransfer !== undefined &&
    (!pending ||
      handoff ||
      !exact(pending, ['request', 'phase', 'heldCount']) ||
      !parseVoiceOwnershipHandoffRequest(pending.request)?.deadlineMs ||
      !['waiting', 'cancelled', 'expired'].includes(pending.phase as string) ||
      !revision(pending.heldCount) ||
      (pending.phase === 'waiting') !== pending.heldCount > 0)
  )
    return undefined;
  const acknowledgement = parseVoiceOwnershipAcknowledgement(input.acknowledgement);
  if (
    !validDevices(input.devices) ||
    targets === undefined ||
    (input.registration !== undefined && registration === undefined) ||
    (input.catalogRevision !== undefined && catalogRevision === undefined) ||
    (input.activation !== undefined && activation === undefined) ||
    (input.handoff !== undefined && handoff === undefined) ||
    (input.acknowledgement !== undefined && acknowledgement === undefined)
  )
    return undefined;
  return {
    ...(registration === undefined ? {} : { registration }),
    ...(input.devices === undefined ? {} : { devices: input.devices }),
    targets,
    ...(catalogRevision === undefined ? {} : { catalogRevision }),
    ...(activation === undefined ? {} : { activation }),
    ...(pending && { pendingTransfer: pending as VoiceOwnershipSessionSnapshot['pendingTransfer'] }),
    ...(handoff === undefined ? {} : { handoff }),
    ...(acknowledgement === undefined ? {} : { acknowledgement }),
  };
}

export interface BrowserVoiceOwnershipPayload {
  type: 'browser-media-session';
  deviceId: string;
  version: typeof VOICE_OWNERSHIP_PROTOCOL_VERSION;
  activeSessionId: string | null;
  transfer?: VoiceTransferEnvelope;
  handoff?: {
    id: string;
    phase: 'preparing' | 'rebinding' | 'failed';
    sourceSessionId: string;
    targetSessionId?: string;
  };
}

const ID_PATTERN = /^[A-Za-z0-9._:-]+$/u;

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function exact(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key));
}

function id(value: unknown, maximum = 128): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maximum && ID_PATTERN.test(value);
}

function idValue(value: unknown): string | undefined {
  return id(value) ? value : undefined;
}

function revision(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function action(value: unknown): value is VoiceOwnershipAction {
  return (
    value === 'catalog' ||
    value === 'prepare' ||
    value === 'activate' ||
    value === 'deactivate' ||
    value === 'readiness' ||
    value === 'commit-activation' ||
    value === 'renew-activation' ||
    value === 'fence'
  );
}

export function parseVoiceOwnershipRegistration(value: unknown): VoiceOwnershipRegistration | undefined {
  const input = record(value);
  if (
    input === undefined ||
    !exact(input, ['version', 'deviceId', 'leaseId', 'revision', 'label', 'eligible', 'active']) ||
    input.version !== VOICE_OWNERSHIP_PROTOCOL_VERSION ||
    (input.deviceId !== undefined && !isPoClientToken(input.deviceId)) ||
    !id(input.leaseId) ||
    !revision(input.revision) ||
    typeof input.label !== 'string' ||
    input.label.length < 1 ||
    input.label.length > 80 ||
    typeof input.eligible !== 'boolean' ||
    typeof input.active !== 'boolean'
  )
    return undefined;
  return input as unknown as VoiceOwnershipRegistration;
}

export function parseVoiceOwnershipTargets(value: unknown): VoiceOwnershipTarget[] | undefined {
  if (!Array.isArray(value) || value.length > VOICE_OWNERSHIP_MAX_TARGETS) return undefined;
  const handles = new Set<string>();
  const orders = new Set<number>();
  for (const target of value) {
    const candidate = record(target);
    if (
      candidate === undefined ||
      !exact(candidate, ['sessionId', 'handle', 'label', 'order']) ||
      (candidate.sessionId !== undefined &&
        (typeof candidate.sessionId !== 'string' || !candidate.sessionId.trim() || candidate.sessionId.length > 512)) ||
      !id(candidate.handle) ||
      typeof candidate.label !== 'string' ||
      candidate.label.length < 1 ||
      candidate.label.length > 80 ||
      !Number.isSafeInteger(candidate.order) ||
      (candidate.order as number) < 1 ||
      (candidate.order as number) > 10_000 ||
      handles.has(candidate.handle) ||
      orders.has(candidate.order as number)
    )
      return undefined;
    handles.add(candidate.handle);
    orders.add(candidate.order as number);
  }
  return value as VoiceOwnershipTarget[];
}

export function validDevices(value: unknown): value is readonly VoiceOwnershipDevice[] | undefined {
  if (value === undefined) return true;
  if (!Array.isArray(value) || value.length > 256) return false;
  const seen = new Set<string>();
  return value.every((row) => {
    const device = record(row);
    if (
      !device ||
      !exact(device, [
        'logicalDeviceId',
        'registrationId',
        'registrationGeneration',
        'label',
        'deviceCatalogRevision',
      ]) ||
      !isPoClientToken(device.logicalDeviceId) ||
      !id(device.registrationId) ||
      seen.has(device.registrationId) ||
      !revision(device.registrationGeneration) ||
      typeof device.label !== 'string' ||
      !device.label.trim() ||
      device.label.length > 80 ||
      !id(device.deviceCatalogRevision) ||
      device.deviceCatalogRevision !== value[0]?.deviceCatalogRevision
    )
      return false;
    seen.add(device.registrationId);
    return true;
  });
}

export function parseVoiceOwnershipCommand(value: unknown): VoiceOwnershipCommand | undefined {
  const input = record(value);
  if (
    input === undefined ||
    !exact(input, [
      'version',
      'commandId',
      'activationRequestId',
      'transactionDeadlineMono',
      'commitMode',
      'commitToken',
      'action',
      'devices',
      'targets',
      'catalogRevision',
      'handoffId',
      'controllerId',
      'leaseId',
      'revision',
    ]) ||
    input.version !== VOICE_OWNERSHIP_PROTOCOL_VERSION ||
    !id(input.commandId) ||
    !action(input.action)
  )
    return undefined;
  if (
    input.transactionDeadlineMono !== undefined &&
    (!Number.isFinite(input.transactionDeadlineMono) ||
      (input.transactionDeadlineMono as number) <= 0 ||
      !input.handoffId)
  )
    return undefined;
  if (
    input.commitMode !== undefined ||
    input.commitToken !== undefined ||
    input.action === 'commit-activation' ||
    input.action === 'renew-activation'
  ) {
    if (
      input.commitMode !== 'origin_commit' ||
      !id(input.commitToken) ||
      !id(input.activationRequestId) ||
      !id(input.handoffId) ||
      input.action === 'deactivate'
    )
      return undefined;
  } else if (
    input.activationRequestId !== undefined &&
    (input.action !== 'activate' || input.handoffId !== undefined || !id(input.activationRequestId))
  )
    return undefined;
  if (input.action === 'catalog') {
    if (
      !validDevices(input.devices) ||
      parseVoiceOwnershipTargets(input.targets) === undefined ||
      !id(input.catalogRevision)
    )
      return undefined;
    if (
      input.handoffId !== undefined ||
      input.controllerId !== undefined ||
      input.leaseId !== undefined ||
      input.revision !== undefined
    )
      return undefined;
  } else {
    if (input.devices !== undefined || input.targets !== undefined || input.catalogRevision !== undefined)
      return undefined;
    const staged = input.handoffId !== undefined || input.controllerId !== undefined || input.leaseId !== undefined;
    if (staged && (!id(input.handoffId) || !id(input.controllerId) || !id(input.leaseId) || !revision(input.revision)))
      return undefined;
    if (!staged && input.revision !== undefined) return undefined;
    if ((input.action === 'prepare' || input.action === 'readiness' || input.action === 'fence') && !staged)
      return undefined;
  }
  return input as unknown as VoiceOwnershipCommand;
}

export function parseVoiceOwnershipAcknowledgement(value: unknown): VoiceOwnershipAcknowledgement | undefined {
  const input = record(value);
  if (
    input === undefined ||
    !exact(input, ['version', 'commandId', 'action', 'ok', 'active', 'error']) ||
    input.version !== VOICE_OWNERSHIP_PROTOCOL_VERSION ||
    !id(input.commandId) ||
    !action(input.action) ||
    typeof input.ok !== 'boolean' ||
    typeof input.active !== 'boolean' ||
    (input.error !== undefined && (typeof input.error !== 'string' || input.error.length > 300))
  )
    return undefined;
  return input as unknown as VoiceOwnershipAcknowledgement;
}

export function parseVoiceOwnershipActivationRequest(value: unknown): VoiceOwnershipActivationRequest | undefined {
  const input = record(value);
  if (
    input === undefined ||
    !exact(input, ['version', 'requestId']) ||
    input.version !== VOICE_OWNERSHIP_PROTOCOL_VERSION ||
    !id(input.requestId)
  )
    return undefined;
  return input as unknown as VoiceOwnershipActivationRequest;
}

export function parseVoiceOwnershipHandoffRequest(value: unknown): VoiceOwnershipHandoffRequest | undefined {
  const input = record(value);
  if (
    input === undefined ||
    !exact(input, [
      'version',
      'requestId',
      'handle',
      'deadlineMs',
      'catalogRevision',
      'targetDeviceId',
      'registrationId',
      'deviceCatalogRevision',
    ]) ||
    (input.deadlineMs !== undefined && !deadline(input.deadlineMs)) ||
    (input.targetDeviceId === undefined
      ? input.registrationId !== undefined || input.deviceCatalogRevision !== undefined
      : !isPoClientToken(input.targetDeviceId) || !id(input.deviceCatalogRevision) || !id(input.registrationId)) ||
    input.version !== VOICE_OWNERSHIP_PROTOCOL_VERSION ||
    !id(input.requestId) ||
    !id(input.handle) ||
    !id(input.catalogRevision)
  )
    return undefined;
  return input as unknown as VoiceOwnershipHandoffRequest;
}

function browserSessionId(value: unknown): value is string {
  return (
    id(value, 200) ||
    (typeof value === 'string' &&
      /^peer\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(value))
  );
}

function deadline(value: unknown): boolean {
  return revision(value) && value > 0;
}
function validTransfer(value: unknown): boolean {
  const t = record(value);
  if (
    !t ||
    !exact(t, [
      'transferId',
      'sourceSessionId',
      'targetSessionId',
      'targetDeviceId',
      'mode',
      'phase',
      'heldCount',
      'heldBytes',
      'deadlineMs',
      'terminalOutcome',
    ]) ||
    !id(t.transferId) ||
    !browserSessionId(t.sourceSessionId) ||
    !browserSessionId(t.targetSessionId) ||
    !isPoClientToken(t.targetDeviceId) ||
    (t.mode !== 'dailyWork' && t.mode !== 'live') ||
    !deadline(t.deadlineMs) ||
    !revision(t.heldCount) ||
    (t.heldBytes !== undefined && (t.mode !== 'live' || !revision(t.heldBytes) || t.heldBytes > 64 * 1024)) ||
    (t.mode === 'live' && t.heldCount > 16)
  )
    return false;
  if (t.phase === 'committed') return t.terminalOutcome === 'committed';
  if (t.phase === 'failed') return ['failed', 'rolledBack', 'expired'].includes(t.terminalOutcome as string);
  if (t.phase === 'cancelled') return t.terminalOutcome === 'cancelled' || t.terminalOutcome === 'expired';
  return ['waiting', 'preparing', 'rebinding', 'held'].includes(t.phase as string) && t.terminalOutcome === null;
}
export function parseBrowserVoiceOwnershipPayload(value: unknown): BrowserVoiceOwnershipPayload | undefined {
  const input = record(value);
  if (
    input === undefined ||
    !exact(input, ['type', 'version', 'deviceId', 'activeSessionId', 'handoff', 'transfer']) ||
    (input.transfer !== undefined && !validTransfer(input.transfer)) ||
    input.type !== 'browser-media-session' ||
    !isPoClientToken(input.deviceId) ||
    input.version !== VOICE_OWNERSHIP_PROTOCOL_VERSION ||
    (input.activeSessionId !== null && !browserSessionId(input.activeSessionId))
  )
    return undefined;
  if (input.handoff !== undefined) {
    const handoff = record(input.handoff);
    if (
      handoff === undefined ||
      !exact(handoff, ['id', 'phase', 'sourceSessionId', 'targetSessionId']) ||
      !id(handoff.id) ||
      !['preparing', 'rebinding', 'failed'].includes(handoff.phase as string) ||
      !browserSessionId(handoff.sourceSessionId) ||
      (handoff.targetSessionId !== undefined && !browserSessionId(handoff.targetSessionId)) ||
      (handoff.phase === 'rebinding' && handoff.targetSessionId === undefined)
    )
      return undefined;
  }
  return input as unknown as BrowserVoiceOwnershipPayload;
}
