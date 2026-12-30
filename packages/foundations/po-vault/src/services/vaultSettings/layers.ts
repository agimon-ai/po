import { VAULT_KEY_MAX_LENGTH, VAULT_NAMESPACE_PATTERN } from '../../constants/vault';
import { VaultError } from '../../dataTypes/VaultError';
import type { VaultLayerEnvironment, VaultLayerOwner } from '../../types/vaultLayers';
import type { VaultLayerEntry, VaultLayerScopeRequest, VaultLayersSnapshot } from '../../types/vaultSettings';
import type { VaultValue } from '../vault/type';
import { lookupChain } from '../vaultBroker/lookup';
import { assertNotMask, VAULT_MASK } from '../vaultChain';
import { vaultAddress } from '../vaultRules';
import type { VaultSettingsSources } from './type';

const OWNERS: readonly VaultLayerOwner[] = ['profile', 'user', 'workspace', 'host'];
const ENVIRONMENTS: readonly VaultLayerEnvironment[] = ['current', 'default'];
// oxlint-disable-next-line no-control-regex -- the rule is exactly "no control characters".
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/u;
const ID = /^[A-Za-z0-9_.:-]{1,256}$/u;

const refuse = (status: number, error: string) => Response.json({ error }, { status });

function scopeOf(input: Record<string, unknown>): VaultLayerScopeRequest | undefined {
  const { environmentId = 'default', workspaceId, profileKey, owner, environment, namespace = 'secrets' } = input;
  if (typeof environmentId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/u.test(environmentId)) return undefined;
  if (workspaceId !== undefined && (typeof workspaceId !== 'string' || !ID.test(workspaceId))) return undefined;
  if (profileKey !== undefined && (typeof profileKey !== 'string' || !profileKey || profileKey.length > 1024))
    return undefined;
  if (!OWNERS.includes(owner as VaultLayerOwner) || !ENVIRONMENTS.includes(environment as VaultLayerEnvironment))
    return undefined;
  if (typeof namespace !== 'string' || !VAULT_NAMESPACE_PATTERN.test(namespace) || namespace.startsWith('mcp'))
    return undefined;
  return {
    environmentId,
    ...(workspaceId ? { workspaceId: workspaceId as string } : {}),
    ...(profileKey ? { profileKey: profileKey as string } : {}),
    layer: { owner: owner as VaultLayerOwner, environment: environment as VaultLayerEnvironment },
    namespace,
  };
}

function textValue(text: unknown): VaultValue | undefined {
  if (typeof text !== 'string' || !text.trim()) return undefined;
  const trimmed = text.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return text;
  try {
    return JSON.parse(trimmed) as VaultValue;
  } catch {
    return undefined;
  }
}

/**
 * `/entries/layers`: names and sources in one layer's view of the chain, never values. Writes and masks
 * name exactly one layer. The user layer is the signed-in host owner's own; nobody else's is reachable here.
 */
export async function serveVaultLayers(sources: VaultSettingsSources, request: Request, url: URL): Promise<Response> {
  if (!sources.layers) return refuse(503, 'Layered vault settings are unavailable on this host.');
  const raw =
    request.method === 'GET' || request.method === 'DELETE'
      ? Object.fromEntries(url.searchParams)
      : ((await request.json().catch(() => undefined)) as Record<string, unknown> | undefined);
  if (!raw || typeof raw !== 'object') return refuse(400, 'Po could not read that request.');
  const scope = scopeOf(raw);
  if (!scope) return refuse(400, 'Po could not read that request.');
  try {
    const stores = await sources.layers(scope);
    const index = stores.findIndex(
      (store) => store.layer.owner === scope.layer.owner && store.layer.environment === scope.layer.environment,
    );
    if (index < 0) return refuse(409, 'That layer is not reachable with this selection.');
    const view = stores.slice(index);
    const selected = view[0]!;
    if (request.method === 'GET') {
      const names = new Set<string>();
      for (const store of view) {
        const physical = vaultAddress(store.layer.segment, scope.namespace, 'k').namespace;
        for (const entry of await store.vault.list()) if (entry.namespace === physical) names.add(entry.key);
      }
      const entries: VaultLayerEntry[] = [];
      for (const key of [...names].sort()) {
        const found = await lookupChain(view, scope.namespace, key, true);
        if (found.revision === null) continue;
        entries.push({
          key,
          sourceLayer: { rank: found.layer.rank, owner: found.layer.owner, environment: found.layer.environment },
          inherited: found.layer.rank !== selected.layer.rank,
          masked: found.masked,
          revision: found.revision,
        });
      }
      const body: VaultLayersSnapshot = {
        layer: { rank: selected.layer.rank, ...scope.layer },
        layers: stores.map(({ layer }) => ({ rank: layer.rank, owner: layer.owner, environment: layer.environment })),
        namespace: scope.namespace,
        entries,
      };
      return Response.json(body);
    }
    if (sources.cloud && !sources.cloud.canManage) return refuse(403, 'Owner or admin role required.');
    const key = raw.key;
    if (typeof key !== 'string' || !key || key.length > VAULT_KEY_MAX_LENGTH || CONTROL_CHARACTERS.test(key))
      return refuse(400, 'Use 1 to 512 characters, with no line breaks.');
    const physical = vaultAddress(selected.layer.segment, scope.namespace, key).namespace;
    if (request.method === 'DELETE') {
      const revision = Number(raw.revision);
      if (!Number.isSafeInteger(revision) || revision < 1) return refuse(400, 'Po could not read that request.');
      await selected.vault.delete(physical, key, { expectRevision: revision });
      return Response.json({ ok: true });
    }
    const expectRevision = raw.expectRevision;
    if (expectRevision !== null && (typeof expectRevision !== 'number' || !Number.isSafeInteger(expectRevision)))
      return refuse(400, 'Po could not read that request.');
    let value: VaultValue | undefined;
    if (raw.mask === true) value = VAULT_MASK;
    else {
      value = textValue(raw.text);
      if (value === undefined) return refuse(400, 'Enter a value to save.');
      assertNotMask(value);
    }
    const saved = await selected.vault.put(physical, key, value, { expectRevision });
    return Response.json({ revision: saved.revision, updatedAt: saved.updatedAt });
  } catch (error) {
    if (error instanceof VaultError && error.code === 'conflict')
      return refuse(409, 'This secret changed since you opened it. Close and try again to use the newest version.');
    if (error instanceof VaultError && error.code === 'invalid') return refuse(400, 'Po could not save that value.');
    // A layer that cannot answer is never shown as empty.
    return refuse(503, 'Po could not open the vault. Try again in a moment.');
  }
}
