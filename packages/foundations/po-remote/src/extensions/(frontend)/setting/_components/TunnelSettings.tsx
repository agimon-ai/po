import { useT } from '@agimon-ai/po-core/web';
import {
  Button,
  SettingsActions,
  SettingsNote,
  SettingsSection,
  SettingsSectionDescription,
  SettingsSectionHeader,
  SettingsSectionTitle,
} from '@agimon-ai/po-web-components';
import { useStore } from '@tanstack/react-store';
import { useEffect } from 'react';

import type { TunnelConfig, TunnelKind } from '../../../../types/remoteAccess';
import { TunnelMethodFields, TunnelMethodPicker } from '../../_components/TunnelMethodFields';
import { remoteAccessStore, updateRemoteSettings } from '../../_lib/remoteAccessStore';
import {
  editedProfiles,
  invalidTunnelHostname,
  switchDraft,
  switchWarning,
  type TunnelStash,
  tunnelToSave,
  withoutSaved,
} from '../../_lib/tunnelOptions';
import { useUiState } from '../../_lib/uiState';

/**
 * Selects a rotating quick tunnel or the stable named tunnel needed for a custom domain and passkeys. `locked`
 * marks a listener fixed when Po starts (local network HTTPS), so the method is shown but not changed here.
 */
export function TunnelSettings({ tunnel, locked = false }: { tunnel: TunnelConfig; locked?: boolean }) {
  const t = useT();
  const [draft, setDraft] = useUiState<TunnelConfig>('tunnel/draft', tunnel);
  // The profile the draft started from, and drafts switched away from, so switching back keeps what was typed.
  const [base, setBase] = useUiState<TunnelConfig | undefined>('tunnel/base', tunnel);
  const [stash, setStash] = useUiState<TunnelStash>('tunnel/stash', {});
  const profiles = useStore(remoteAccessStore, (state) => state.view?.settings.tunnelProfiles);
  const running = useStore(remoteAccessStore, (state) => state.view?.runningTunnel);
  const restartRequired = useStore(remoteAccessStore, (state) => state.view?.restartRequired === true);
  const cloudOn = useStore(remoteAccessStore, (state) => state.relayView?.status === 'on');

  // Refreshes must not replace an unsaved draft, including after an app remount.
  const [lastTunnel, setLastTunnel] = useUiState('tunnel/source', tunnel);
  const [busy, setBusy, busyState] = useUiState('tunnel/saving', false);
  // Syncs after render: the draft lives in a shared store, so setting it while rendering warns in React.
  useEffect(() => {
    if (lastTunnel === tunnel || JSON.stringify(draft) !== JSON.stringify(lastTunnel)) return;
    setLastTunnel(tunnel);
    setDraft(tunnel);
    setBase(tunnel);
  }, [tunnel, lastTunnel, draft, setLastTunnel, setDraft, setBase]);

  const invalidHostname = invalidTunnelHostname(draft);
  const edited = editedProfiles(stash);
  const methodChanged = JSON.stringify(draft) !== JSON.stringify(tunnel);
  const changed = methodChanged || Object.keys(edited).length > 0;

  function choose(kind: TunnelKind): void {
    const next = switchDraft(kind, { draft, base, stash }, profiles);
    setDraft(next.draft);
    setBase(next.base);
    setStash(next.stash);
  }

  async function save(): Promise<void> {
    if (busyState.state) return;
    setBusy(true);
    const next = tunnelToSave(draft);
    const sent = editedProfiles(stash);
    try {
      if (
        await updateRemoteSettings({ tunnel: next, ...(Object.keys(sent).length > 0 ? { tunnelProfiles: sent } : {}) })
      ) {
        setLastTunnel(next);
        setBase(next);
        setDraft((current) => (current === draft ? next : current));
        setStash((current) => withoutSaved(current, sent));
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <SettingsSection data-testid="remote-tunnel-settings">
      <SettingsSectionHeader>
        <SettingsSectionTitle>{t('remote.ui.connectionMethod', 'Connection method')}</SettingsSectionTitle>
        <SettingsSectionDescription>
          {t(
            'remote.ui.howYourOtherDevicesReachPoANamedTunnelGivesYouAStableAddressWhichPasskeysNeed',
            'How your other devices reach Po. A named tunnel gives you a stable address, which passkeys need.',
          )}
        </SettingsSectionDescription>
      </SettingsSectionHeader>

      {locked ? (
        <SettingsNote data-testid="remote-tunnel-locked">
          {t(
            'remote.ui.thisComputerUsesLocalNetworkHttpsSetWhenPoStarts',
            'This computer uses local network HTTPS, set when Po starts. The connection method cannot change here.',
          )}
        </SettingsNote>
      ) : null}

      <TunnelMethodPicker
        idPrefix="remote-tunnel"
        value={draft.kind}
        selected={tunnel.kind}
        disabled={locked}
        onValueChange={choose}
      />

      {locked ? null : <TunnelMethodFields idPrefix="remote-tunnel" draft={draft} onChange={setDraft} />}

      {locked ? null : (
        <SettingsActions>
          <Button
            variant={changed && !invalidHostname ? 'primary' : 'outline'}
            size="sm"
            data-testid="remote-tunnel-save"
            loading={busy}
            disabled={busy || !changed || invalidHostname}
            onClick={() => void save()}
          >
            {t('remote.ui.saveConnectionMethod', 'Save connection method')}
          </Button>
          <SettingsNote>
            {running !== undefined && (restartRequired || methodChanged) ? (
              <span className="block text-po-text" role="status" data-testid="remote-tunnel-restart-warning">
                {switchWarning(running, methodChanged ? draft : tunnel, cloudOn, t)}{' '}
              </span>
            ) : null}
            {draft.kind === 'tailcat'
              ? t(
                  'remote.ui.takesEffectTheNextTimeRemoteAccessStarts',
                  'Takes effect the next time remote access starts.',
                )
              : t(
                  'remote.ui.takesEffectTheNextTimeRemoteAccessStartsInstall',
                  'Takes effect the next time remote access starts. Install',
                )}
            {draft.kind === 'tailcat' ? null : (
              <>
                {' '}
                <code className="font-mono">
                  {draft.kind === 'tailscale'
                    ? /* no-untranslated-jsx: ignore - Executable name. */ 'tailscale'
                    : /* no-untranslated-jsx: ignore - cloudflared is the executable name. */ 'cloudflared'}
                </code>{' '}
                {t('remote.ui.onThisMachineFirst', 'on this machine first.')}
              </>
            )}
          </SettingsNote>
        </SettingsActions>
      )}
    </SettingsSection>
  );
}
