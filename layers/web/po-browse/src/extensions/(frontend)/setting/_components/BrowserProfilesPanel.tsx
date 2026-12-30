import { useT } from '@agimon-ai/po-core/web';
import type { SettingsPanelProps } from '@agimon-ai/po-core/web';

import { BrowserProfilesView } from './BrowserProfilesView';
import { useBrowserProfiles } from './useBrowserProfiles';

/** The connected page: lists through the host transport, deletes behind a passkey step-up. */
export function BrowserProfilesPanel(props: SettingsPanelProps) {
  const t = useT();
  return <BrowserProfilesView {...useBrowserProfiles(t, props)} />;
}
