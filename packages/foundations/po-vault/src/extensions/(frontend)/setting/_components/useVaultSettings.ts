import type { SettingsPanelProps } from '@agimon-ai/po-core/web';
import { useCallback, useEffect, useRef, useState } from 'react';

const VAULT_LOG_RANK = { trace: 10, debug: 20, info: 30, warn: 40, error: 50, fatal: 60, none: 100 } as const;

function emitVaultWarning(message: string, ...details: unknown[]): void {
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
  if (VAULT_LOG_RANK.warn < VAULT_LOG_RANK[min]) return;
  const sink = (globalThis as { console?: { warn?: (...args: unknown[]) => void; log?: (...args: unknown[]) => void } })
    .console;
  const fn = sink?.warn ?? sink?.log;
  if (typeof fn === 'function') fn.call(sink, message, ...details);
}

import { VAULT_SETTINGS_ROUTE } from '../../../../constants/vault';
import type { VaultAccountsSlotProps } from '../../../../types/vaultAccountsSlot';
import type {
  VaultDialog,
  VaultEnvironmentSlotProps,
  VaultMoveRequest,
  VaultPutRequest,
  VaultSettingsEntry,
  VaultSettingsFailure,
  VaultSettingsSnapshot,
  VaultSettingsViewProps,
} from '../../../../types/vaultSettings';
import { entryId, vaultFailureMessage } from '../_lib/vaultSettingsModel';

const UNREACHABLE = 'The request did not reach Po on your computer.';
const EMPTY_DRAFT = { namespace: '', key: '', value: '' };
const JSON_HEADERS = { 'content-type': 'application/json' };

async function failureOf(response: Response): Promise<VaultSettingsFailure> {
  // A proxy may return a non-JSON error page. Report the HTTP status without exposing its body.
  const body = (await response
    .json()
    .catch(() => ({ error: `Po answered ${response.status}.` }))) as Partial<VaultSettingsFailure>;
  return {
    error: typeof body?.error === 'string' ? body.error : `Po answered ${response.status}.`,
    ...(body?.field ? { field: body.field } : {}),
  };
}

/**
 * The connected Vault page, shared by web and native: reads names, writes behind a passkey step-up.
 * `t` comes from the caller's own platform contract; a runtime import of the web one breaks the native bundle.
 */
export function useVaultSettings(
  { request, requestWithStepUp, canManageVault, environmentId: initialEnvironmentId = 'default' }: SettingsPanelProps,
  t: Parameters<typeof vaultFailureMessage>[1],
): VaultSettingsViewProps & {
  environmentView?: 'browse' | 'detail';
  changeSection: () => boolean;
  slot: VaultEnvironmentSlotProps;
  accounts?: Pick<VaultAccountsSlotProps, 'environmentId' | 'environmentLabel' | 'query'>;
} {
  const [snapshot, setSnapshot] = useState<VaultSettingsSnapshot>();
  const [loading, setLoading] = useState(true);
  const [owner, setOwner] = useState<'member' | 'org'>('member');
  const [{ environmentId, environmentLabel }, setEnvironment] = useState({
    environmentId: initialEnvironmentId,
    environmentLabel: '',
  });
  const [notice, setNotice] = useState<string>();
  const writing = useRef<number | undefined>(undefined);
  const generation = useRef(0);
  const completedRemoval = useRef<string | undefined>(undefined);
  const [error, setError] = useState<string>();
  const [environmentView, onViewChange] = useState<'browse' | 'detail'>();
  const [query, setQuery] = useState('');
  const [dialog, setDialog] = useState<VaultDialog>();
  const [draft, setDraft] = useState(EMPTY_DRAFT);
  const [shareNew, setShareNew] = useState(false);
  const [draftError, setDraftError] = useState<VaultSettingsViewProps['draftError']>();
  const [busy, setBusy] = useState(false);

  const load = useCallback(
    async (current = ++generation.current) => {
      let failure: VaultSettingsFailure | undefined;
      // Keep the disabled opener mounted while refreshing a successful write.
      if (!writing.current) setLoading(true);
      try {
        if (typeof environmentId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/u.test(environmentId))
          throw new Error(UNREACHABLE);
        const scope = '?environmentId=' + encodeURIComponent(environmentId);
        let response = await request(VAULT_SETTINGS_ROUTE + scope);
        if (!response.ok) {
          failure = await failureOf(response);
          return;
        }
        let next = (await response.json()) as VaultSettingsSnapshot;
        if (current !== generation.current) return;
        if (next.cloud && owner === 'member') {
          response = await request(VAULT_SETTINGS_ROUTE.replace('/entries', '/member/entries') + scope);
          if (!response.ok) {
            failure = await failureOf(response);
            return;
          }
          next = (await response.json()) as VaultSettingsSnapshot;
        }
        if (current !== generation.current) return;
        if ((next.environmentId ?? 'default') !== environmentId || (next.cloud && next.cloud.owner !== owner))
          throw new Error(UNREACHABLE);
        // Never submit the same completed action again from a stale list.
        if (
          completedRemoval.current &&
          next.entries.some((entry) => entry.pendingRemoval?.id === completedRemoval.current)
        ) {
          setError(UNREACHABLE);
          return;
        }
        setSnapshot(next);
        setError(undefined);
      } catch {
        emitVaultWarning('Vault settings load failed');
        if (current === generation.current) setError(UNREACHABLE);
      } finally {
        if (current === generation.current) {
          if (failure) setError(failure.error);
          setLoading(false);
        }
      }
    },
    [request, owner, environmentId],
  );

  useEffect(() => {
    // Let people switch back during a slow or failed owner read without showing stale rows.
    setSnapshot((previous) =>
      previous?.cloud ? { ...previous, entries: [], cloud: { owner, canManage: false } } : undefined,
    );
    setDialog(undefined);
    setDraft(EMPTY_DRAFT);
    setBusy(false);
    writing.current = undefined;
    void load();
    return () => {
      generation.current++;
    };
  }, [load, canManageVault, owner]);

  const renderGeneration = generation.current;
  const canManage =
    !notice &&
    !!snapshot &&
    !error &&
    !loading &&
    canManageVault !== false &&
    !snapshot.accountOffline &&
    snapshot.canManageVault === true &&
    snapshot.cloud?.canManage !== false &&
    (snapshot.protection !== 'account' || snapshot.account || !!snapshot.cloud);
  const open = (next: VaultDialog, nextDraft = EMPTY_DRAFT) => {
    if (
      renderGeneration !== generation.current ||
      !canManage ||
      busy ||
      writing.current ||
      (next.kind === 'move' && (!snapshot.account || snapshot.protection === 'account' || snapshot.cloud)) ||
      (next.kind !== 'add' &&
        (!snapshot.entries.includes(next.entry) ||
          next.entry.pendingRemoval ||
          (next.entry.inherited && next.kind !== 'replace') ||
          (!snapshot.cloud && next.entry.shared && !snapshot.account)))
    )
      return;
    setNotice(undefined);
    setDraft(nextDraft);
    setDraftError(undefined);
    setDialog(next);
  };

  // A host with no device vault (the cloud) keeps every new secret in the account.
  const accountOnly = snapshot?.protection === 'account';
  const route =
    snapshot?.cloud?.owner === 'member'
      ? VAULT_SETTINGS_ROUTE.replace('/entries', '/member/entries')
      : VAULT_SETTINGS_ROUTE;

  const send = (current: VaultDialog): Promise<Response> => {
    if (current.kind === 'remove') {
      const query = new URLSearchParams({
        environmentId,
        namespace: current.entry.namespace,
        key: current.entry.key,
        revision: String(current.entry.revision),
        shared: String(current.entry.shared),
      });
      return requestWithStepUp(`${route}?${query.toString()}`, { method: 'DELETE' });
    }
    if (current.kind === 'move') {
      return requestWithStepUp(`${route}/move`, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({
          environmentId,
          namespace: current.entry.namespace,
          key: current.entry.key,
          revision: current.entry.revision,
          shared: !current.entry.shared,
        } satisfies VaultMoveRequest),
      });
    }
    return requestWithStepUp(route, {
      method: 'PUT',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        environmentId,
        namespace: draft.namespace.trim(),
        key: draft.key,
        text: draft.value,
        expectRevision: current.kind === 'replace' && !current.entry.inherited ? current.entry.revision : null,
        shared:
          current.kind === 'replace'
            ? current.entry.shared
            : snapshot?.cloud
              ? owner === 'org'
              : accountOnly || shareNew,
      } satisfies VaultPutRequest),
    });
  };

  const finishRemoval = useCallback(
    async (entry: VaultSettingsEntry, undo: boolean) => {
      const pending = entry.pendingRemoval;
      if (
        renderGeneration !== generation.current ||
        !pending ||
        !canManage ||
        !snapshot.entries.includes(entry) ||
        entry.shared ||
        entry.holder !== 'device' ||
        snapshot.cloud ||
        entry.sourceId !== environmentId ||
        writing.current ||
        (undo && Date.now() >= pending.undoUntil) ||
        (!undo && Date.now() < pending.undoUntil)
      )
        return;
      const current = ++generation.current;
      writing.current = current;
      setBusy(true);
      try {
        const response = await requestWithStepUp(route + (undo ? '/undo' : '/commit'), {
          method: 'POST',
          headers: JSON_HEADERS,
          body: JSON.stringify({
            environmentId,
            id: pending.id,
            namespace: entry.namespace,
            key: entry.key,
            revision: entry.revision,
          }),
        });
        if (current !== generation.current) return;
        if (response.status >= 500) throw new Error(UNREACHABLE);
        if (response.status === 409) {
          completedRemoval.current = pending.id;
          setNotice(t('vault.ui.reloadConflict', 'This secret changed. Reload to review the latest version.'));
          return;
        }
        if (!response.ok) {
          const failure = await failureOf(response);
          if (current === generation.current) setError(failure.error);
          return;
        }
        completedRemoval.current = pending.id;
        await load(current);
      } catch (cause) {
        // Exception names and messages can contain vault data. Log only fixed categories.
        const kind = cause instanceof TypeError ? 'TypeError' : cause instanceof Error ? 'Error' : 'unknown';
        emitVaultWarning('Vault removal failed', { operation: undo ? 'undo' : 'commit', kind });
        if (current !== generation.current) return;
        completedRemoval.current = pending.id;
        await load(current);
      } finally {
        if (writing.current === current && generation.current === current) {
          writing.current = undefined;
          setBusy(false);
        }
      }
    },
    [renderGeneration, canManage, snapshot, environmentId, requestWithStepUp, route, load, t],
  );
  useEffect(() => {
    if (!canManage || busy || dialog || snapshot.cloud) return;
    const [first] = snapshot.entries
      .filter((e) => e.pendingRemoval && !e.shared && e.holder === 'device' && e.sourceId === environmentId)
      .sort((a, b) => a.pendingRemoval!.undoUntil - b.pendingRemoval!.undoUntil);
    if (!first?.pendingRemoval) return;
    const timer = setTimeout(
      () => void finishRemoval(first, false),
      Math.max(0, first.pendingRemoval.undoUntil - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [snapshot, canManage, busy, dialog, environmentId, finishRemoval]);

  const submit = async () => {
    if (
      renderGeneration !== generation.current ||
      !dialog ||
      draftError ||
      ((dialog.kind === 'add' || dialog.kind === 'replace') &&
        (!draft.namespace.trim() || !draft.key.trim() || !draft.value)) ||
      busy ||
      writing.current ||
      !canManage ||
      (dialog.kind !== 'add' && !snapshot.entries.includes(dialog.entry))
    )
      return;
    const current = ++generation.current;
    writing.current = current;
    setDraft(EMPTY_DRAFT);
    setBusy(true);
    try {
      const response = await send(dialog);
      if (current !== generation.current) return;
      if (response.status >= 500) throw new Error(UNREACHABLE);
      if (response.status === 409) {
        setDialog(undefined);
        setDraft(EMPTY_DRAFT);
        setNotice(
          dialog.kind === 'replace'
            ? t('vault.ui.reloadValue', '{name} changed. Nothing was saved. Reload before entering a new value.', {
                name: entryId(dialog.entry),
              })
            : t('vault.ui.reloadConflict', 'This secret changed. Reload to review the latest version.'),
        );
        return;
      }
      if (!response.ok) {
        const failure = await failureOf(response);
        if (current !== generation.current) return;
        if (response.status !== 400) {
          setDialog(undefined);
          setError(failure.error);
          return;
        }
        setDraft({ ...draft, value: '' });
        setDraftError({ field: failure.field ?? 'form', message: failure.error });
        return;
      }
      await load(current);
      if (current === generation.current) setDialog(undefined);
    } catch {
      emitVaultWarning('Vault settings submission failed');
      if (current !== generation.current) return;
      // Reconcile metadata only. The server may already have applied this write.
      setDialog(undefined);
      setNotice(t('vault.ui.uncertain', 'Could not confirm this change. Reload to review the latest version.'));
      await load(current);
    } finally {
      if (writing.current === current && generation.current === current) {
        writing.current = undefined;
        setBusy(false);
      }
    }
  };

  const onSelectEnvironment = useCallback(
    (id: string, label?: string) => {
      if (!id) return;
      if (id === environmentId) {
        if (label)
          setEnvironment((current) =>
            current.environmentId === id && current.environmentLabel !== label
              ? { ...current, environmentLabel: label }
              : current,
          );
        return;
      }
      if (writing.current) return;
      generation.current++;
      setEnvironment({ environmentId: id, environmentLabel: label ?? '' });
      setSnapshot(undefined);
      setLoading(true);
      setNotice(undefined);
      setError(undefined);
      setQuery('');
      setDialog(undefined);
      setDraft(EMPTY_DRAFT);
    },
    [environmentId],
  );

  return {
    changeSection: () => {
      if (writing.current) return false;
      generation.current++;
      setDialog(undefined);
      setDraft(EMPTY_DRAFT);
      if (loading) void load();
      return true;
    },
    accounts:
      environmentView === 'browse' &&
      canManage === true &&
      !snapshot.cloud &&
      !dialog &&
      !busy &&
      environmentLabel.trim()
        ? { environmentId, environmentLabel, query }
        : undefined,
    environmentId,
    environmentLabel: environmentLabel || (environmentId === 'default' ? 'Default' : environmentId),
    canManage,
    notice,
    onSelectEnvironment,
    environmentView,
    slot: {
      query,
      onQueryChange: setQuery,
      onViewChange,
      environmentId,
      onSelectEnvironment,
      canManage,
      request,
      requestWithStepUp,
    },
    onUndo: (entry) => void finishRemoval(entry, true),
    ...(snapshot
      ? {
          protection: snapshot.protection,
          account: snapshot.account,
          accountOffline: snapshot.accountOffline,
          ...(!loading ? { entries: snapshot.entries } : {}),
        }
      : {}),
    ...(snapshot?.cloud ? { cloud: snapshot.cloud } : {}),
    onOwnerChange: (next) => {
      if (writing.current || busy || !snapshot?.cloud || owner === next) return;
      generation.current++;
      setLoading(true);
      setDialog(undefined);
      setError(undefined);
      setQuery('');
      setDraft(EMPTY_DRAFT);
      setNotice(undefined);
      setOwner(next);
    },
    ...(error ? { error: vaultFailureMessage(error, t) } : {}),
    query,
    ...(dialog ? { dialog } : {}),
    draft,
    shareNew,
    ...(draftError ? { draftError: { ...draftError, message: vaultFailureMessage(draftError.message, t) } } : {}),
    busy,
    onQueryChange: setQuery,
    onAdd: () => {
      setShareNew(false);
      open({ kind: 'add' });
    },
    onReplace: (entry: VaultSettingsEntry) =>
      open({ kind: 'replace', entry }, { namespace: entry.namespace, key: entry.key, value: '' }),
    onRemove: (entry: VaultSettingsEntry) => open({ kind: 'remove', entry }),
    onMove: (entry: VaultSettingsEntry) => open({ kind: 'move', entry }),
    onDraftChange: (field, value) => {
      if (
        !dialog ||
        !canManage ||
        writing.current ||
        renderGeneration !== generation.current ||
        (dialog.kind !== 'add' && field !== 'value')
      )
        return;
      setDraft((current) => ({ ...current, [field]: value }));
      setDraftError(undefined);
    },
    onShareNewChange: (shared) => {
      if (
        dialog?.kind === 'add' &&
        canManage &&
        !writing.current &&
        renderGeneration === generation.current &&
        snapshot.account &&
        !snapshot.cloud
      )
        setShareNew(shared);
    },
    onSubmit: () => void submit(),
    onCancel: () => {
      if (!writing.current && !busy && renderGeneration === generation.current) {
        generation.current++;
        setDialog(undefined);
        setDraft(EMPTY_DRAFT);
      }
    },
    onRetry: () => {
      if (!writing.current && renderGeneration === generation.current) {
        setDraft(EMPTY_DRAFT);
        setDialog(undefined);
        setNotice(undefined);
        void load();
      }
    },
  };
}
