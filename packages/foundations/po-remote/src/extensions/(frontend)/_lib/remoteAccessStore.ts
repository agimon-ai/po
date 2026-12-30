import { DEFAULT_CLOUD_ORIGIN, runBrowserCallback, t } from '@agimon-ai/po-core/web';
import {
  browserTransport,
  passkeysAvailable,
  registerPasskey,
  type StepUpStatus,
} from '@agimon-ai/po-web-security/browser';
import { Store } from '@tanstack/store';

const REMOTE_LOG_RANK = { trace: 10, debug: 20, info: 30, warn: 40, error: 50, fatal: 60, none: 100 } as const;

function emitRemoteWarning(message: string, ...details: unknown[]): void {
  const raw = (globalThis as { __PO_LOG_LEVEL__?: unknown }).__PO_LOG_LEVEL__;
  const token = typeof raw === 'string' ? raw.trim().toLowerCase() : undefined;
  const min =
    token === 'trace' || token === 'all'
      ? 'trace'
      : token === 'debug'
        ? 'debug'
        : token === 'info'
          ? 'info'
          : token === 'warn' || token === 'warning'
            ? 'warn'
            : token === 'error'
              ? 'error'
              : token === 'fatal'
                ? 'fatal'
                : token === 'none' || token === 'silent' || token === 'off'
                  ? 'none'
                  : 'info';
  if (REMOTE_LOG_RANK.warn < REMOTE_LOG_RANK[min]) return;
  const sink = (globalThis as { console?: { warn?: (...args: unknown[]) => void; log?: (...args: unknown[]) => void } })
    .console;
  const fn = sink?.warn ?? sink?.log;
  if (typeof fn === 'function') fn.call(sink, message, ...details);
}

import type { RemoteAccessSettings, RemoteAccessStateView } from '../../../types/remoteAccess';
import {
  approvePairing,
  denyPairing,
  disableRemoteAccess,
  enablePrivateRelay,
  enableRemoteAccess,
  fetchRelaySetup,
  fetchRemoteState,
  finishRelayLink,
  mintPairingCode,
  removePasskey,
  revokeDevice,
  revokeTrustedDevice,
  saveRemoteSettings,
  setRemoteConnection,
  startRelayLink,
  type RemoteRoute,
} from './remoteApi';

/** Which panel of the dialog is showing. Options first, then the code to scan. */
export type RemoteStep = 'closed' | 'options' | 'pairing';
/** What the code pairs: a phone browser, or the Po app through its app link. */
export type PairTarget = 'web' | 'native';

export interface PasskeyCredentialView {
  id: string;
  label: string;
  createdAt: string;
  lastUsedAt?: string;
}

export interface PasskeySupportView {
  supported: boolean;
  reason?: string;
  count: number;
  credentials: PasskeyCredentialView[];
}

export interface RemoteAccessState {
  step: RemoteStep;
  /** Undefined until the passkey surface has been asked about. */
  passkeys?: PasskeySupportView;
  /** Undefined until the first load answers. */
  view?: RemoteAccessStateView;
  /** The URL the QR encodes; present only while a code is live. */
  pairUrl?: string;
  pairInvitation?: { generation: number; transport: RemoteAccessStateView['transport'] };
  pairEnded?: 'claimed' | 'expired' | 'replaced' | 'invalidated';
  /** Short code accepted by the same pairing claim for manual entry. */
  pairCode?: string;
  /** Signing-key fingerprint the user compares during manual pairing. */
  pairFingerprint?: string;
  pairRevision?: number;
  pairExpiresAt?: string;
  /** Undefined until the person picks one; the code shows the browser link meanwhile. */
  pairTarget?: PairTarget;
  busy: boolean;
  error?: string;
  /** The last tunnel state read failed; only a later successful read clears it. */
  loadError?: string;
  /** An answer was dropped during an action, so the views are re-read once the store is idle. */
  stale?: boolean;
  /** The last passkey gesture a gated action asked for, while it runs and after it ends short. */
  stepUp?: StepUpStatus | 'waiting';
  relay?: {
    address: string;
    linkedOrigin?: string;
    link?: { origin: string; org: string; host: string; subject: string };
    restoreFailed?: boolean;
    active?: boolean;
    approval?: { url: string; userCode: string; expiresAt: number };
  };
  relayView?: RemoteAccessStateView;
  independent?: boolean;
  connectionError?: Partial<Record<RemoteRoute, string>>;
  route?: RemoteRoute;
  relayChecking?: boolean;
  /** Refreshes already in flight must not overwrite a newer action. */
  revision?: number;
}

export const remoteAccessStore = new Store<RemoteAccessState>({ step: 'closed', busy: false });
export const DEFAULT_RELAY_ADDRESS = DEFAULT_CLOUD_ORIGIN;
const pendingSettings = new Set<Partial<RemoteAccessSettings>>();
// Each read takes a number; an answer that a newer read has replaced is dropped, whatever order they arrive in.
const reads = { state: 0, relay: 0 };

/** Applies a settings save the way the host does: tunnel profiles merge by kind. */
function withSettings(settings: RemoteAccessSettings, draft: Partial<RemoteAccessSettings>): RemoteAccessSettings {
  return {
    ...settings,
    ...draft,
    ...(draft.tunnelProfiles === undefined
      ? {}
      : { tunnelProfiles: { ...settings.tunnelProfiles, ...draft.tunnelProfiles } }),
  };
}

function set(patch: Partial<RemoteAccessState>): void {
  const view = patch.view;
  if (view !== undefined && pendingSettings.size > 0)
    patch = { ...patch, view: { ...view, settings: [...pendingSettings].reduce(withSettings, view.settings) } };
  remoteAccessStore.setState((state) => {
    const next = { ...state, ...patch };
    if ('pairUrl' in patch) next.pairEnded = undefined;
    if (next.pairUrl === undefined) next.pairInvitation = undefined;
    const local = next.pairInvitation;
    const projection = next.view;
    // A revision can beat the mint response. Reconcile on either arrival, never across transports.
    if (
      !local ||
      projection?.transport !== local.transport ||
      projection.invitationGeneration === undefined ||
      projection.invitationGeneration < local.generation
    )
      return next;
    const ended = projection.invitationGeneration > local.generation ? 'replaced' : projection.invitationState;
    if (!ended || ended === 'active' || ended === 'none') return next;
    return {
      ...next,
      pairEnded: ended,
      pairInvitation: undefined,
      pairUrl: undefined,
      pairCode: undefined,
      pairFingerprint: undefined,
      pairRevision: undefined,
      pairExpiresAt: undefined,
    };
  });
}

function begin(): void {
  const { revision } = remoteAccessStore.state;
  set({ busy: true, error: undefined, stepUp: undefined, revision: (revision ?? 0) + 1 });
}

function connectionError(route: RemoteRoute, error?: string): void {
  const { independent, connectionError: previous } = remoteAccessStore.state;
  set(independent ? { connectionError: { ...previous, [route]: error } } : { error });
}

function connectionState(route: RemoteRoute, view: RemoteAccessStateView): void {
  const { relay, independent } = remoteAccessStore.state;
  if (route === 'relay' && independent && relay) {
    set({ relayView: view, relay: { ...relay, active: view.status === 'on' } });
  } else set({ view });
}
function settle(outcome: { state: RemoteAccessStateView } | { error: string }): boolean {
  if ('error' in outcome) {
    set({ busy: false, error: outcome.error });
    return false;
  }
  set({ busy: false, view: outcome.state });
  return true;
}

export function openRemoteDialog(): void {
  set({ step: 'options', error: undefined, relayChecking: true });
  void refreshRemoteState();
  void refreshRelaySetup(true);
}

/** Opens the Remote Access dialog (never auto-enabling) and resolves on the first transition to closed. */
export function openRemoteDialogAndWait(): Promise<{ outcome: 'closed' | 'unavailable' }> {
  openRemoteDialog();
  if (remoteAccessStore.state.step === 'closed') {
    return Promise.resolve({ outcome: 'closed' });
  }
  return runBrowserCallback<{ outcome: 'closed' | 'unavailable' }>(({ resolve }) => {
    const subscription = remoteAccessStore.subscribe(() => {
      if (remoteAccessStore.state.step === 'closed') {
        resolve({ outcome: 'closed' });
      }
    });
    return () => {
      subscription.unsubscribe();
    };
  });
}

export function closeRemoteDialog(): void {
  // The code is left to expire on its own rather than cancelled here: closing
  // the dialog while a phone is mid-scan should not strand it.
  set({ step: 'closed', error: undefined });
}

export function showRemoteOptions(): void {
  set({ step: 'options', error: undefined });
}

/** Whether this tunnel and this browser can carry a passkey at all. */
export async function refreshPasskeys(): Promise<void> {
  try {
    const response = await browserTransport.fetch('/api/remote/passkeys', { credentials: 'same-origin' });
    if (!response.ok) return;
    const body = (await response.json()) as {
      support: { supported: boolean; reason?: string };
      credentials: PasskeyCredentialView[];
    };
    set({
      passkeys: {
        supported: body.support.supported && passkeysAvailable(),
        ...(body.support.reason === undefined ? {} : { reason: body.support.reason }),
        count: body.credentials.length,
        credentials: body.credentials,
      },
    });
  } catch (error) {
    // The hub is unreachable; the state refresh reports that to the person already.
    emitRemoteWarning('Passkey support could not be read', error);
  }
}

export async function addPasskey(): Promise<void> {
  begin();
  const outcome = await registerPasskey();
  set({ busy: false, ...(outcome.ok ? {} : { error: outcome.error }) });
  await refreshPasskeys();
}

export async function deletePasskey(id: string): Promise<void> {
  if (remoteAccessStore.state.busy) return;
  begin();
  const outcome = await removePasskey(id);
  set({ busy: false, ...('error' in outcome ? { error: outcome.error } : {}) });
  await refreshPasskeys();
}

export async function refreshRemoteState(refresh = false): Promise<void> {
  const { revision, busy } = remoteAccessStore.state;
  const read = ++reads.state;
  const outcome = await fetchRemoteState(refresh);
  if (read !== reads.state) return;
  if (busy || remoteAccessStore.state.busy || revision !== remoteAccessStore.state.revision) {
    set({ stale: true });
    return;
  }
  if ('error' in outcome) {
    set({ loadError: outcome.error });
    return;
  }
  if (remoteAccessStore.state.loadError !== undefined) set({ loadError: undefined });
  // An unchanged answer keeps the same view, so redundant refreshes do not re-render consumers.
  if (pendingSettings.size === 0 && JSON.stringify(remoteAccessStore.state.view) === JSON.stringify(outcome.state))
    return;
  const { relay, independent, route, step } = remoteAccessStore.state;
  const lostTunnel = independent && route === 'tunnel' && step === 'pairing' && outcome.state.status !== 'on';
  set({
    view: outcome.state,
    ...(!independent && relay?.active && outcome.state.status !== 'on'
      ? { relay: { ...relay, active: false }, pairUrl: undefined }
      : {}),
    ...(lostTunnel ? { step: 'options' as const, pairUrl: undefined } : {}),
  });
}

export async function refreshRelaySetup(fromDialog = false): Promise<void> {
  const { revision, busy } = remoteAccessStore.state;
  const read = ++reads.relay;
  const found = await fetchRelaySetup();
  const state = remoteAccessStore.state;
  if (fromDialog) set({ relayChecking: false });
  if (read !== reads.relay || 'error' in found) return;
  if (busy || state.busy || revision !== state.revision) {
    set({ stale: true });
    return;
  }
  if (!found.independent && (!fromDialog || state.step === 'closed')) return;
  const relay = {
    address: found.active ?? state.relay?.address ?? found.origin ?? DEFAULT_RELAY_ADDRESS,
    linkedOrigin: found.linked ? found.origin : undefined,
    link: found.link,
    restoreFailed: found.restoreFailed,
    active: found.active !== undefined,
    approval: state.relay?.approval,
  };
  const lostPairing = state.step === 'pairing' && state.route === 'relay' && !relay.active;
  set({
    relay,
    independent: found.independent,
    relayView: found.independent ? found.state : undefined,
    ...(lostPairing ? { step: 'options' as const, pairUrl: undefined } : {}),
    ...(found.independent ? {} : { route: found.active ? 'relay' : (state.route ?? 'relay') }),
  });
}

export function chooseRemoteRoute(route: 'relay' | 'tunnel'): void {
  const state = remoteAccessStore.state;
  if (state.busy || state.view?.status === 'on' || state.view?.status === 'starting') return;
  set({ route, error: undefined });
}

export function editRelayAddress(address: string): void {
  const { relay, busy } = remoteAccessStore.state;
  if (relay && !busy && !relay.active) {
    set({ relay: { ...relay, address, approval: undefined } });
    connectionError('relay');
  }
}

/** A deliberate check may consume one pending approval. Never retry a link write automatically. */
export async function advanceRelaySetup(): Promise<void> {
  const { relay, busy, step, independent, route } = remoteAccessStore.state;
  if (!relay || busy || step === 'closed' || (!independent && route !== 'relay')) return;
  begin();
  connectionError('relay');
  try {
    if (!relay.active && relay.approval) {
      const result = await finishRelayLink();
      if ('error' in result) {
        set({ relay: { ...relay, approval: undefined } });
        connectionError('relay', result.error);
        return;
      }
      if (result.status === 'pending') return;
      const address = new URL(relay.approval.url).origin;
      set({ relay: { address, linkedOrigin: address } });
      // Device approval links the account, not the sessions on this computer.
      return;
    } else if (!relay.active && URL.parse(relay.address.trim())?.href !== `${relay.linkedOrigin}/`) {
      const result = await startRelayLink(relay.address.trim());
      if ('error' in result) connectionError('relay', result.error);
      else set({ relay: { ...relay, approval: result } });
      return;
    }

    if (!relay.active) {
      const outcome = await enablePrivateRelay();
      if ('error' in outcome || outcome.state.status !== 'on') {
        connectionError(
          'relay',
          'error' in outcome ? outcome.error : t('remote.ui.notAdmitted', 'Po Cloud did not admit this computer.'),
        );
        return;
      }
      connectionState('relay', outcome.state);
      if (!independent) set({ relay: { ...remoteAccessStore.state.relay!, active: true } });
    }
  } finally {
    endConnectionAction();
  }
}
/** Turns the tunnel on and moves straight to the code, which is what the user came for. */
export async function turnRemoteAccessOn(): Promise<void> {
  begin();
  const outcome = await enableRemoteAccess();
  if (!settle(outcome)) return;
  await Promise.all([newPairingCode(), refreshPasskeys()]);
  set({ step: 'pairing' });
}

export async function turnRemoteAccessOff(): Promise<void> {
  if (remoteAccessStore.state.busy) return;
  begin();
  if (!settle(await disableRemoteAccess())) return;
  const { relay, independent, step } = remoteAccessStore.state;
  set({
    step: independent && step === 'closed' ? 'closed' : 'options',
    pairUrl: undefined,
    pairCode: undefined,
    pairFingerprint: undefined,
    pairRevision: undefined,
    pairExpiresAt: undefined,
    ...(relay ? { relay: { ...relay, active: false } } : {}),
    ...(independent ? { relayView: undefined, connectionError: undefined } : {}),
  });
  if (independent) void refreshRelaySetup();
}

/** One card changes one route. Starting the tunnel does not claim or mint a relay code. Resolves whether it changed. */
export async function changeRemoteConnection(route: RemoteRoute, enabled: boolean): Promise<boolean> {
  const state = remoteAccessStore.state;
  if (!state.independent || state.busy) return false;
  begin();
  connectionError(route);
  try {
    const outcome = await setRemoteConnection(route, enabled);
    if ('error' in outcome) {
      connectionError(route, outcome.error);
      return false;
    }
    connectionState(route, outcome.state);
    if (!enabled && remoteAccessStore.state.route === route) {
      set({ pairUrl: undefined, pairCode: undefined, pairFingerprint: undefined, pairExpiresAt: undefined });
      if (remoteAccessStore.state.step !== 'closed') showRemoteOptions();
    }
    return true;
  } finally {
    endConnectionAction();
  }
}

/** A saved method applies on the next start, so restarting is off, then on. A failed stop starts nothing. */
export async function restartTunnel(): Promise<void> {
  if (await changeRemoteConnection('tunnel', false)) await changeRemoteConnection('tunnel', true);
}

export async function pairRemoteConnection(route: RemoteRoute): Promise<void> {
  const { view, independent, busy, step } = remoteAccessStore.state;
  if (route !== 'tunnel' || !independent || busy || step === 'closed' || view?.status !== 'on') return;
  begin();
  connectionError(route);
  try {
    await newPairingCode(route);
    await refreshPasskeys();
  } finally {
    endConnectionAction();
  }
}

export async function newPairingCode(route?: RemoteRoute): Promise<void> {
  const state = remoteAccessStore.state;
  if (route === 'relay' || (route === undefined && !state.independent && state.relay?.active)) return;
  const minted = await mintPairingCode(route);
  if ('error' in minted) {
    if (route) connectionError(route, minted.error);
    set({
      ...(route ? {} : { error: minted.error }),
      pairUrl: undefined,
      pairCode: undefined,
      pairFingerprint: undefined,
      pairRevision: undefined,
    });
    return;
  }
  set({
    step:
      remoteAccessStore.state.step === 'closed' && (route || remoteAccessStore.state.relay?.active)
        ? 'closed'
        : 'pairing',
    ...(route ? { route } : {}),
    pairUrl: minted.pairUrl,
    pairInvitation:
      minted.invitationGeneration !== undefined && minted.transport !== undefined
        ? { generation: minted.invitationGeneration, transport: minted.transport }
        : undefined,
    pairCode: minted.manualCode,
    pairFingerprint: minted.fingerprint,
    pairRevision: minted.revision,
    pairExpiresAt: minted.expiresAt,
  });
}

/**
 * Switches the code between the browser link and the Po app link. Choosing the app asks the host
 * for its native build, which it defers until a phone needs it, so it is ready by the time the
 * app connects.
 */
export function choosePairTarget(target: PairTarget): void {
  set({ pairTarget: target });
  if (target !== 'native') return;
  void browserTransport
    .fetch('/api/compositions?client=native', { credentials: 'same-origin' })
    .catch((error: unknown) => emitRemoteWarning('The Po app build could not be requested', error));
}

function endConnectionAction(): void {
  set({ busy: false });
  if (remoteAccessStore.state.independent) {
    // A host revision can arrive during the write. Re-read both views once the write settles.
    void refreshRemoteState();
    void refreshRelaySetup();
  }
}

/**
 * Re-reads state and relay setup once the store is idle after an answer was dropped, so a host revision that landed
 * during an action is not lost. Writes are never retried.
 */
export function watchStaleRefresh(): () => void {
  return remoteAccessStore.subscribe(() => {
    const { stale, busy, step } = remoteAccessStore.state;
    if (!stale || busy) return;
    set({ stale: false });
    void refreshRemoteState();
    void refreshRelaySetup(step !== 'closed');
  }).unsubscribe;
}

async function runConnectionAction(
  route: RemoteRoute | undefined,
  action: () => ReturnType<typeof approvePairing>,
): Promise<void> {
  if (remoteAccessStore.state.busy) return;
  begin();
  const result = await action();
  if (route === undefined) settle(result);
  else {
    if ('error' in result) connectionError(route, result.error);
    else {
      connectionState(route, result.state);
      connectionError(route);
    }
    endConnectionAction();
  }
}

export async function approveDevice(requestId: string, route?: RemoteRoute): Promise<void> {
  await runConnectionAction(route, () => approvePairing(requestId, route));
}

export async function denyDevice(requestId: string, route?: RemoteRoute): Promise<void> {
  await runConnectionAction(route, () => denyPairing(requestId, route));
}

export async function revokePairedDevice(id: string, route?: RemoteRoute): Promise<void> {
  await runConnectionAction(route, () => revokeDevice(id, route));
}

export async function revokeTrustedNativeDevice(id: string): Promise<void> {
  if (remoteAccessStore.state.busy) return;
  begin();
  const result = await revokeTrustedDevice(id, (stepUp) => set({ stepUp }));
  const { stepUp } = remoteAccessStore.state;
  // A gesture that ended short is explained by its own notice; the hub's 401 text would only repeat it.
  if ('error' in result && stepUp !== undefined && stepUp !== 'waiting' && stepUp !== 'verified') set({ busy: false });
  else {
    settle(result);
    set({ stepUp: undefined });
  }
  if (remoteAccessStore.state.independent) void refreshRelaySetup();
}

/** Dismisses a step-up notice once the person has read it or acted on it. */
export function clearStepUp(): void {
  set({ stepUp: undefined });
}

const settingsWrites: { last: Promise<unknown> } = { last: Promise.resolve() };

export async function updateRemoteSettings(patch: Partial<RemoteAccessSettings>): Promise<boolean> {
  // Keep autosave edits responsive, but serialize writes across app replacements.
  const draft = { ...patch };
  pendingSettings.add(draft);
  const view = remoteAccessStore.state.view;
  if (view !== undefined) set({ view: { ...view, settings: withSettings(view.settings, draft) }, error: undefined });
  const write = () => saveRemoteSettings(draft);
  const pending = settingsWrites.last.then(write, write);
  settingsWrites.last = pending;
  const outcome = await pending;
  pendingSettings.delete(draft);
  if ('error' in outcome) {
    set({ error: outcome.error });
    if (settingsWrites.last === pending) void refreshRemoteState();
    return false;
  }
  const current = remoteAccessStore.state.view;
  if (current !== undefined && settingsWrites.last === pending)
    set({ view: { ...current, settings: outcome.settings }, error: undefined });
  return true;
}
