import { fontOf, PoNativeProvider } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * finding a bare `const meta`, so it is not named at the point of definition.
 * The states and fixtures mirror the web story, LoadSkillToolMessage.stories.tsx.
 */
import { toolMessagePropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import type { ReactNode } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import { LoadSkillToolMessage } from './LoadSkillToolMessage.native';

const SKILL = [
  '---',
  'name: codemode-how-to-task',
  'description: Track work as a task list with the tasks namespace.',
  '---',
  '',
  '# Use Task',
  '',
  'Po Task keeps a task graph on disk, outside the transcript. It survives compaction and holds dependencies.',
  '',
  '## Tracking work',
  '',
  '- Batch the whole plan in one `upsert`.',
  '- Keep one task `in_progress` for your own work.',
].join('\n');

/** Past the twelve-line preview, as a real skill is, so the card offers Show more. */
const LONG_SKILL = [
  SKILL,
  '- Mark a task completed the moment it lands.',
  '',
  '## Delegating',
  '',
  'Assign through `tasks.assign([...])` even for one task.',
  '',
  '```ts',
  "await tasks.assign([{ id: '3', agent: 'worker' }]);",
  '```',
  '',
  'Retry only the failures.',
].join('\n');

const text = (value: string) => ({ content: [{ type: 'text', text: value }], details: null });

const props = (overrides: Omit<Parameters<typeof toolMessagePropsFixture>[0], 'toolName'>) =>
  toolMessagePropsFixture({ toolName: 'load_skill', ...overrides }).props;

const args = { name: 'codemode-how-to-task' };

/* Opens the card from a mount ref so the screenshot shows the body (react-native-web renders the header as a DOM button). */
const openCard = (node: unknown) =>
  (node as { querySelector?: (selector: string) => { click(): void } | null } | null)
    ?.querySelector?.('[role="button"]')
    ?.click();

function State({ caption, open = false, children }: { caption: string; open?: boolean; children: ReactNode }) {
  return (
    <View style={styles.state} {...(open ? { ref: openCard } : {})}>
      <Text style={styles.caption}>{caption}</Text>
      {children}
    </View>
  );
}

/* The theme is global to the runtime, so every export sets its own: the dark one too. */
function Cards({ scheme }: { scheme: 'dark' | 'light' }) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  return (
    <PoNativeProvider>
      <View style={styles.phone}>
        <View style={styles.cards}>
          <State caption="collapsed · the default">
            <LoadSkillToolMessage {...props({ args, result: text(SKILL) })} />
          </State>
          <State caption="running" open>
            <LoadSkillToolMessage {...props({ args, running: true })} />
          </State>
          <State caption="expanded · instructions read" open>
            <LoadSkillToolMessage {...props({ args, result: text(SKILL) })} />
          </State>
          <State caption="expanded · long skill, preview first" open>
            <LoadSkillToolMessage {...props({ args, result: text(LONG_SKILL) })} />
          </State>
          <State caption="failed · no such skill" open>
            <LoadSkillToolMessage
              {...props({
                args: { name: 'how-to-teleport' },
                result: text('No skill named how-to-teleport is available in this session.'),
                output: 'No skill named how-to-teleport is available in this session.',
                isError: true,
              })}
            />
          </State>
        </View>
      </View>
    </PoNativeProvider>
  );
}

const meta = {
  title: 'Native/Skill/LoadSkillToolMessage',
  component: LoadSkillToolMessage,
  tags: ['style-system', 'native'],
};
export default meta;
export const Playground = { render: () => <Cards scheme="dark" /> };
export const PlaygroundLight = { render: () => <Cards scheme="light" /> };

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  phone: { width: 402, backgroundColor: theme.colors.bg },
  cards: { gap: theme.spacing(6), padding: theme.spacing(4) },
  state: { gap: theme.spacing(2) },
  caption: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize['2xs'],
    textTransform: 'uppercase',
    color: theme.colors.dim,
  },
}));
