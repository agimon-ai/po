import { t } from '@agimon-ai/po-core/native';
import {
  BoxIcon,
  BranchIcon,
  GlobeIcon,
  ImageIcon,
  MessageIcon,
  MonitorIcon,
  PaletteIcon,
  SearchIcon,
  TaskIcon,
  UsersIcon,
} from '@agimon-ai/po-native-components';
import type { PluginEntry, PluginIconKey } from '@agimon-ai/po-web-dashboard/types';
import { View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

/*
 * What the phone's catalog and plugin screens draw: the web's own plugin types
 * (po-web-dashboard src/types/plugins.ts), so one host answer feeds both clients.
 */
export type {
  PluginEntry,
  PluginIconKey,
  PluginInstall,
  PluginScope,
  PluginSetup,
  PluginSource,
  PresetSummary,
} from '@agimon-ai/po-web-dashboard/types';

// ponytail: the native kit has no calendar, puzzle or phone glyph yet; these stand in until Phase 6 adds them.
const ICONS: Readonly<Record<PluginIconKey, typeof ImageIcon>> = {
  image: ImageIcon,
  calendar: TaskIcon,
  users: UsersIcon,
  globe: GlobeIcon,
  search: SearchIcon,
  branch: BranchIcon,
  palette: PaletteIcon,
  task: TaskIcon,
  message: MessageIcon,
  puzzle: BoxIcon,
  smartphone: MonitorIcon,
};

/** The plugin's icon on a quiet tile; the name beside it carries the meaning. */
export function PluginTile({ icon, large = false }: { icon: PluginIconKey; large?: boolean }) {
  const Icon = ICONS[icon];
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={[styles.tile, large && styles.large]}
    >
      <Icon size={large ? 24 : 18} color="green" />
    </View>
  );
}

/** "In coding, design", "On everywhere" or "Off" for a Codex or Claude Code plugin. */
export function domainLabel(plugin: PluginEntry): string {
  if (plugin.domains === 'everywhere') return t('native.plugins.domain.everywhere', 'On everywhere');
  return plugin.domains?.length
    ? t('native.plugins.domain.in', 'In {domains}', { domains: plugin.domains.join(', ') })
    : t('native.plugins.domain.off', 'Off');
}

const styles = StyleSheet.create((theme) => ({
  tile: {
    width: 36,
    height: 36,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: theme.borderRadius.md,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: theme.colors['border-soft'],
    backgroundColor: theme.colors.deep,
  },
  large: { width: 52, height: 52 },
}));
