import { useT } from '@agimon-ai/po-core/native';
import type { SettingsPanelProps } from '@agimon-ai/po-core/native';
import { View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import type {} from '../../../../types/unistyles.native';
import { BrowserProfilesView } from './BrowserProfilesView.native';
import { BrowserSettingsView } from './BrowserSettingsView.native';
import { useBrowseConfig } from './useBrowseConfig';
import { useBrowserProfiles } from './useBrowserProfiles';

export function BrowserSettingsPanel(props: SettingsPanelProps) {
  const t = useT();
  return (
    <View style={styles.root}>
      <BrowserSettingsView {...useBrowseConfig(t, props)} />
      <BrowserProfilesView {...useBrowserProfiles(t, props)} />
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({ root: { gap: theme.spacing(6) } }));
