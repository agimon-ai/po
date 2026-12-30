import { PoNativeProvider } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * finding a bare `const meta`. The props come from the contracts package's own
 * testing fixture, so a change to the slot contract breaks this story.
 */
import { slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { ScrollView } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { backgroundScripts } from '../../_lib/backgroundScriptsStore.native';
import { BackgroundScriptsSection } from './BackgroundScriptsSection.native';

/** Its own session id, so this story cannot disturb another's store. */
const SESSION_ID = 'background-scripts-native';
const MINUTE_MS = 60_000;

// The dock renders whatever the channel last reported, so the story seeds the store that channel writes into.
backgroundScripts.update(SESSION_ID, () => ({
  scripts: [
    {
      id: 'bg-1',
      // A leading comment names the row, as it names the script's exec card.
      label: '// Crawl the docs site\nconst pages = await browse.crawl({ start: "https://docs.po.dev" })',
      startedAt: new Date(Date.now() - 4 * MINUTE_MS).toISOString(),
      status: 'running',
    },
    {
      id: 'bg-2',
      label: 'for (const file of files) await lint.check({ files: [file] })',
      startedAt: new Date(Date.now() - 22 * MINUTE_MS).toISOString(),
      status: 'running',
    },
    {
      id: 'bg-3',
      label: 'await sleep(60_000); return runner.list()',
      startedAt: new Date(Date.now() - 9 * MINUTE_MS).toISOString(),
      status: 'reporting',
    },
  ],
  stopRequested: ['bg-2'],
}));

const meta = {
  title: 'Codemode/BackgroundScriptsSection (native)',
  component: BackgroundScriptsSection,
  tags: ['style-system', 'mockup', 'native'],
};

export default meta;

/** Two running, one stop asked for, one wrapping up. */
export const Playground = {
  render: () => (
    <PoNativeProvider>
      <ScrollView style={styles.screen} contentContainerStyle={styles.stack}>
        <BackgroundScriptsSection {...slotPropsFixture({ sessionId: SESSION_ID }).props} />
      </ScrollView>
    </PoNativeProvider>
  ),
};

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  screen: { flex: 1, backgroundColor: theme.colors.bg },
  stack: { padding: theme.spacing(4) },
}));
