import { bindSessionApiWorkspace } from '@agimon-ai/po-core/web';
/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * looking for a bare `const meta`. The props come from the contracts package's
 * own testing fixture, so a change to the slot contract breaks this story at
 * the type level instead of silently drifting.
 */
import { slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';

import { backgroundScripts } from '../../_lib/backgroundScriptsStore';
import { BackgroundScriptsSection } from './BackgroundScriptsSection';

/** Its own session id, so a story that seeds this store cannot disturb another's. */
const SESSION_ID = 'background-scripts';
const IDLE_SESSION_ID = 'background-scripts-idle';
const MINUTE_MS = 60_000;

// The dock renders whatever the channel last reported, so the story seeds the store that channel writes into.
backgroundScripts.update(SESSION_ID, () => ({
  scripts: [
    {
      id: 'bg-1',
      // A leading comment names the row, as it names the script's exec card.
      label: '// Crawl the docs site\nconst pages = await browse.crawl({ start: "https://docs.po.dev" })',
      // Relative, so the uptime the row prints stays a plausible few minutes.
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

const props = (sessionId: string) => slotPropsFixture({ sessionId }).props;

// Each preview runs in an isolated document without the cockpit's workspace registry.
bindSessionApiWorkspace(() => 'story-workspace');

const meta = {
  title: 'Codemode/BackgroundScriptsSection',
  component: BackgroundScriptsSection,
  tags: ['style-system'],
};

export default meta;

export const Playground = {
  render: () => (
    <div className="flex flex-col gap-6 bg-po-bg p-6">
      <div className="flex flex-col gap-2">
        <span className="text-2xs text-po-dim uppercase tracking-widest">
          two running, one stop asked for, one finishing · at the dock's width
        </span>
        <div className="w-72 rounded-md border border-po-border bg-po-panel p-2">
          <BackgroundScriptsSection {...props(SESSION_ID)} />
        </div>
      </div>

      <div className="flex flex-col gap-2">
        <span className="text-2xs text-po-dim uppercase tracking-widest">none running: renders nothing</span>
        <div className="w-72 rounded-md border border-po-border bg-po-panel p-2">
          <BackgroundScriptsSection {...props(IDLE_SESSION_ID)} />
        </div>
      </div>
    </div>
  ),
};
