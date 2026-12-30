import { fontOf, PoNativeProvider } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * finding a bare `const meta`, so it is not named at the point of definition.
 * The states and fixtures mirror the web story, VoiceToolMessage.stories.tsx.
 */
import { toolMessagePropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import type { ReactNode } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import { VOICE_DESCRIBE_TOOL, VOICE_NARRATE_TOOL, VOICE_TRANSFER_TOOL, VOICE_USE_TOOL } from '../_lib/voiceToolRender';
import { VoiceToolMessage } from './VoiceToolMessage.native';

const props = (overrides: Parameters<typeof toolMessagePropsFixture>[0]) => toolMessagePropsFixture(overrides).props;

const CATALOG = {
  content: [],
  details: {
    catalogRevision: 7,
    tools: [
      {
        name: 'set_timer',
        label: 'Set a timer',
        enabled: true,
        description: 'Starts a countdown and announces it when it ends.',
        inputSchema: { type: 'object', properties: { minutes: { type: 'number' } }, required: ['minutes'] },
      },
      { name: 'play_music', label: 'Play music', enabled: false },
    ],
    conflicts: [{ name: 'set_timer', message: 'Two extensions register this name.' }],
    unknownNames: ['open_garage'],
  },
};

const BATCH = {
  content: [],
  details: {
    status: 'completed',
    results: [
      { name: 'set_timer', status: 'completed', result: { minutes: 10, endsAt: '14:42' } },
      { name: 'play_music', status: 'rejected', error: { message: 'The capability is disabled.' } },
    ],
    errors: [],
  },
};

/** What a local handoff returns: voiceServer's status() as JSON text. */
const STATUS = JSON.stringify({ state: 'active', mode: 'live', manual: 'idle', muted: true });
const HANDOFF = 'Voice handoff requested. The server switches agent routes without waiting for this turn.';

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
          <State caption="narrate · spoken, as a message">
            <VoiceToolMessage
              {...props({
                toolName: VOICE_NARRATE_TOOL,
                args: { text: 'The plan panel is open and the first three steps are done.' },
                result: { content: [], details: { outcome: 'completed' } },
              })}
            />
          </State>
          <State caption="narrate · playing">
            <VoiceToolMessage
              {...props({
                toolName: VOICE_NARRATE_TOOL,
                args: { text: 'Reading the reply aloud now.' },
                running: true,
              })}
            />
          </State>
          <State caption="describe_voice_tools · collapsed catalog">
            <VoiceToolMessage
              {...props({ toolName: VOICE_DESCRIBE_TOOL, args: { names: ['set_timer'] }, result: CATALOG })}
            />
          </State>
          <State caption="use_voice_tools · running" open>
            <VoiceToolMessage
              {...props({
                toolName: VOICE_USE_TOOL,
                args: { calls: [{ name: 'set_timer' }, { name: 'play_music' }] },
                running: true,
              })}
            />
          </State>
          <State caption="describe_voice_tools · expanded catalog" open>
            <VoiceToolMessage
              {...props({ toolName: VOICE_DESCRIBE_TOOL, args: { names: ['set_timer'] }, result: CATALOG })}
            />
          </State>
          <State caption="use_voice_tools · batch">
            <VoiceToolMessage
              {...props({
                toolName: VOICE_USE_TOOL,
                args: { calls: [{ name: 'set_timer' }, { name: 'play_music' }] },
                result: BATCH,
              })}
            />
          </State>
          <State caption="transfer_voice · local handoff, voice status">
            <VoiceToolMessage
              {...props({
                toolName: VOICE_TRANSFER_TOOL,
                args: { target: 2, revision: 'r14' },
                result: { content: [{ type: 'text', text: STATUS }], details: null },
                output: STATUS,
              })}
            />
          </State>
          <State caption="transfer_voice · global handoff requested">
            <VoiceToolMessage
              {...props({
                toolName: VOICE_TRANSFER_TOOL,
                args: { target: 3, revision: 'live-9' },
                result: { content: [{ type: 'text', text: HANDOFF }], details: null },
                output: HANDOFF,
              })}
            />
          </State>
          <State caption="describe_voice_tools · empty catalog">
            <VoiceToolMessage
              {...props({ toolName: VOICE_DESCRIBE_TOOL, args: {}, result: { content: [], details: { tools: [] } } })}
            />
          </State>
          <State caption="failed · broker down">
            <VoiceToolMessage
              {...props({
                toolName: VOICE_USE_TOOL,
                args: { calls: [{ name: 'set_timer' }] },
                result: {
                  content: [],
                  details: { error: { message: 'The voice broker is not running.', retryable: true } },
                },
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
  title: 'Native/Voice/VoiceToolMessage',
  component: VoiceToolMessage,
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
