import { PoNativeProvider } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import { helpCatalogFixture, helpLongContentFixture } from './helpGuidesFixtures';
import { HelpGuidesPanel } from './HelpGuidesPanel.native';

type TargetProps = {
  scheme?: 'light' | 'dark';
  state?: 'default' | 'expanded' | 'matching' | 'no-results' | 'empty' | 'long';
};

function Target({ scheme = 'light', state = 'default' }: TargetProps) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  return (
    <PoNativeProvider>
      <View style={styles.phone}>
        <HelpGuidesPanel
          fills={state === 'empty' ? [] : state === 'long' ? helpLongContentFixture : helpCatalogFixture}
          initialQuery={state === 'matching' ? 'token budget' : state === 'no-results' ? 'unicorn' : ''}
          initialExpanded={
            state === 'expanded'
              ? ['help', 'Help', 'about']
              : state === 'long'
                ? ['example', 'Long', 'long']
                : undefined
          }
        />
      </View>
    </PoNativeProvider>
  );
}

const meta = { title: 'Native/Help/HelpGuidesPanel', tags: ['style-system', 'mockup', 'native'] };
export default meta;
export const Playground = { render: () => <Target /> };
export const PlaygroundDark = { render: () => <Target scheme="dark" /> };
export const Expanded = { render: () => <Target state="expanded" /> };
export const ExpandedDark = { render: () => <Target scheme="dark" state="expanded" /> };
export const MatchingSearch = { render: () => <Target state="matching" /> };
export const MatchingSearchDark = { render: () => <Target scheme="dark" state="matching" /> };
export const NoResults = { render: () => <Target state="no-results" /> };
export const NoResultsDark = { render: () => <Target scheme="dark" state="no-results" /> };
export const EmptyCatalog = { render: () => <Target state="empty" /> };
export const EmptyCatalogDark = { render: () => <Target scheme="dark" state="empty" /> };
export const LongContent = { render: () => <Target state="long" /> };
export const LongContentDark = { render: () => <Target scheme="dark" state="long" /> };

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  phone: { width: 402, height: 700, backgroundColor: theme.colors.rail },
}));
