import { useT } from '@agimon-ai/po-core/web';
import type { SettingsPanelProps } from '@agimon-ai/po-core/web';
import { EmptyState, LoadingState } from '@agimon-ai/po-web-components';
import { useCallback, useEffect, useState } from 'react';

import { BROWSE_REMOTE_ROUTE } from '../../../../constants/poBrowse';
import type { RemoteBrowserStatus } from '../../../../types/remoteBrowser';
import { BrowserProfilesPanel } from './BrowserProfilesPanel';
import { BrowserSettingsView } from './BrowserSettingsView';
import { RemoteBrowserSettingsView } from './RemoteBrowserSettingsView';
import { useBrowseConfig } from './useBrowseConfig';

/** The local Browser page: global browser choices saved on change, then the profiles list. */
function LocalBrowserSettings(props: SettingsPanelProps) {
  const t = useT();
  return <BrowserSettingsView {...useBrowseConfig(t, props)} profiles={<BrowserProfilesPanel {...props} />} />;
}

type Remote =
  | { kind: 'checking' }
  | { kind: 'failed' }
  | { kind: 'local' }
  | { kind: 'remote'; status?: RemoteBrowserStatus; error?: string };

/**
 * The connected Browser page. A host that runs the browser for the account (Po Cloud) answers its status, and the
 * page shows today's use instead of engine and profile choices that do not apply there. Any other host answers 404.
 */
export function BrowserSettingsPanel(props: SettingsPanelProps) {
  const t = useT();
  const { request } = props;
  const [remote, setRemote] = useState<Remote>({ kind: 'checking' });
  const load = useCallback(async () => {
    setRemote((current) => (current.kind === 'failed' ? { kind: 'checking' } : current));
    try {
      const response = await request(BROWSE_REMOTE_ROUTE);
      if (response.status === 404) setRemote({ kind: 'local' });
      else if (!response.ok)
        setRemote({
          kind: 'remote',
          error: t('browse.ui.poCouldNotReadTodaySBrowserUse', "Po could not read today's browser use."),
        });
      else setRemote({ kind: 'remote', status: (await response.json()) as RemoteBrowserStatus });
    } catch {
      // An unanswered check says nothing about which page applies, so neither is guessed.
      setRemote((current) =>
        current.kind === 'remote'
          ? {
              ...current,
              error: t('browse.ui.poCouldNotReadTodaySBrowserUse', "Po could not read today's browser use."),
            }
          : current.kind === 'local'
            ? current
            : { kind: 'failed' },
      );
    }
  }, [request]);
  useEffect(() => {
    void load();
  }, [load]);
  if (remote.kind === 'local') return <LocalBrowserSettings {...props} />;
  // Until the host answers, neither page is known to be the right one.
  if (remote.kind === 'checking')
    return <LoadingState size="compact" label={t('browse.ui.loadingBrowserSettings', 'Loading browser settings')} />;
  if (remote.kind === 'failed')
    return (
      <EmptyState
        size="compact"
        tone="error"
        title={t('browse.ui.poCouldNotReachYourBrowserSettings', 'Po could not reach your browser settings')}
        description={t(
          'browse.ui.theRequestDidNotReachPoOnYourComputer',
          'The request did not reach Po on your computer.',
        )}
        secondaryAction={{ label: t('browse.ui.tryAgain', 'Try again'), onAction: () => void load() }}
      />
    );
  return <RemoteBrowserSettingsView status={remote.status} error={remote.error} onRetry={() => void load()} />;
}
