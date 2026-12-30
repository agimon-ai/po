import type {
  RepositorySettingsView,
  SettingsBatchWriteRequest,
  SettingsConfigView,
  SettingsFileScope,
  SettingsKeyScope,
  SettingsOrigin,
  SettingsWireScope,
  SettingsWriteRequest,
} from '../../types/settings';

/** Host settings wire values use the host tier exclusively. */
function rejectLegacyScope(value: unknown): void {
  if (value === 'global') throw new Error("The 'global' scope was renamed to 'host'. Update this client.");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The wire spelling of the file a write targets. */
export function settingsScopeToWire(scope: SettingsFileScope): SettingsWireScope {
  return scope;
}

/** A write request as the wire takes it. */
export function settingsWriteToWire<T extends SettingsWriteRequest | SettingsBatchWriteRequest>(
  request: T,
): Omit<T, 'scope'> & { scope: SettingsWireScope } {
  return { ...request, scope: settingsScopeToWire(request.scope) };
}

function originFromWire(value: unknown): SettingsOrigin {
  rejectLegacyScope(value);
  return value as SettingsOrigin;
}

function keyScopeFromWire(value: unknown): SettingsKeyScope {
  rejectLegacyScope(value);
  return value as SettingsKeyScope;
}

export function settingsConfigViewFromWire(body: Record<string, unknown>): SettingsConfigView {
  const values: SettingsConfigView['values'] = {};
  if (isRecord(body.values)) {
    for (const [key, entry] of Object.entries(body.values)) {
      if (!isRecord(entry)) continue;
      values[key] = {
        ...(typeof entry.value === 'string' ? { value: entry.value } : {}),
        origin: originFromWire(entry.origin),
        ...(entry.fromGlobal === true ? { fromGlobal: true as const } : {}),
        scope: keyScopeFromWire(entry.scope),
      };
    }
  }
  const hashes = isRecord(body.hashes) ? body.hashes : {};
  rejectLegacyScope('global' in hashes ? 'global' : undefined);
  const text = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);
  return {
    repoRoot: text(body.repoRoot) ?? '',
    values,
    hashes: {
      host: text(hashes.host) ?? '',
      repository: text(hashes.repository) ?? '',
    },
  };
}

/** Reads repository selection origins. */
export function repositorySettingsViewFromWire(body: Record<string, unknown>): RepositorySettingsView {
  const view = body as unknown as RepositorySettingsView;
  const selection = view.selection as RepositorySettingsView['selection'] | undefined;
  if (!selection) return view;
  return {
    ...view,
    selection: {
      preset: {
        ...selection.preset,
        origin: originFromWire(selection.preset?.origin),
      },
      domains: {
        ...selection.domains,
        origin: originFromWire(selection.domains?.origin),
      },
      profile: {
        ...selection.profile,
        origin: originFromWire(selection.profile?.origin),
      },
    },
  };
}
