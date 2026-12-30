import { t } from '@agimon-ai/po-core/web';
import type { SettingsPanelProps } from '@agimon-ai/po-core/web';
import { useCallback, useEffect, useState } from 'react';

import { desktopPermissions as api } from '../../../../../generated/client';
import type { DesktopPermission, DesktopPermissionStates } from '../../../../types/desktopPermissions';
import { DesktopPermissionsView, type DesktopPermissionsViewState } from './DesktopPermissionsView';

/** UI discovery only: picks the copy. The server checks Electron's injected proof, not this marker. */
function inDesktopWindow(): boolean {
  return (window as Window & { poDesktop?: { platform?: string } }).poDesktop?.platform === 'desktop';
}

async function viewStateOf(pending: Promise<Response>): Promise<DesktopPermissionsViewState> {
  try {
    const response = await pending;
    if (response.status === 404) return { status: 'unavailable' };
    const body = (await response.json().catch(() => undefined)) as Record<string, unknown> | undefined;
    if (response.ok && body !== undefined && !('error' in body))
      return { status: 'ready', states: body as DesktopPermissionStates };
    const error = typeof body?.error === 'string' ? body.error : undefined;
    return { status: 'error', error: error ?? t('computerUse.ui.poDesktopDidNotAnswer', 'Po Desktop did not answer.') };
  } catch (error) {
    return {
      status: 'error',
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/** Reads Desktop's macOS permissions through the host's transport, and asks for one with step-up. */
export function DesktopPermissionsPanel({ request, requestWithStepUp }: SettingsPanelProps) {
  const [state, setState] = useState<DesktopPermissionsViewState>({
    status: 'loading',
  });

  const load = useCallback(async () => {
    setState(await viewStateOf(request(api.host.desktopPermissions.url())));
  }, [request]);

  useEffect(() => {
    // Reading macOS is the external sync; the state it sets arrives after the request.
    // oxlint-disable-next-line react/set-state-in-effect
    void load();
    // A change made in System Settings shows up when the person comes back to Po.
    const onFocus = (): void => void load();
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [load]);

  const ask = async (permission: DesktopPermission): Promise<void> => {
    setState((current) => (current.status === 'ready' ? { ...current, asking: permission } : current));
    const route = api.host.requestDesktopPermission;
    setState(
      await viewStateOf(
        requestWithStepUp(route.url(), {
          method: route.spec.method,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ permission }),
        }),
      ),
    );
  };

  return (
    <DesktopPermissionsView
      state={state}
      remote={!inDesktopWindow()}
      onAsk={(permission) => void ask(permission)}
      onRefresh={() => void load()}
    />
  );
}
