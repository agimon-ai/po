import { VAULT_KEY_MAX_LENGTH, VAULT_NAMESPACE_PATTERN, VAULT_SETTINGS_PATH } from '../../constants/vault';
import { VaultError } from '../../dataTypes/VaultError';
import { secretPutRequest } from '../../types/secretPutRequest';
import type { SecretDraft } from '../../types/vaultSecrets';
import type {
  VaultMoveRequest,
  VaultPutRequest,
  VaultSettingsEntry,
  VaultSettingsFailure,
  VaultSettingsSnapshot,
} from '../../types/vaultSettings';
import type { Vault, VaultValue } from '../vault/type';
import { vaultSource, vaultAddress } from '../vaultRules';
import { serveVaultLayers } from './layers';
import type { VaultSettingsSources } from './type';

/** A JSON body larger than any valid value plus its names is refused before parsing. */
const MAX_BODY_BYTES = 256 * 1024;
const UNDO_PATH = VAULT_SETTINGS_PATH + '/undo';
const COMMIT_PATH = VAULT_SETTINGS_PATH + '/commit';
const SECRET_PATH = VAULT_SETTINGS_PATH + '/secret';
const MOVE_PATH = `${VAULT_SETTINGS_PATH}/move`;
const LAYERS_PATH = `${VAULT_SETTINGS_PATH}/layers`;
// oxlint-disable-next-line no-control-regex -- the rule is exactly "no control characters".
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/u;

const MESSAGES = {
  unavailable: 'Po could not open the vault. Try again in a moment.',
  noAccount: 'Sign in to your Po account to share secrets.',
  noDevice: 'This host keeps secrets in your account only.',
  namespace: 'Use lowercase letters, numbers, dots and dashes, starting with a letter.',
  key: 'Use 1 to 512 characters, with no line breaks.',
  empty: 'Enter a value to save.',
  json: 'That JSON does not parse. Fix it, or remove the opening bracket to save it as text.',
  tooLarge: 'Values can be up to 64 KiB.',
  exists: 'A secret with this name already exists. Replace it from its menu instead.',
  existsThere: 'A secret with this name is already on the other side. Remove one of them first.',
  changed: 'This secret changed since you opened it. Close and try again to use the newest version.',
  body: 'Po could not read that request.',
};

function refuse(status: number, failure: VaultSettingsFailure): Response {
  return Response.json(failure, { status });
}

// Managed credentials must only be changed through their owning workflows.
function reserved(namespace: string) {
  return /^(?:mcp|secrets)(?:\.|$)/u.test(namespace);
}

function nameFailure(namespace: unknown, key: unknown): VaultSettingsFailure | undefined {
  if (typeof namespace !== 'string' || !VAULT_NAMESPACE_PATTERN.test(namespace) || reserved(namespace)) {
    return { error: MESSAGES.namespace, field: 'namespace' };
  }
  if (typeof key !== 'string' || key.length < 1 || key.length > VAULT_KEY_MAX_LENGTH || CONTROL_CHARACTERS.test(key)) {
    return { error: MESSAGES.key, field: 'key' };
  }
  return undefined;
}

const isRevision = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;

/** Text stays text; only a value that opens like JSON structure is parsed, so `123` is saved as typed. */
function valueOf(text: string): { value: VaultValue } | { failure: VaultSettingsFailure } {
  const trimmed = text.trim();
  if (!trimmed) return { failure: { error: MESSAGES.empty, field: 'value' } };
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return { value: text };
  try {
    return { value: JSON.parse(trimmed) as VaultValue };
  } catch {
    // JSON parser errors can quote the secret. Report a fixed validation error on the value field instead.
    return { failure: { error: MESSAGES.json, field: 'value' } };
  }
}

async function bodyOf(request: Request): Promise<Record<string, unknown> | undefined> {
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) return undefined;
  try {
    const body: unknown = JSON.parse(text);
    return typeof body === 'object' && body !== null && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : undefined;
  } catch {
    // The request handler maps undefined to a 400 without echoing fragments of the submitted body.
    return undefined;
  }
}

function vaultFailure(error: unknown, conflict: VaultSettingsFailure): Response {
  if (error instanceof VaultError && error.code === 'conflict') return refuse(409, conflict);
  if (error instanceof VaultError && error.code === 'invalid')
    return refuse(400, { error: MESSAGES.tooLarge, field: 'value' });
  return refuse(503, { error: MESSAGES.unavailable });
}

/** The account, when one is bound and signed in. */
const connectedAccount = (sources: VaultSettingsSources): Vault | undefined =>
  sources.account?.status().backend === 'account' ? sources.account : undefined;

/** The side a request names, or the refusal when this host has no such side. */
function side(sources: VaultSettingsSources, shared: unknown): Vault | Response {
  if (typeof shared !== 'boolean') return refuse(400, { error: MESSAGES.body, field: 'form' });
  const vault = shared ? connectedAccount(sources) : sources.device;
  return vault ?? refuse(409, { error: shared ? MESSAGES.noAccount : MESSAGES.noDevice, field: 'form' });
}

// A connected account can still fail its list. A failure is not evidence of absence.
async function accountRows(sources: VaultSettingsSources) {
  try {
    const shared = connectedAccount(sources);
    if (!shared && sources.account?.status().accountConfigured) return undefined;
    const accountId = shared?.holderId;
    const rows = shared ? await shared.list() : [];
    if (!Array.isArray(rows)) return undefined;
    if (shared?.holderId !== accountId || connectedAccount(sources) !== shared) return undefined;
    return { shared, rows };
  } catch {
    // Remote errors can contain private account details.
    return undefined;
  }
}

async function snapshot(sources: VaultSettingsSources, environmentId: string, secrets: boolean): Promise<Response> {
  try {
    const device = await (sources.device?.removals?.list() ?? sources.device?.list() ?? []);
    const remote = await accountRows(sources);
    if (!remote && (!sources.device || sources.cloud || secrets)) return refuse(503, { error: MESSAGES.unavailable });
    const shared = remote?.shared;
    const account = remote?.rows ?? [];
    const selected = new Map<string, VaultSettingsEntry[]>();
    const entries: VaultSettingsEntry[] = [];
    const inherited: VaultSettingsEntry[] = [];
    const name = (entry: VaultSettingsEntry) => JSON.stringify([entry.namespace, entry.key]);
    for (const [rows, sharedSide, store] of [
      [device, false, sources.device],
      [account, true, shared],
    ] as const) {
      for (const row of rows) {
        const { namespace, environmentId: sourceId } = vaultSource(row.namespace);
        if (
          (secrets ? namespace !== 'secrets' : reserved(namespace)) ||
          (sourceId !== environmentId && (!remote || sourceId !== 'default'))
        )
          continue;
        const holder = sources.cloud?.owner ?? (sharedSide ? 'account' : 'device');
        const entry: VaultSettingsEntry = {
          namespace,
          key: row.key,
          revision: row.revision,
          updatedAt: row.updatedAt,
          sourceId,
          holder,
          holderId: sources.cloud?.owner ?? store?.holderId ?? holder,
          shared: sharedSide,
          inherited: sourceId !== environmentId,
        };
        if (entry.inherited) inherited.push(entry);
        else {
          if (!sharedSide && 'pendingRemoval' in row)
            entry.pendingRemoval = row.pendingRemoval as VaultSettingsEntry['pendingRemoval'];
          entries.push(entry);
          const group = selected.get(name(entry)) ?? [];
          group.push(entry);
          selected.set(name(entry), group);
        }
      }
    }
    // Each group is device first, then account. A remaining override outranks Default.
    const defaults = new Map<string, VaultSettingsEntry>();
    for (const entry of inherited) {
      const id = name(entry);
      if (defaults.has(id)) continue;
      defaults.set(id, entry);
      if (!selected.has(id)) entries.push(entry);
    }
    for (const [id, group] of selected) {
      for (const entry of group) {
        const next = group.find((other) => other !== entry) ?? defaults.get(id);
        if (next)
          entry.afterReset = {
            sourceId: next.sourceId,
            holder: next.holder,
            holderId: next.holderId,
            revision: next.revision,
          };
      }
    }
    const body: VaultSettingsSnapshot = {
      canManageVault: !!remote && (sources.cloud?.canManage ?? Boolean(sources.device)),
      ...(!remote ? { accountOffline: true } : {}),
      environmentId,
      ...(sources.cloud ? { cloud: sources.cloud } : {}),
      protection: sources.device ? (sources.device.status().backend ?? 'closed') : 'account',
      account: shared !== undefined,
      entries,
    };
    return Response.json(body);
  } catch {
    // Reject the whole snapshot with 503. Partial results could misrepresent an unreadable override as absent.
    return refuse(503, { error: MESSAGES.unavailable });
  }
}

async function put(
  sources: VaultSettingsSources,
  environmentId: string,
  body: Partial<VaultPutRequest>,
): Promise<Response> {
  if (!body || typeof body.text !== 'string') return refuse(400, { error: MESSAGES.body, field: 'form' });
  const expectRevision = body.expectRevision;
  if (expectRevision !== null && !isRevision(expectRevision)) {
    return refuse(400, { error: MESSAGES.body, field: 'form' });
  }
  const vault = side(sources, body.shared);
  if (vault instanceof Response) return vault;
  const parsed = valueOf(body.text);
  if ('failure' in parsed) return refuse(400, parsed.failure);
  try {
    const saved = await vault.put(
      vaultAddress(environmentId, body.namespace as string, body.key as string).namespace,
      body.key as string,
      parsed.value,
      { expectRevision },
    );
    // The value goes in and never comes back out.
    return Response.json({ revision: saved.revision, updatedAt: saved.updatedAt });
  } catch (error) {
    return vaultFailure(
      error,
      expectRevision === null ? { error: MESSAGES.exists, field: 'key' } : { error: MESSAGES.changed, field: 'form' },
    );
  }
}

async function remove(sources: VaultSettingsSources, environmentId: string, url: URL): Promise<Response> {
  const namespace = url.searchParams.get('namespace');
  const key = url.searchParams.get('key');
  const revision = Number(url.searchParams.get('revision'));
  const shared = url.searchParams.get('shared');
  if (nameFailure(namespace, key) || !isRevision(revision) || (shared !== 'true' && shared !== 'false'))
    return refuse(400, { error: MESSAGES.body, field: 'form' });
  const vault = side(sources, shared === 'true');
  if (vault instanceof Response) return vault;
  try {
    const address = vaultAddress(environmentId, namespace as string, key as string);
    if (shared === 'false' && !sources.cloud) {
      if (!sources.device?.removals) throw new VaultError({ code: 'unsupported' });
      const pendingRemoval = await sources.device.removals.schedule(address.namespace, address.key, revision);
      return Response.json({ pendingRemoval }, { status: 202 });
    }
    await vault.delete(address.namespace, address.key, { expectRevision: revision });
    return Response.json({ ok: true });
  } catch (error) {
    return vaultFailure(error, { error: MESSAGES.changed, field: 'form' });
  }
}

/**
 * Copies the entry to the other side create-only, then removes it here at the revision the page
 * saw. If removal fails, roll back the copy or report that it may remain.
 */
async function move(
  sources: VaultSettingsSources,
  environmentId: string,
  body: Partial<VaultMoveRequest>,
): Promise<Response> {
  if (!body || nameFailure(body.namespace, body.key) || !isRevision(body.revision))
    return refuse(400, { error: MESSAGES.body, field: 'form' });
  const target = side(sources, body.shared);
  if (target instanceof Response) return target;
  const origin = side(sources, !body.shared);
  if (origin instanceof Response) return origin;
  const namespace = vaultAddress(environmentId, body.namespace as string, body.key as string).namespace;
  const key = body.key as string;
  try {
    const originId = origin.holderId;
    const targetId = target.holderId;
    const record = await origin.get(namespace, key);
    if (record?.revision !== body.revision || origin.holderId !== originId || target.holderId !== targetId)
      return refuse(409, { error: MESSAGES.changed, field: 'form' });
    let copied;
    try {
      copied = await target.put(namespace, key, record.value, { expectRevision: null });
    } catch (error) {
      return vaultFailure(error, { error: MESSAGES.existsThere, field: 'form' });
    }
    try {
      if (origin.holderId !== originId || target.holderId !== targetId) throw new VaultError({ code: 'conflict' });
      await origin.delete(namespace, key, { expectRevision: body.revision });
    } catch (error) {
      const incomplete = 'The move failed. A copy may remain. Check both vaults before retrying.';
      if (target.holderId !== targetId) return refuse(409, { error: incomplete, field: 'form' });
      try {
        await target.delete(namespace, key, { expectRevision: copied.revision });
      } catch {
        return refuse(503, { error: incomplete, field: 'form' });
      }
      return vaultFailure(error, { error: MESSAGES.changed, field: 'form' });
    }
    return Response.json({ revision: copied.revision, updatedAt: copied.updatedAt });
  } catch (error) {
    return vaultFailure(error, { error: MESSAGES.changed, field: 'form' });
  }
}

/** Owner-authenticated requests only. Expiry enables commit, never a background deletion under stale authority. */
export async function serveVaultSettings(
  sources: VaultSettingsSources,
  request: Request,
): Promise<Response | undefined> {
  const url = new URL(request.url);
  if (url.pathname === LAYERS_PATH + '/options') {
    if (request.method !== 'GET') return new Response(null, { status: 405, headers: { allow: 'GET' } });
    if (!sources.layerOptions) return sources.cloud ? undefined : refuse(503, { error: MESSAGES.unavailable });
    try {
      return Response.json(await sources.layerOptions());
    } catch {
      // Catalog errors can name workspaces or environments; answer with the fixed message only.
      return refuse(503, { error: MESSAGES.unavailable });
    }
  }
  if (url.pathname === LAYERS_PATH) {
    if (!['GET', 'PUT', 'DELETE'].includes(request.method))
      return new Response(null, { status: 405, headers: { allow: 'GET, PUT, DELETE' } });
    if (!sources.layers && sources.cloud) return undefined;
    return serveVaultLayers(sources, request, url);
  }
  const composer = url.pathname === SECRET_PATH;
  const action = composer ? request.method !== 'GET' : url.pathname !== VAULT_SETTINGS_PATH;
  if (action && ![SECRET_PATH, UNDO_PATH, COMMIT_PATH, MOVE_PATH].includes(url.pathname)) return undefined;
  const allowed = composer ? ['GET', 'POST'] : action ? ['POST'] : ['GET', 'PUT', 'DELETE'];
  if (!allowed.includes(request.method))
    return new Response(null, { status: 405, headers: { allow: allowed.join(', ') } });
  if (!sources.device && !sources.account) return refuse(503, { error: MESSAGES.unavailable });
  if (request.method !== 'GET' && sources.cloud && !sources.cloud.canManage)
    return refuse(403, { error: 'Owner or admin role required.' });
  if (composer && sources.cloud?.owner === 'org' && sources.cloud.isOwner !== true)
    return refuse(403, { error: 'Owner required.' });
  const body = action || request.method === 'PUT' ? await bodyOf(request) : {};
  const ids = url.searchParams.getAll('environmentId');
  if (!body || ids.length > 1 || (ids.length && body.environmentId !== undefined && body.environmentId !== ids[0]))
    return refuse(400, { error: MESSAGES.body });
  const environmentId = body.environmentId === undefined ? (ids[0] ?? 'default') : body.environmentId;
  if (typeof environmentId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/u.test(environmentId))
    return refuse(400, { error: MESSAGES.body });
  if (environmentId !== 'default') {
    const denied = refuse(403, { error: 'Environment access denied.' });
    if (!sources.validate) return denied;
    try {
      await sources.validate(environmentId);
    } catch {
      // Fail closed without disclosing environment existence or validator details.
      return denied;
    }
  }
  if (request.method === 'GET') return snapshot(sources, environmentId, composer);
  if (sources.account && !sources.cloud && !(await accountRows(sources)))
    return refuse(503, { error: MESSAGES.unavailable });
  if (composer) {
    const draft = body.draft as Partial<SecretDraft> | undefined;
    if (
      body.environmentId !== environmentId ||
      body.expectRevision !== null ||
      typeof body.shared !== 'boolean' ||
      !draft ||
      typeof draft.name !== 'string' ||
      typeof draft.value !== 'string' ||
      typeof draft.sites !== 'string' ||
      typeof draft.iosApps !== 'string' ||
      typeof draft.macApps !== 'string' ||
      (draft.plugin !== undefined && typeof draft.plugin !== 'string')
    )
      return refuse(400, { error: MESSAGES.body });
    const result = secretPutRequest(draft as SecretDraft, body.shared);
    if (!result.ok) return refuse(400, { error: MESSAGES.body });
    return put(sources, environmentId, result.request);
  }
  if (request.method === 'PUT') {
    const badName = nameFailure(body.namespace, body.key);
    if (badName) return refuse(400, badName);
    return put(sources, environmentId, body);
  }
  if (request.method === 'DELETE') return remove(sources, environmentId, url);
  if (url.pathname === MOVE_PATH) return move(sources, environmentId, body);
  const { namespace, key, revision, id } = body;
  if (
    nameFailure(namespace, key) ||
    !isRevision(revision) ||
    typeof id !== 'string' ||
    !id ||
    body.environmentId === undefined
  )
    return refuse(400, { error: MESSAGES.body });
  if (sources.cloud || !sources.device?.removals) return refuse(403, { error: MESSAGES.noDevice });
  try {
    const address = vaultAddress(environmentId, namespace as string, key as string);
    await sources.device.removals.finish({ ...address, id, revision }, url.pathname === UNDO_PATH);
    return Response.json({ ok: true });
  } catch (error) {
    return vaultFailure(error, { error: MESSAGES.changed, field: 'form' });
  }
}
