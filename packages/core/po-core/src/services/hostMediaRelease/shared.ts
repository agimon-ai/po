import type {
  DesktopRevocationCoordinator,
  DesktopRevocationTarget,
  HostMediaObligation,
  HostMediaProvenance,
  HostMediaReleaseStore,
} from '../../schemas/hostMediaRelease';

interface Pending {
  readonly desktopTarget?: DesktopRevocationTarget;
  readonly terminationMode?: 'server_hangup' | 'client_peer_close';
  readonly cleanup?: () => Promise<boolean>;
  attempt?: Promise<boolean>;
}
interface Entry {
  unknownHostDevice?: boolean;
  readonly sessionId: string;
  readonly pending: Map<HostMediaObligation, Pending>;
  provenance: HostMediaProvenance | undefined;
  token: string | undefined;
  ended: boolean;
}

// A live registration may carry an authorization callback. Never retain it for later recovery.
function identity(registration?: HostMediaProvenance): HostMediaProvenance | undefined {
  if (!registration) return undefined;
  const {
    verifiedPrincipal,
    originHostId,
    logicalDeviceId,
    hubConnectionId,
    instanceId,
    mediaConnectionId,
    registrationId,
    registrationGeneration,
  } = registration;
  return {
    verifiedPrincipal,
    originHostId,
    logicalDeviceId,
    hubConnectionId,
    instanceId,
    mediaConnectionId,
    registrationId,
    registrationGeneration,
  };
}

function matches(a?: HostMediaProvenance, b?: HostMediaProvenance): boolean {
  return (
    !!a &&
    !!b &&
    !!a.verifiedPrincipal &&
    a.verifiedPrincipal === b.verifiedPrincipal &&
    !!a.originHostId &&
    a.originHostId === b.originHostId &&
    !!a.logicalDeviceId &&
    a.logicalDeviceId === b.logicalDeviceId &&
    !!a.hubConnectionId &&
    a.hubConnectionId === b.hubConnectionId &&
    !!a.instanceId &&
    a.instanceId === b.instanceId &&
    !!a.mediaConnectionId &&
    a.mediaConnectionId === b.mediaConnectionId &&
    !!a.registrationId &&
    a.registrationId === b.registrationId &&
    Number.isSafeInteger(a.registrationGeneration) &&
    a.registrationGeneration === b.registrationGeneration
  );
}

function tokenMatches(expected?: string, supplied?: string): boolean {
  if (!expected || typeof supplied !== 'string') return false;
  let mismatch = expected.length ^ supplied.length;
  for (let i = 0; i < expected.length; i++) mismatch |= expected.charCodeAt(i) ^ supplied.charCodeAt(i);
  return mismatch === 0;
}

function retry(pending: Pending): Promise<boolean> {
  if (!pending.cleanup) return Promise.resolve(false);
  return (pending.attempt ??= Promise.resolve()
    .then(pending.cleanup)
    .then(
      (value) => value === true,
      () => false,
    )
    .finally(() => {
      delete pending.attempt;
    }));
}

// Retirement checks run only on the raw host binding, never on package projections.
class HostReleaseBinding {
  readonly #entries: Map<number, Entry>;
  constructor(entries: Map<number, Entry>) {
    this.#entries = entries;
  }
  static entries(store: HostMediaReleaseStore) {
    return #entries in store ? store.#entries : undefined;
  }
}

export function hasHostMediaObligations(store: HostMediaReleaseStore): boolean {
  const entries = HostReleaseBinding.entries(store);
  if (!entries) throw new Error('Expected a host media release binding.');
  for (const entry of entries.values()) if (entry.pending.size) return true;
  return false;
}

/** A legacy host handler cannot identify the affected device. Only raw host retirement can set this barrier. */
export function forceUncertain(store: HostMediaReleaseStore, session?: string) {
  const sessionId = session ?? 'global-live:legacy';
  const entries = HostReleaseBinding.entries(store);
  if (!entries && !session) throw new Error('Expected a host media release binding.');
  const target = { sessionId, retirementGeneration: store.begin({ sessionId }) };
  store.require({ ...target, obligation: 'device' });
  if (!session) entries!.get(target.retirementGeneration)!.unknownHostDevice = true;
  store.end(target);
}

export function createHostMediaReleaseStore(desktop?: DesktopRevocationCoordinator): HostMediaReleaseStore {
  let next = 0;
  const entries = new Map<number, Entry>();
  const current = (generation: number, sessionId: string) => {
    const entry = entries.get(generation);
    if (!entry || entry.sessionId !== sessionId || entry.ended) throw new Error('Inactive media acquisition.');
    return entry;
  };
  const store: HostMediaReleaseStore = {
    begin({ sessionId, provenance, acquisitionToken }) {
      entries.set(++next, {
        sessionId,
        pending: new Map(),
        provenance: identity(provenance),
        token: acquisitionToken,
        ended: false,
      });
      return next;
    },
    updateAcquisition({ sessionId, retirementGeneration, provenance, acquisitionToken }) {
      const entry = current(retirementGeneration, sessionId);
      if (entry.pending.has('provider') || (entry.pending.has('device') && !matches(entry.provenance, provenance)))
        throw new Error('Previous acquisition is not released.');
      entry.provenance = identity(provenance);
      entry.token = acquisitionToken;
    },
    require({ sessionId, retirementGeneration, obligation, terminationMode, cleanup, desktopTarget }) {
      const entry = current(retirementGeneration, sessionId);
      const prior = entry.pending.get(obligation);
      if (prior) {
        if (
          prior.desktopTarget &&
          (prior.desktopTarget.sessionId !== desktopTarget?.sessionId ||
            prior.desktopTarget.activationAttemptId !== desktopTarget.activationAttemptId ||
            prior.desktopTarget.grantId !== desktopTarget.grantId)
        ) {
          throw new Error('Previous Desktop revocation is not confirmed.');
        }
        return;
      }
      if (obligation === 'desktop') {
        if (!desktopTarget?.sessionId || !desktopTarget.activationAttemptId)
          throw new Error('Invalid Desktop revocation target.');
        const target = { ...desktopTarget };
        entry.pending.set(obligation, {
          desktopTarget: target,
          cleanup: async () => !!desktop && (await desktop.stopGrant(target)) && (await desktop.verifyRevoked(target)),
        });
      } else entry.pending.set(obligation, { terminationMode, cleanup });
    },
    blocked({ sessionId, provenance, excludeRetirementGeneration }) {
      for (const [id, entry] of entries) {
        if (!entry.pending.size || (id === excludeRetirementGeneration && sessionId === entry.sessionId)) continue;
        if (
          entry.unknownHostDevice ||
          entry.sessionId === sessionId ||
          (provenance &&
            entry.provenance?.logicalDeviceId === provenance.logicalDeviceId &&
            entry.provenance.originHostId === provenance.originHostId)
        )
          return true;
      }
      return false;
    },
    status(sessionId) {
      return Array.from(entries)
        .filter(([, entry]) => entry.sessionId === sessionId && entry.pending.size)
        .map(([retirementGeneration, entry]) => ({
          sessionId,
          retirementGeneration,
          obligations: [...entry.pending.keys()],
        }));
    },
    end({ sessionId, retirementGeneration }) {
      const entry = entries.get(retirementGeneration);
      if (!entry || entry.sessionId !== sessionId) return;
      entry.ended = true;
      if (!entry.pending.size) entries.delete(retirementGeneration);
    },
    async recover(input) {
      const { sessionId, retirementGeneration, obligation } = input;
      const entry = entries.get(retirementGeneration);
      const pending = entry?.pending.get(obligation);
      if (!entry || entry.sessionId !== sessionId || !pending) return false;
      const same = matches(entry.provenance, input.provenance);
      if (!same && input.ownerAuthorized !== true) return false;
      const terminal =
        same &&
        input.hardwareReleased === true &&
        !input.teardownError &&
        tokenMatches(entry.token, input.acquisitionToken);
      if (obligation === 'device') {
        if (!terminal && !(input.ownerAuthorized === true && input.confirmLocalReset === true)) return false;
      } else if (!(
        obligation === 'provider' &&
        pending.terminationMode === 'client_peer_close' &&
        terminal &&
        input.peerClosed === true
      )) {
        if (!(await retry(pending))) return false;
      }
      if (entry.pending.get(obligation) !== pending) return false;
      entry.pending.delete(obligation);
      if (!entry.pending.has('device') && entry.pending.get('provider')?.terminationMode !== 'client_peer_close')
        entry.token = undefined;
      if (entry.ended && !entry.pending.size) entries.delete(retirementGeneration);
      return true;
    },
  };
  return Object.assign(new HostReleaseBinding(entries), store);
}
