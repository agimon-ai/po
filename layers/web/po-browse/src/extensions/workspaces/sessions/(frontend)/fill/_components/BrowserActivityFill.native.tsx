import { useT } from '@agimon-ai/po-core/native';
import type { WebPluginSlotProps } from '@agimon-ai/po-core/native';

import type { BrowseIdentityWire } from '../../../../../../types/webBrowseActivity';
import { BrowserActivitySection } from '../../_components/BrowserActivitySection.native';
import { browserLiveTab } from '../../_components/BrowserLivePanel.native';
import { closeBrowse, manageBrowse, useBrowseActivity } from '../../_lib/browseActivityStore.native';
import { wakeRequest } from '../../_lib/browseLive';
import { visibleIdentities } from '../../_lib/browseModel';
import { toIdentityView } from '../../_lib/browseView';

/** Opens the live tab for a clicked tab row; a row the hub no longer reports opens nothing. */
export function openLiveTab(
  identities: readonly BrowseIdentityWire[],
  identityId: string,
  tabId: string,
  openTransientTab: WebPluginSlotProps['openTransientTab'],
): void {
  const identity = identities.find((item) => item.id === identityId);
  const tab = identity?.tabs.find((item) => item.id === tabId);
  if (identity && tab) openTransientTab(browserLiveTab(identity, tab));
}

/** The '# browser' group's body: this session's identities, each tab opening the live view. */
export function BrowserActivityFill({ sessionId, openTransientTab }: WebPluginSlotProps) {
  const t = useT();
  const activity = useBrowseActivity(sessionId);
  const { identities } = activity;
  // An asleep browser has no live tabs to close; dismissing it is enough.
  const liveTabIds = (identityId: string) =>
    identities
      .find((identity) => identity.id === identityId && identity.state !== 'asleep')
      ?.tabs.map((tab) => tab.id) ?? [];

  return (
    <BrowserActivitySection
      identities={visibleIdentities(activity).map((identity) => toIdentityView(t, identity))}
      loading={sessionId !== null && !activity.loaded}
      error={activity.error}
      stale={activity.stale}
      busy={activity.busy}
      onOpenTab={(identityId, tabId) => openLiveTab(identities, identityId, tabId, openTransientTab)}
      onCloseTab={(_identityId, tabId) => sessionId && void closeBrowse(sessionId, { tabIds: [tabId] })}
      onCloseBrowser={(identityId) =>
        sessionId && void closeBrowse(sessionId, { tabIds: liveTabIds(identityId), identityIds: [identityId] })
      }
      onCloseAsleep={(identityIds) => sessionId && void closeBrowse(sessionId, { tabIds: [], identityIds })}
      onWakeBrowser={(identityId) => {
        const identity = identities.find((item) => item.id === identityId);
        if (sessionId && identity)
          void manageBrowse(sessionId, wakeRequest(identity), t('browse.ui.wakingUp', 'Waking up'));
      }}
      onDismissBrowser={(identityId) =>
        sessionId && void closeBrowse(sessionId, { tabIds: [], identityIds: [identityId] })
      }
    />
  );
}
