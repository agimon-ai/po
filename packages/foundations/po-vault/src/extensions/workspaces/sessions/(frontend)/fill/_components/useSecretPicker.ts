import { useCallback, useEffect, useState } from 'react';

import { VAULT_SETTINGS_ROUTE } from '../../../../../../constants/vault';
import type { SavedSecret, SecretPickerViewProps, SecretRequest } from '../../../../../../types/vaultSecrets';
import type { VaultSettingsFailure, VaultSettingsSnapshot } from '../../../../../../types/vaultSettings';
import {
  EMPTY_SECRET_DRAFT,
  savedSecretsOf,
  secretNameOf,
  secretPutRequest,
  secretReference,
} from '../_lib/secretModel';

const UNREACHABLE = 'The request did not reach Po on your computer.';

async function failureOf(response: Response): Promise<Partial<VaultSettingsFailure> & { error: string }> {
  const body = (await response.json().catch(() => undefined)) as Partial<VaultSettingsFailure> | undefined;
  return { ...body, error: typeof body?.error === 'string' ? body.error : `Po answered ${response.status}.` };
}

/**
 * The composer's secret picker, shared by web and native: lists saved names, saves a new secret
 * through the Vault page's own route, and hands `{{ secrets.NAME }}` to the composer.
 * `active` reloads the list each time the picker opens.
 */
export function useSecretPicker(
  request: SecretRequest,
  insert: (text: string) => void,
  active = true,
  logger: Pick<typeof console, 'warn'> = console,
): SecretPickerViewProps {
  const [secrets, setSecrets] = useState<SavedSecret[]>();
  const [account, setAccount] = useState(false);
  const [error, setError] = useState<string>();
  const [mode, setMode] = useState<SecretPickerViewProps['mode']>('pick');
  const [draft, setDraft] = useState(EMPTY_SECRET_DRAFT);
  const [draftError, setDraftError] = useState<SecretPickerViewProps['draftError']>();
  const [shareNew, setShareNew] = useState(false);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const response = await request(VAULT_SETTINGS_ROUTE + '/secret');
      if (!response.ok) throw new Error((await failureOf(response)).error);
      const snapshot = (await response.json()) as VaultSettingsSnapshot;
      setSecrets(savedSecretsOf(snapshot));
      setAccount(snapshot.account);
      setError(undefined);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : UNREACHABLE);
    }
  }, [request]);

  useEffect(() => {
    if (!active) return;
    setMode('pick');
    setDraftError(undefined);
    void load();
  }, [active, load]);

  const submit = async () => {
    if (busy) return;
    const put = secretPutRequest(draft, account && shareNew);
    if (!put.ok) {
      setDraftError({ field: put.field, message: put.message });
      return;
    }
    setBusy(true);
    try {
      const response = await request(VAULT_SETTINGS_ROUTE + '/secret', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ environmentId: 'default', shared: put.request.shared, expectRevision: null, draft }),
      });
      if (!response.ok) {
        const failure = await failureOf(response);
        const field = failure.field === 'key' ? 'name' : failure.field === 'value' ? 'value' : 'form';
        setDraftError({ field, message: failure.error });
        return;
      }
      insert(secretReference(draft.name));
      setDraft(EMPTY_SECRET_DRAFT);
      setMode('pick');
      void load();
    } catch (cause) {
      // Never log the draft or provider-controlled error name, message or stack.
      const kind = cause instanceof TypeError ? 'TypeError' : cause instanceof Error ? 'Error' : 'unknown';
      logger.warn('Vault secret submission failed', { kind });
      setDraftError({ field: 'form', message: UNREACHABLE });
    } finally {
      setBusy(false);
    }
  };

  return {
    ...(secrets ? { secrets } : {}),
    ...(error ? { error } : {}),
    account,
    mode,
    draft,
    ...(draftError ? { draftError } : {}),
    shareNew,
    busy,
    onPick: (name) => insert(secretReference(name)),
    onAdd: () => {
      setDraft(EMPTY_SECRET_DRAFT);
      setDraftError(undefined);
      setShareNew(false);
      setMode('add');
    },
    onBack: () => {
      if (!busy) setMode('pick');
    },
    onDraftChange: (field, value) => {
      setDraft((current) => ({ ...current, [field]: field === 'name' ? secretNameOf(value) : value }));
      setDraftError(undefined);
    },
    onShareNewChange: setShareNew,
    onSubmit: () => void submit(),
    onRetry: () => void load(),
  };
}
