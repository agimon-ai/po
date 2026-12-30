import { VAULT_SECRET_NAME_PATTERN, VAULT_SECRETS_NAMESPACE } from '../constants/vault';
import type { SecretDraft, SecretDraftField } from './vaultSecrets';
import type { VaultPutRequest } from './vaultSettings';

const LIST_SPLIT = /[\s,]+/u;
const SCHEME = /^[a-z][a-z0-9+.-]*:\/\//iu;
const APP_ID = /^[A-Za-z0-9][A-Za-z0-9.-]{0,254}$/u;

const SECRET_MESSAGES = {
  name: 'Use capital letters, digits and _, starting with a letter, such as GITHUB_LOGIN.',
  value: 'Enter the secret.',
  where: 'Add the site it signs in to, so Po types it nowhere else.',
  app: 'Use app bundle ids, such as com.example.app.',
} as const;

function listOf(text: string): string[] {
  return [...new Set(text.split(LIST_SPLIT).filter(Boolean))];
}

/** `github.com` and `https://github.com/login` both mean `https://github.com`. */
function originOf(text: string): string | undefined {
  const address = SCHEME.test(text) ? text : `https://${text}`;
  if (address.includes('*') || !URL.canParse(address)) return undefined;
  const url = new URL(address);
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password) return undefined;
  return url.origin;
}

export type SecretPutResult =
  | { ok: true; request: VaultPutRequest }
  | { ok: false; field: SecretDraftField; message: string };

/** The vault write for a new secret, or the first field the person has to fix. */
export function secretPutRequest(draft: SecretDraft, shared: boolean): SecretPutResult {
  const fail = (field: SecretDraftField, message: string): SecretPutResult => ({ ok: false, field, message });
  if (!VAULT_SECRET_NAME_PATTERN.test(draft.name)) return fail('name', SECRET_MESSAGES.name);
  if (draft.value === '') return fail('value', SECRET_MESSAGES.value);
  const sites = listOf(draft.sites);
  const origins: string[] = [];
  for (const site of sites) {
    const origin = originOf(site);
    if (origin === undefined) return fail('sites', `“${site}” is not a web address, such as github.com.`);
    origins.push(origin);
  }
  const plugin = draft.plugin?.trim();
  if (plugin) {
    if (plugin.length > 214 || !/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/u.test(plugin))
      return fail('plugin', 'Enter one exact plugin package name, such as @example/reports.');
    if (sites.length !== 1 || !sites[0]?.startsWith('https://') || sites[0] !== origins[0])
      return fail('sites', 'For plugin verification, enter one exact HTTPS origin, such as https://example.com.');
    if (!/^[A-Za-z0-9._~+/-]+=*$/u.test(draft.value)) return fail('value', 'Enter a valid bearer token.');
  }
  const ios = listOf(draft.iosApps);
  const mac = listOf(draft.macApps);
  if (!ios.every((id) => APP_ID.test(id))) return fail('iosApps', SECRET_MESSAGES.app);
  if (!mac.every((id) => APP_ID.test(id))) return fail('macApps', SECRET_MESSAGES.app);
  const apps = ios.length > 0 || mac.length > 0;
  if (origins.length === 0 && !apps) return fail('sites', SECRET_MESSAGES.where);
  const entry = {
    value: draft.value,
    purposes: [...(origins.length > 0 ? ['browser'] : []), ...(apps ? ['input'] : []), ...(plugin ? ['verify'] : [])],
    ...(plugin ? { allowedPlugins: [plugin] } : {}),
    ...(origins.length > 0 ? { allowedOrigins: [...new Set(origins)] } : {}),
    ...(apps
      ? { allowedTargets: { ...(ios.length > 0 ? { ios } : {}), ...(mac.length > 0 ? { computer: mac } : {}) } }
      : {}),
  };
  return {
    ok: true,
    request: {
      namespace: VAULT_SECRETS_NAMESPACE,
      key: draft.name,
      text: JSON.stringify(entry),
      expectRevision: null,
      shared,
    },
  };
}
