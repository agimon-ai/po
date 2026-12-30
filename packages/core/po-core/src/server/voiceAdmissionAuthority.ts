import { poHubMediaIdentity, type PoHubMediaRegistration } from '../schemas/hubChannel';
import type { HumanActor } from '../schemas/humanIdentity';
import type { Connection } from './headlessProtocolViews';

// Only an original registration issued by this host carries admission authority.
const authorities = new WeakMap<PoHubMediaRegistration, (sessionId: string) => HumanActor | undefined>();

export function bindVoiceAdmissionAuthority(
  registration: PoHubMediaRegistration,
  resolve: (sessionId: string) => HumanActor | undefined,
): void {
  authorities.set(registration, resolve);
}

export function resolveVoiceAdmissionActor(
  registration: PoHubMediaRegistration,
  sessionId: string,
): HumanActor | undefined {
  return sessionId ? authorities.get(registration)?.(sessionId) : undefined;
}

/** The physical link and the individual registration can retire independently. */
export function registerVoiceAuthority(
  connection: Connection,
  sessionId: string | undefined,
  registration: PoHubMediaRegistration,
  retire: Map<string | undefined, () => void>,
  reachable: (connection: Connection, target: string) => boolean,
): void {
  retire.get(sessionId)?.();
  const actor = connection.humanActor;
  if (
    !actor ||
    poHubMediaIdentity(actor, registration.originHostId)?.verifiedPrincipal !== registration.verifiedPrincipal
  )
    return;
  const verified = Object.freeze({ ...actor });
  bindVoiceAdmissionAuthority(registration, (target) => {
    if (sessionId !== undefined && target !== sessionId) return undefined;
    if (connection.mediaRegistration(sessionId) !== registration) return undefined;
    return reachable(connection, target) && connection.authorizeInteract(target) ? verified : undefined;
  });
  if (verified.kind !== 'host') return;
  const authorized = () => {
    if (!connection.authorizeHost() || !connection.authorizeDesktop()) return false;
    const owner = connection.authorizeHostOwner?.();
    // Synchronous media dispatch cannot wait for an asynchronous attestation.
    if (owner instanceof Promise) void owner.catch(() => false);
    return owner === true;
  };
  const lifetime = new AbortController();
  Object.defineProperty(registration, 'desktopVoiceSignal', {
    value(this: PoHubMediaRegistration, target: string) {
      if (this !== registration || lifetime.signal.aborted) return undefined;
      try {
        if (resolveVoiceAdmissionActor(registration, target)?.kind === 'host' && authorized()) return lifetime.signal;
      } catch {
        // Failed checks retire the capability, even if access later returns.
      }
      lifetime.abort();
      return undefined;
    },
  });
  retire.set(sessionId, () => lifetime.abort());
}
