import { applyTheme, builtinTheme } from '@agimon-ai/po-theme';
/*
 * Plain CSF objects; the style-system renderer parses these files statically
 * and mounts the exported `render`, so no Storybook runtime is imported and the
 * default export is a bare `const meta`. The props come from the contracts
 * package's own testing fixture rather than a hand-rolled stub, so a change to
 * the slot contract breaks this story at the type level.
 */
import { toolMessagePropsFixture } from '@agimon-ai/po-web-dashboard/testing';

import { IntercomToolMessage } from './IntercomToolMessage';

const props = (overrides: Omit<Parameters<typeof toolMessagePropsFixture>[0], 'toolName'>) =>
  toolMessagePropsFixture({ toolName: 'intercom', ...overrides }).props;

const resultOf = (text: string, details: unknown) => ({ content: [{ type: 'text', text }], details });

const DELIVERED = 'sent to reviewer';
const ANSWER = ['reviewer answered:', '', 'the launch dialog reads well; the model picker needs a default'].join('\n');

const MEMBERS = [
  'Active members:',
  '- main (this session)',
  '- reviewer: reviewing the launch dialog',
  '- tester: running the affected suites',
  '- writer: drafting the release notes',
].join('\n');
const MEMBERS_DETAILS = {
  members: [
    { name: 'main', role: 'main' },
    { name: 'reviewer', role: 'subagent', agent: 'po-reviewer', task: { subject: 'reviewing the launch dialog' } },
    { name: 'tester', role: 'subagent', agent: 'po-tester', inline: true },
    { name: 'writer', role: 'subagent', task: { subject: 'drafting the release notes' } },
  ],
};
const PENDING = '- ask-7: from main. Reply with intercom({ action: "reply", requestId: "ask-7", message: "..." }).';

const meta = {
  title: 'Team/IntercomToolMessage',
  component: IntercomToolMessage,
  tags: ['style-system'],
};

export default meta;

function Cards() {
  return (
    <div className="flex w-screen flex-col gap-6 bg-po-bg p-6">
      <div className="flex flex-col gap-2">
        <span className="text-2xs text-po-dim uppercase tracking-widest">members · structured rows</span>
        <IntercomToolMessage
          {...props({ args: { action: 'members' }, result: resultOf(MEMBERS, MEMBERS_DETAILS), output: MEMBERS })}
        />
      </div>

      <div className="flex flex-col gap-2">
        <span className="text-2xs text-po-dim uppercase tracking-widest">pending · an ask to answer</span>
        <IntercomToolMessage
          {...props({
            args: { action: 'pending' },
            result: resultOf(PENDING, { pending: [{ id: 'ask-7', from: 'main' }] }),
            output: PENDING,
          })}
        />
      </div>

      <div className="flex flex-col gap-2">
        <span className="text-2xs text-po-dim uppercase tracking-widest">send · delivered</span>
        <IntercomToolMessage
          {...props({
            args: { action: 'send', to: 'reviewer', message: 'the diff is ready for a look' },
            result: resultOf(DELIVERED, { delivered: true, to: 'reviewer', sender: 'main' }),
            output: DELIVERED,
          })}
        />
      </div>

      <div className="flex flex-col gap-2">
        <span className="text-2xs text-po-dim uppercase tracking-widest">send · queued, delivery unconfirmed</span>
        <IntercomToolMessage
          {...props({
            args: { action: 'send', to: 'reviewer', message: 'the diff is ready for a look' },
            result: resultOf('queued for reviewer', { state: 'queued', to: 'reviewer', sender: 'main' }),
            output: 'queued for reviewer',
          })}
        />
      </div>

      <div className="flex flex-col gap-2">
        <span className="text-2xs text-po-dim uppercase tracking-widest">ask · answered</span>
        <IntercomToolMessage
          {...props({
            args: { action: 'ask', to: 'reviewer', message: 'does the launch dialog need a model default?' },
            result: resultOf(ANSWER, { reply: 'the model picker needs a default', from: 'reviewer', sender: 'main' }),
            output: ANSWER,
          })}
        />
      </div>

      <div className="flex flex-col gap-2">
        <span className="text-2xs text-po-dim uppercase tracking-widest">reply · confirms its request</span>
        <IntercomToolMessage
          {...props({
            args: { action: 'reply', requestId: 'req-42', message: 'yes, ship it' },
            result: resultOf('replied to main', { requestId: 'req-42', to: 'main', sender: 'reviewer' }),
            output: 'replied to main',
          })}
        />
      </div>

      <div className="flex flex-col gap-2">
        <span className="text-2xs text-po-dim uppercase tracking-widest">send · an older result, no sender named</span>
        <IntercomToolMessage
          {...props({
            args: { action: 'send', to: 'tester', message: 'rerun the affected suites after the rebase' },
            result: resultOf('sent to tester', { delivered: true, to: 'tester' }),
            output: 'sent to tester',
          })}
        />
      </div>

      <div className="flex flex-col gap-2">
        <span className="text-2xs text-po-dim uppercase tracking-widest">ask · waiting for the reply</span>
        <IntercomToolMessage
          {...props({
            args: { action: 'ask', to: 'reviewer', message: 'does the launch dialog need a model default?' },
            running: true,
          })}
        />
      </div>

      <div className="flex flex-col gap-2">
        <span className="text-2xs text-po-dim uppercase tracking-widest">failed · long error (expandable)</span>
        <IntercomToolMessage
          {...props({
            args: { action: 'send', to: 'ghost', message: 'anyone there?' },
            result: resultOf('no member named ghost is active', null),
            output: Array.from({ length: 15 }, (_, index) => `error line ${index + 1}: member ghost is inactive`).join(
              '\n',
            ),
            isError: true,
          })}
        />
      </div>
    </div>
  );
}

export const Playground = { tags: ['style-system'], render: () => <Cards /> };

/* The po-plugin preset pins light, so the dark scheme is applied to a wrapper the way the approval dock story does. */
export const Dark = {
  tags: ['style-system'],
  render: () => (
    <div ref={(node) => (node ? applyTheme(builtinTheme('po-nord-dark')!, node) : undefined)}>
      <Cards />
    </div>
  ),
};
