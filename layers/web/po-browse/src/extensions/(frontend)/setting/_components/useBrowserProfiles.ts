import type { t as translate } from '@agimon-ai/po-core/web';
import type { SettingsPanelProps } from '@agimon-ai/po-core/web';
import { useCallback, useEffect, useState } from 'react';

import { BROWSE_PROFILES_ROUTE } from '../../../../constants/poBrowse';
import type { BrowserProfileSummary } from '../../../../types/browserProfiles';

/** The server's refusals in the reader's language; anything else keeps the server's words, then the fallback. */
async function errorOf(t: typeof translate, response: Response, fallback: string): Promise<string> {
  if (response.status === 403)
    return t(
      'browse.ui.confirmWithYourPasskeyToDeleteThisProfile',
      'Confirm with your passkey to delete this profile.',
    );
  if (response.status === 404) return t('browse.ui.thisProfileNoLongerExists', 'This profile no longer exists.');
  if (response.status === 409)
    return t(
      'browse.ui.thisProfileIsOpenInABrowserCloseItThenDeleteIt',
      'This profile is open in a browser. Close it, then delete it.',
    );
  const body = (await response.json().catch(() => undefined)) as { error?: unknown } | undefined;
  return typeof body?.error === 'string' ? body.error : fallback;
}

/** The saved profiles for a self-drawn settings page: listed through the host, deleted behind a passkey step-up. */
export function useBrowserProfiles(
  t: typeof translate,
  { request, requestWithStepUp }: Pick<SettingsPanelProps, 'request' | 'requestWithStepUp'>,
) {
  const [profiles, setProfiles] = useState<BrowserProfileSummary[]>();
  const [loadError, setLoadError] = useState<string>();
  // Kept apart so a refresh after a refused delete does not erase why it was refused.
  const [deleteError, setDeleteError] = useState<string>();
  const [confirming, setConfirming] = useState<string>();
  const [deleting, setDeleting] = useState<string>();

  const load = useCallback(async () => {
    const unreadable = t('browse.ui.poCouldNotReadYourBrowserProfiles', 'Po could not read your browser profiles.');
    setLoadError(undefined);
    try {
      const response = await request(BROWSE_PROFILES_ROUTE);
      if (!response.ok) throw new Error(await errorOf(t, response, unreadable));
      setProfiles(((await response.json()) as { profiles: BrowserProfileSummary[] }).profiles);
    } catch (cause) {
      setLoadError(cause instanceof Error ? cause.message : unreadable);
    }
  }, [request, t]);

  useEffect(() => {
    void load();
  }, [load]);

  const remove = async (name: string) => {
    if (deleting !== undefined) return;
    const failed = t('browse.ui.poCouldNotDeleteThisProfile', 'Po could not delete this profile.');
    setDeleting(name);
    setDeleteError(undefined);
    try {
      const response = await requestWithStepUp(`${BROWSE_PROFILES_ROUTE}/${encodeURIComponent(name)}`, {
        method: 'DELETE',
      });
      setDeleteError(response.ok ? undefined : await errorOf(t, response, failed));
    } catch (cause) {
      setDeleteError(cause instanceof Error ? cause.message : failed);
    } finally {
      setConfirming(undefined);
      setDeleting(undefined);
      await load();
    }
  };

  return {
    profiles,
    loadError,
    deleteError,
    confirming,
    deleting,
    onRetry: () => void load(),
    onAskDelete: setConfirming,
    onCancelDelete: () => setConfirming(undefined),
    onConfirmDelete: (name: string) => void remove(name),
  };
}
