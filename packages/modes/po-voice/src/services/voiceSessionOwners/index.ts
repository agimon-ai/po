import type { VoiceSessionOwner } from '../../types/clientMedia';
import type { VoiceSessionClaim } from './type';

/** Only in-flight attempts serialize claims. The host store owns outstanding release obligations. */
export class VoiceSessionRevocationBarrier {
  private readonly pending = new Map<string, Set<Promise<void>>>();

  public register(ids: Iterable<string>, teardown: Promise<void>): void {
    for (const id of ids) {
      const attempts = this.pending.get(id) ?? new Set<Promise<void>>();
      this.pending.set(id, attempts);
      attempts.add(teardown);
      const finish = () => {
        attempts.delete(teardown);
        if (!attempts.size && this.pending.get(id) === attempts) this.pending.delete(id);
      };
      void teardown.then(finish, finish);
    }
  }

  public async wait(id: string): Promise<void> {
    while (this.pending.has(id)) await Promise.all(this.pending.get(id)!);
  }

  public blocked(id: string): boolean {
    return this.pending.has(id);
  }
}

/** Shared by direct media and Global Live work selection, not private conversation ownership. */
export class VoiceSessionOwners {
  public readonly revocations = new VoiceSessionRevocationBarrier();
  private readonly sessions = new Map<
    string,
    { owner: VoiceSessionOwner; scopeKey?: string; holders: Map<object, () => void> }
  >();
  private nextGeneration = 0;

  /** Discovery cannot claim or displace a session, even across principal scopes. */
  public available(sessionId: string): boolean {
    return !this.sessions.has(sessionId) && !this.revocations.blocked(sessionId);
  }

  public get(sessionId: string, scopeKey?: string): VoiceSessionOwner | undefined {
    const entry = this.sessions.get(sessionId);
    return entry && entry.scopeKey === scopeKey ? { ...entry.owner } : undefined;
  }

  public claim(
    sessionId: string,
    identity: Omit<VoiceSessionOwner, 'generation'> & { scopeKey?: string },
    holder: object,
    onFence: () => void,
    takeoverGeneration?: number,
  ): VoiceSessionClaim {
    if (this.revocations.blocked(sessionId)) throw new Error('Voice teardown has not been confirmed.');
    const previous = this.sessions.get(sessionId);
    if (previous && previous.scopeKey !== identity.scopeKey) throw new Error('deviceUnavailable');
    if (!previous && takeoverGeneration !== undefined)
      throw new Error('Voice ownership changed. Refresh before taking over.');
    if (
      previous &&
      ((takeoverGeneration !== undefined && takeoverGeneration !== previous.owner.generation) ||
        (previous.owner.deviceId !== identity.deviceId && takeoverGeneration === undefined))
    )
      return { ok: false, owner: { ...previous.owner } };
    const declared = {
      deviceId: identity.deviceId,
      instanceId: identity.instanceId,
      connectionId: identity.connectionId,
    };
    const different =
      !previous || previous.owner.deviceId !== identity.deviceId || previous.owner.instanceId !== identity.instanceId;
    const generation = different ? ++this.nextGeneration : previous.owner.generation;
    const owner = { ...declared, generation };
    const handoff =
      previous && (previous.owner.deviceId !== identity.deviceId || previous.owner.instanceId !== identity.instanceId);
    const holders = handoff ? new Map<object, () => void>() : (previous?.holders ?? new Map<object, () => void>());
    holders.set(holder, onFence);
    // Publish the new generation before callbacks so stale release/reentrant claims cannot restore the prior owner.
    this.sessions.set(sessionId, { owner, holders, scopeKey: identity.scopeKey });
    if (handoff) for (const [token, fence] of previous.holders) if (token !== holder) fence();
    return { ok: true, owner: { ...owner } };
  }

  public release(sessionId: string, holder: object): void {
    const session = this.sessions.get(sessionId);
    if (!session?.holders.delete(holder)) return;
    if (!session.holders.size) this.sessions.delete(sessionId);
  }
}
