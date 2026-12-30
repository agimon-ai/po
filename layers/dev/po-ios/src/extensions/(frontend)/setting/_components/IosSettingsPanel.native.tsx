import { useT } from '@agimon-ai/po-core/native';
import type { SettingsPanelProps } from '@agimon-ai/po-core/native';
import { useCallback, useSyncExternalStore } from 'react';

import { settingsRuntime } from '../_lib/settingsRuntime.native';
import { useIosSettings } from '../_lib/useIosSettings';
import { IosSettingsView } from './IosSettingsView.native';

export function IosSettingsPanel(props: SettingsPanelProps) {
  const subscribe = useCallback((listener: () => void) => {
    const subscription = settingsRuntime.store.subscribe(listener);
    return () => subscription.unsubscribe();
  }, []);
  const snapshot = () => settingsRuntime.store.state;
  const invoke = useSyncExternalStore(subscribe, snapshot, snapshot);
  const t = useT();
  return <IosSettingsView {...useIosSettings(props, invoke, t)} />;
}
