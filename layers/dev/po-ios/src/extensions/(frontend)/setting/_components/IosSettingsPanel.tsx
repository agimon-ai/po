import { useT } from '@agimon-ai/po-core/web';
import type { SettingsPanelProps } from '@agimon-ai/po-core/web';
import { useStore } from '@tanstack/react-store';

import { settingsRuntime } from '../_lib/settingsRuntime';
import { useIosSettings } from '../_lib/useIosSettings';
import { IosSettingsView } from './IosSettingsView';

export function IosSettingsPanel(props: SettingsPanelProps) {
  const invoke = useStore(settingsRuntime.store, (state) => state);
  const t = useT();
  return <IosSettingsView {...useIosSettings(props, invoke, t)} />;
}
