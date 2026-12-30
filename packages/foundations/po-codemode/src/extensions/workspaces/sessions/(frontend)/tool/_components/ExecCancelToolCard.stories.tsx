import { toolMessagePropsFixture } from '@agimon-ai/po-web-dashboard/testing';

import { backgroundScripts } from '../../_lib/backgroundScriptsStore';
import { ExecCancelToolCard } from './ExecCancelToolCard';

// The card names the script from the dock's store, so the story seeds it under its own session.
const SESSION_ID = 'exec-cancel-stories';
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

const meta = { title: 'Codemode/ExecCancelToolCard', component: ExecCancelToolCard, tags: ['style-system'] };
export default meta;

/** Each place a stop can land: asked, already over, refused, and still in flight. */
export const Playground = {
  render: () => (
    <div className="flex w-[640px] flex-col gap-4 bg-po-bg p-6">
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
    </div>
  ),
};
