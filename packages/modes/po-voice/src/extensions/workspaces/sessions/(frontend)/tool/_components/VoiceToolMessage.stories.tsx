import { applyTheme, builtinTheme } from '@agimon-ai/po-theme';
/*
 * Plain CSF objects: the style-system renderer parses this file statically and
 * mounts the exported `render`, so no Storybook runtime is imported and the
 * default export is a bare `const meta`.
 */
import { toolMessagePropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import type { ReactNode } from 'react';

import { VOICE_DESCRIBE_TOOL, VOICE_NARRATE_TOOL, VOICE_TRANSFER_TOOL, VOICE_USE_TOOL } from '../_lib/voiceToolRender';
import { VoiceToolMessage } from './VoiceToolMessage';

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
/** A handoff whose voice server is still starting and reported a microphone problem. */
const STARTING = JSON.stringify({
  state: 'starting',
  mode: 'legacy',
  muted: false,
  error: 'No microphone is available on this machine.',
});
/** A JSON record of no known shape, laid out as fields rather than printed. */
const OTHER = JSON.stringify({ accepted: true, target: 'session-2', queued: [{}, {}], route: { live: true } });
const HANDOFF = 'Voice handoff requested. The server switches agent routes without waiting for this turn.';
const text = (value: string) => ({ content: [{ type: 'text', text: value }], details: null });

/* The card is collapsed until clicked and the renderer only screenshots, so open it from a mount ref. */
const openCard = (node: HTMLDivElement | null) =>
  node?.querySelector<HTMLButtonElement>('[data-testid="tool-expand"]')?.click();

function State({ caption, open = false, children }: { caption: string; open?: boolean; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-2" {...(open ? { ref: openCard } : {})}>
      <span className="text-2xs text-po-dim uppercase tracking-widest">{caption}</span>
      {children}
    </div>
  );
}

const meta = {
  title: 'Voice/VoiceToolMessage',
  component: VoiceToolMessage,
  tags: ['style-system'],
};

export default meta;

function Cards() {
  return (
    <div className="flex flex-col gap-6 bg-po-bg p-6">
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
          {...props({ toolName: VOICE_NARRATE_TOOL, args: { text: 'Reading the reply aloud now.' }, running: true })}
        />
      </State>
      <State caption="describe_voice_tools · collapsed catalog">
        <VoiceToolMessage
          {...props({ toolName: VOICE_DESCRIBE_TOOL, args: { names: ['set_timer'] }, result: CATALOG })}
        />
      </State>
      <State caption="use_voice_tools · running">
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
            result: text(STATUS),
            output: STATUS,
          })}
        />
      </State>
      <State caption="transfer_voice · voice starting, with an error">
        <VoiceToolMessage
          {...props({
            toolName: VOICE_TRANSFER_TOOL,
            args: { target: 2, revision: 'r15' },
            result: text(STARTING),
            output: STARTING,
          })}
        />
      </State>
      <State caption="transfer_voice · global handoff requested">
        <VoiceToolMessage
          {...props({
            toolName: VOICE_TRANSFER_TOOL,
            args: { target: 3, revision: 'live-9' },
            result: text(HANDOFF),
            output: HANDOFF,
          })}
        />
      </State>
      <State caption="transfer_voice · other JSON, as fields">
        <VoiceToolMessage
          {...props({ toolName: VOICE_TRANSFER_TOOL, args: { target: 2 }, result: text(OTHER), output: OTHER })}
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
    </div>
  );
}

export const Playground = { render: () => <Cards /> };

/* The po-plugin preset pins light, so the dark scheme is applied to a wrapper the way the approval dock story does. */
export const Dark = {
  render: () => (
    <div ref={(node) => (node ? applyTheme(builtinTheme('po-nord-dark')!, node) : undefined)}>
      <Cards />
    </div>
  ),
};
