import { PoNativeProvider } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * finding a bare `const meta`. The fixtures mirror the web story's.
 */
import { toolMessagePropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { ScrollView } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { backgroundScripts } from '../../_lib/backgroundScriptsStore.native';
import { ExecCancelToolCard } from './ExecCancelToolCard.native';

// The card names the script from the dock's store, so the story seeds it under its own session.
const SESSION_ID = 'exec-cancel-native-stories';
const KNOWN = 'bg-crawl';
const UNKNOWN = 'a1b2c3d4-0000-4000-8000-123456789abc';
backgroundScripts.update(SESSION_ID, () => ({
  scripts: [
    {
      id: KNOWN,
      label: '// Crawl the docs site\nawait browse.crawl()',
      startedAt: new Date().toISOString(),
      status: 'running',
    },
  ],
  stopRequested: [KNOWN],
}));

const props = (overrides: Omit<Parameters<typeof toolMessagePropsFixture>[0], 'toolName' | 'sessionId'>) =>
  toolMessagePropsFixture({ toolName: 'exec_cancel', sessionId: SESSION_ID, ...overrides }).props;

const answer = (id: string, status: string) => ({
  content: [{ type: 'text', text: JSON.stringify({ id, status }) }],
  details: null,
});

const meta = {
  title: 'Codemode/ExecCancelToolCard (native)',
  component: ExecCancelToolCard,
  tags: ['style-system', 'mockup', 'native'],
};

export default meta;

/** Each place a stop can land: asked, already over, refused, and still in flight. */
export const Playground = {
  render: () => (
    <PoNativeProvider>
      <ScrollView style={styles.screen} contentContainerStyle={styles.stack}>
        <ExecCancelToolCard
          {...props({ args: { id: KNOWN, reason: 'Wrong site' }, result: answer(KNOWN, 'stopping') })}
        />
        <ExecCancelToolCard {...props({ args: { id: UNKNOWN }, result: answer(UNKNOWN, 'finished') })} />
        <ExecCancelToolCard
          {...props({
            args: { id: UNKNOWN },
            isError: true,
            result: { content: [{ type: 'text', text: 'Background exec belongs to another session.' }], details: null },
          })}
        />
        <ExecCancelToolCard {...props({ args: { id: KNOWN }, running: true })} />
      </ScrollView>
    </PoNativeProvider>
  ),
};

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  screen: { flex: 1, backgroundColor: theme.colors.bg },
  stack: { gap: theme.spacing(4), padding: theme.spacing(4) },
}));
