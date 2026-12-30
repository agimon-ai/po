import {
  type AuthEntry,
  type LoginTokenStore,
  MemoryTokenStore,
  type TokenStore,
  withTokenStoreLock,
} from '@agimon-ai/po-mcp-proxy';
import { type McpFallback, type McpTarget, type McpVault, VaultError, type VaultValue } from '@agimon-ai/po-vault';
import { Cause, Deferred, Effect, Exit } from 'effect';

import { type McpRunner, resolveMcpRunner } from '../mcpRunner';

export const MCP_OAUTH_NAMESPACE = 'mcp.oauth';

export function mcpOAuthVaultKey(scope: string, serverName: string): string {
  return `${scope}/${encodeURIComponent(serverName)}`;
}

export interface McpGrantPreview {
  environmentId: string;
  holderId: string;
  holder: 'device' | 'account';
  generation: number;
  revision: number;
  verifiedIdentity?: { issuer: string; subject: string };
}

function json(entry: AuthEntry): VaultValue {
  return JSON.parse(JSON.stringify(entry)) as VaultValue;
}

// Old records without both bindings remain untouched, but are never replayed.
function grant(value: unknown, url?: string): AuthEntry | undefined {
  const entry = value as AuthEntry | undefined;
  const tokens = entry?.tokens;
  if (
    !entry ||
    typeof entry.serverUrl !== 'string' ||
    !entry.serverUrl ||
    (url !== undefined && entry.serverUrl !== url) ||
    typeof tokens?.access_token !== 'string' ||
    !tokens.access_token ||
    typeof tokens.token_type !== 'string' ||
    !tokens.token_type ||
    typeof tokens.issuer !== 'string' ||
    !tokens.issuer.trim()
  )
    return undefined;
  const discovery = entry.discoveryState;
  const discovered = discovery?.authorizationServerMetadata?.issuer ?? discovery?.authorizationServerUrl;
  if (
    (discovery && discovered !== tokens.issuer) ||
    (entry.clientInformation && entry.clientInformation.issuer !== tokens.issuer)
  )
    return undefined;
  const identity = entry.verifiedIdentity;
  if (
    identity &&
    (identity.issuer !== tokens.issuer || typeof identity.subject !== 'string' || !identity.subject.trim())
  )
    return undefined;
  const { codeVerifier: _verifier, ...complete } = entry;
  return complete;
}

export class VaultTokenStore implements TokenStore {
  sharing(
    pool: import('@agimon-ai/po-mcp-proxy').McpHttpPool,
    environmentId: string | undefined,
    origins?: Readonly<Record<string, { revision: string }>>,
  ) {
    return {
      pool,
      identity: async (name: string, url: string) => {
        const key = this.keyOf(name);
        const revision = origins && Object.hasOwn(origins, name) && origins[name]?.revision;
        if (!environmentId || !key || !revision || this.options.forceLogin) return undefined;
        const grant = await this.preview(name, url);
        return JSON.stringify([environmentId, key, revision, grant ?? null]);
      },
    };
  }
  private readonly unscoped = new MemoryTokenStore();
  private readonly published = new Set<string>();

  constructor(
    private readonly vault: McpVault,
    private readonly serverScopes: Readonly<Record<string, string>>,
    private readonly options: {
      onRead?: (name: string, url: string, grant: McpGrantPreview) => void;
      onCommit?: (name: string, grant: McpGrantPreview, previous?: McpGrantPreview) => void;
      onRefreshUncertain?: (name: string) => void;
      forceLogin?: boolean;
      assertActive?: () => Promise<void>;
      invocation?: McpRunner;
    } = {},
  ) {}

  get isDegraded(): boolean {
    return this.vault.status().backend === 'file';
  }

  keyOf(serverName: string): string | undefined {
    const scope = Object.hasOwn(this.serverScopes, serverName) ? this.serverScopes[serverName] : undefined;
    return scope === undefined ? undefined : mcpOAuthVaultKey(scope, serverName);
  }

  async read(name: string): Promise<AuthEntry | undefined> {
    if (this.options.forceLogin && !this.published.has(name)) return undefined;
    const key = this.keyOf(name);
    if (!key) return this.unscoped.read(name);
    const source = await this.vault.resolve(key);
    const entry = grant(source?.record.value);
    if (source && entry?.serverUrl)
      this.options.onRead?.(name, entry.serverUrl, this.evidence(source, source.record.revision, entry));
    return entry;
  }

  async preview(name: string, url: string): Promise<McpGrantPreview | undefined> {
    const key = this.keyOf(name);
    if (!key) return undefined;
    const source = await this.vault.resolve(key);
    if (!source) return undefined;
    const entry = grant(source.record.value, url);
    if (!entry) return undefined;
    return this.evidence(source, source.record.revision, entry);
  }

  private evidence(source: McpTarget, revision: number, entry: AuthEntry): McpGrantPreview {
    const { environmentId, holderId, holder, generation } = source;
    const identity = entry.verifiedIdentity;
    return {
      environmentId,
      holderId,
      holder,
      generation,
      revision,
      ...(identity ? { verifiedIdentity: { issuer: identity.issuer, subject: identity.subject } } : {}),
    };
  }

  async previewFallback(name: string, url: string): Promise<McpFallback | undefined> {
    const key = this.keyOf(name);
    const source = key && (await this.vault.resolve(key));
    if (!source || !grant(source.record.value, url)) throw new VaultError({ code: 'conflict' });
    return source.previewFallback(url);
  }

  async remove(
    name: string,
    url: string,
    expected: McpGrantPreview,
    review?: { fallback?: McpFallback },
  ): Promise<void> {
    const key = this.keyOf(name);
    const source = key && (await this.vault.resolve(key));
    if (
      !source ||
      !grant(source.record.value, url) ||
      source.holderId !== expected.holderId ||
      source.holder !== expected.holder ||
      source.environmentId !== expected.environmentId ||
      source.generation !== expected.generation
    )
      throw new VaultError({ code: 'conflict' });
    await source.remove(expected.revision, review && { url, fallback: review.fallback });
  }

  // Scoped mutations must use a staged login, refresh lease or confirmed removal.
  async write(name: string, entry: AuthEntry): Promise<void> {
    if (this.keyOf(name)) throw new VaultError({ code: 'denied' });
    await this.unscoped.write(name, entry);
  }
  async clear(name: string): Promise<void> {
    if (this.keyOf(name)) throw new VaultError({ code: 'denied' });
    await this.unscoped.clear(name);
  }

  async beginLogin(name: string, url: string, signal?: AbortSignal): Promise<LoginTokenStore> {
    await this.options.assertActive?.();
    signal?.throwIfAborted();
    const key = this.keyOf(name);
    const login = key ? await this.vault.stageLogin(key) : undefined;
    let active = true;
    let local: AuthEntry | undefined;
    const cancel = () => {
      active = false;
      local = undefined;
      login?.cancel();
      signal?.removeEventListener('abort', cancel);
    };
    signal?.addEventListener('abort', cancel, { once: true });
    if (signal?.aborted) {
      cancel();
      signal.throwIfAborted();
    }
    const check = (server: string) => {
      if (!active || server !== name) throw new VaultError({ code: 'conflict' });
    };
    const read = async (server: string) => {
      check(server);
      return login ? ((await login.staging.get('entry'))?.value as AuthEntry | undefined) : local;
    };
    return {
      isEphemeral: true,
      read,
      async write(server, entry) {
        check(server);
        if (login) await login.staging.put('entry', json(entry));
        else local = entry;
      },
      async clear(server) {
        check(server);
        if (login) await login.staging.delete('entry');
        else local = undefined;
      },
      assertCurrent: async () => {
        await this.options.assertActive?.();
        await read(name);
        // Reject an obsolete callback before exchanging its code. Publish repeats the
        // revision check atomically, since the grant may change during the exchange.
        if (login) {
          const source = await this.vault.resolve(login.key);
          const selected = source?.environmentId === login.environmentId ? source : undefined;
          if (
            (selected?.record.revision ?? null) !== login.expectRevision ||
            (selected && (selected.holderId !== login.holderId || selected.generation !== login.generation))
          )
            throw new VaultError({ code: 'conflict' });
        }
        check(name);
      },
      commit: async () => {
        try {
          await this.options.assertActive?.();
          const entry = grant(await read(name), url);
          check(name);
          if (!entry) throw new VaultError({ code: 'invalid' });
          if (login) {
            const record = await login.publish(json(entry));
            this.options.onCommit?.(name, this.evidence(login, record.revision, entry));
          } else await this.unscoped.write(name, entry);
          this.published.add(name);
        } finally {
          cancel();
        }
      },
      cancel,
    };
  }

  async withRefresh<T>(
    name: string,
    url: string,
    operation: (store: TokenStore) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    const key = this.keyOf(name);
    if (!key) return withTokenStoreLock(this.unscoped, name, () => operation(this.unscoped), signal);
    const source = await this.vault.resolve(key);
    const current = grant(source?.record.value, url);
    if (!source || !current?.tokens?.refresh_token) throw new VaultError({ code: 'conflict' });
    this.options.onRead?.(name, url, this.evidence(source, source.record.revision, current));
    const issuer = current.tokens.issuer;
    let scratch: AuthEntry | undefined = current;
    let received = false;
    let requested = false;
    let redeeming = false;
    let lease: Promise<void> | undefined;
    const check = (server: string) => {
      if (server !== name) throw new VaultError({ code: 'denied' });
    };
    // Only the refresh POST makes a token uncertain. Discovery and cache hits do not.
    const result = Promise.resolve().then(() =>
      operation({
        async read(server) {
          check(server);
          return scratch;
        },
        async write(server, entry) {
          check(server);
          scratch = entry;
          if (lease) received = true;
        },
        async clear(server) {
          check(server);
          scratch = undefined;
        },
        beforeRefresh: async () => {
          if (requested) throw new VaultError({ code: 'conflict' });
          requested = true;
          await this.options.assertActive?.();
          const ready = Deferred.makeUnsafe<void, unknown>();
          lease = source.withLease(async (held) => {
            // Keep the actual holder leased until the proxy finishes persisting
            // the response, not merely until beforeRefresh returns.
            redeeming = true;
            Deferred.doneUnsafe(ready, Effect.void);
            await result;
            const entry = grant(scratch, url);
            if (!received || !entry || entry.tokens?.issuer !== issuer) throw new VaultError({ code: 'invalid' });
            const record = await held.commit(json(entry), source.record.revision);
            this.options.onCommit?.(
              name,
              this.evidence(source, record.revision, entry),
              this.evidence(source, source.record.revision, current),
            );
          }, signal);
          void lease.catch((error: unknown) => Deferred.doneUnsafe(ready, Effect.fail(error)));
          const exit = await resolveMcpRunner(this.options.invocation).runExit(Deferred.await(ready));
          if (!Exit.isSuccess(exit)) throw Cause.squash(exit.cause);
        },
      }),
    );
    try {
      return await result;
    } finally {
      await lease?.catch((error: unknown) => {
        if (redeeming || (error instanceof VaultError && error.code === 'uncertain'))
          this.options.onRefreshUncertain?.(name);
        throw error;
      });
    }
  }
}
