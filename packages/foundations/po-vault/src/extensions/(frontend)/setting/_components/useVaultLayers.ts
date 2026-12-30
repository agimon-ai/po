import type { SettingsPanelProps } from '@agimon-ai/po-core/web';
import { useCallback, useEffect, useRef, useState } from 'react';

import { VAULT_SETTINGS_ROUTE } from '../../../../constants/vault';
import type { VaultLayerOptions, VaultLayersSnapshot } from '../../../../types/vaultSettings';
import type { VaultLayerOwnerId, VaultLayerRow, VaultLayersViewProps } from './VaultLayersView';

const LAYERS_ROUTE = VAULT_SETTINGS_ROUTE + '/layers';
const JSON_HEADERS = { 'content-type': 'application/json' };
const DEFAULT_ID = 'default';
const OWNER_LABELS: Record<VaultLayerOwnerId, string> = {
  profile: 'Profile',
  user: 'You',
  workspace: 'Workspace',
  host: 'Host',
};

async function errorOf(response: Response) {
  // A proxy may answer with a non-JSON page: report only the status, never its body.
  const body = (await response.json().catch(() => undefined)) as { error?: unknown } | undefined;
  return typeof body?.error === 'string' ? body.error : `Po answered ${response.status}.`;
}

/**
 * The layer view of the Vault page: one picker level at a time, then the names that layer sees.
 * Reads never return values; every write and mask names exactly the picked layer.
 */
export function useVaultLayers(
  canManage: boolean,
  request: SettingsPanelProps['request'],
  t: VaultLayersViewProps['t'],
): VaultLayersViewProps {
  const [options, setOptions] = useState<VaultLayerOptions>();
  const [owner, setOwner] = useState<VaultLayerOwnerId>();
  const [target, setTarget] = useState<string>();
  const [environment, setEnvironment] = useState<string>();
  const [snapshot, setSnapshot] = useState<VaultLayersSnapshot>();
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [offline, setOffline] = useState(false);
  const [dialog, setDialog] = useState<VaultLayersViewProps['dialog']>();
  const generation = useRef(0);

  useEffect(() => {
    let live = true;
    void request(LAYERS_ROUTE + '/options')
      .then(async (response) => {
        if (!response.ok) throw new Error(await errorOf(response));
        const next = (await response.json()) as VaultLayerOptions;
        if (live) setOptions(next);
      })
      .catch((cause: unknown) => {
        if (live) setError(cause instanceof Error ? cause.message : 'Po could not load the layers.');
      });
    return () => {
      live = false;
    };
  }, [request]);

  const needsTarget = owner === 'profile' || owner === 'workspace';
  const complete = !!owner && (!needsTarget || !!target) && !!environment;
  const query = useCallback(() => {
    const params = new URLSearchParams({
      owner: owner!,
      environment: environment === DEFAULT_ID ? 'default' : 'current',
      environmentId: environment!,
    });
    if (owner === 'workspace' && target) params.set('workspaceId', target);
    if (owner === 'profile' && target) params.set('profileKey', target);
    return params;
  }, [owner, target, environment]);

  const load = useCallback(async () => {
    if (!complete) {
      setSnapshot(undefined);
      return;
    }
    const mine = ++generation.current;
    setLoading(true);
    setError(undefined);
    try {
      const response = await request(LAYERS_ROUTE + '?' + query().toString());
      if (mine !== generation.current) return;
      if (!response.ok) {
        // The signed-in person's own layer answers 503 when the cloud is unreachable; it is never empty.
        setOffline(owner === 'user' && response.status === 503);
        throw new Error(await errorOf(response));
      }
      setOffline(false);
      setSnapshot((await response.json()) as VaultLayersSnapshot);
    } catch (cause) {
      if (mine === generation.current) {
        setSnapshot(undefined);
        setError(cause instanceof Error ? cause.message : 'Po could not load this layer.');
      }
    } finally {
      if (mine === generation.current) setLoading(false);
    }
  }, [complete, query, owner, request]);

  useEffect(() => {
    void load();
  }, [load]);

  const environments = [
    ...(options?.environments ?? [])
      .filter((entry) => entry.id !== DEFAULT_ID)
      .map((entry) => ({ id: entry.id, label: entry.label })),
    { id: DEFAULT_ID, label: 'Default' },
  ];
  const envLabel = (id: string) => environments.find((entry) => entry.id === id)?.label ?? id;
  const targetLabel =
    owner === 'workspace'
      ? options?.workspaces.find((entry) => entry.id === target)?.label
      : owner === 'profile'
        ? options?.profiles.find((entry) => entry.key === target)?.label
        : undefined;
  const path = [owner && OWNER_LABELS[owner], targetLabel, environment && envLabel(environment)]
    .filter(Boolean)
    .join(' › ');

  const rows: VaultLayerRow[] | undefined = snapshot?.entries.map((entry) => ({
    key: entry.key,
    own: !entry.inherited,
    masked: entry.masked,
    revision: entry.revision,
    source: entry.masked
      ? 'Hidden here · lower values are not used'
      : entry.inherited
        ? 'Inherited from ' +
          OWNER_LABELS[entry.sourceLayer.owner] +
          ' · ' +
          (entry.sourceLayer.environment === 'default' ? 'Default' : envLabel(environment!))
        : 'Set in this layer',
  }));

  async function write(method: 'PUT' | 'DELETE', body: Record<string, unknown>, done: string) {
    setBusy(true);
    setNotice(undefined);
    try {
      const params = query();
      const response =
        method === 'PUT'
          ? await request(LAYERS_ROUTE, {
              method,
              headers: JSON_HEADERS,
              body: JSON.stringify({ ...Object.fromEntries(params), ...body }),
            })
          : await request(
              LAYERS_ROUTE +
                '?' +
                new URLSearchParams({ ...Object.fromEntries(params), ...body } as Record<string, string>).toString(),
              { method },
            );
      if (!response.ok) throw new Error(await errorOf(response));
      setDialog(undefined);
      setNotice(done);
      await load();
      return true;
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : 'Po could not save that.';
      if (dialog) setDialog({ ...dialog, error: message });
      else setNotice(message);
      return false;
    } finally {
      setBusy(false);
    }
  }

  return {
    owners: (['profile', 'user', 'workspace', 'host'] as const).map((id) => ({
      id,
      label: OWNER_LABELS[id],
      hint:
        id === 'profile'
          ? 'Only sessions using this agent profile'
          : id === 'user'
            ? 'Follows you to any host'
            : id === 'workspace'
              ? 'Only sessions in this workspace'
              : 'Everyone on this host',
      disabled: id === 'user' && options !== undefined && !options.user,
    })),
    targets: {
      profile: {
        label: 'Which profile',
        choices: (options?.profiles ?? []).map((entry) => ({ id: entry.key, label: entry.label })),
        empty: 'No agent profiles are available to this page yet.',
      },
      workspace: {
        label: 'Which workspace',
        choices: (options?.workspaces ?? []).map((entry) => ({ id: entry.id, label: entry.label })),
        empty: 'No workspaces are open on this host.',
      },
    },
    environments,
    owner,
    target,
    environment,
    path,
    rows,
    loading,
    error,
    notice,
    offline,
    busy,
    canManage,
    t,
    dialog,
    onOwner(next) {
      setOwner(next);
      setTarget(undefined);
      setEnvironment(undefined);
      setNotice(undefined);
    },
    onTarget(next) {
      setTarget(next);
      setEnvironment(undefined);
    },
    onEnvironment: setEnvironment,
    onOpen(mode, key = '') {
      setDialog({ mode, key, value: '' });
    },
    onDialogChange(field, value) {
      if (dialog) setDialog({ ...dialog, [field]: value, error: undefined });
    },
    onDialogSubmit() {
      if (!dialog) return;
      const existing = rows?.find((row) => row.key === dialog.key && row.own);
      void write(
        'PUT',
        { key: dialog.key.trim(), text: dialog.value, expectRevision: existing ? existing.revision : null },
        'Saved in ' + path + '.',
      );
    },
    onDialogCancel: () => setDialog(undefined),
    onHide(row) {
      void write(
        'PUT',
        { key: row.key, mask: true, expectRevision: null },
        'Hidden in ' + path + '. Lower layers are unchanged.',
      );
    },
    onUnhide(row) {
      void write(
        'DELETE',
        { key: row.key, revision: String(row.revision) },
        'Showing ' + row.key + ' from lower layers again.',
      );
    },
    onRetry: () => void load(),
  };
}
