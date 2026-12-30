import { applyTheme, builtinTheme } from '@agimon-ai/po-theme';
/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * looking for a bare `const meta`, so the export is not named at the point of
 * definition. Props come from po-core's tool fixture so a contract change
 * breaks this story at the type level.
 */
import { toolMessagePropsFixture } from '@agimon-ai/po-web-dashboard/testing';

import { SearchSkillsToolMessage } from './SearchSkillsToolMessage';

const MATCHES = JSON.stringify([
  { name: 'codemode-how-to-task', description: 'Track work as a task list with the tasks namespace.' },
  { name: 'codemode-how-to-team', description: 'See which team members and subagent runs this session has.' },
  { name: 'help-how-to-workflow', description: 'Discover, launch and recover YAML workflows.' },
]);

const text = (value: string) => ({ content: [{ type: 'text', text: value }], details: null });

const props = (overrides: Omit<Parameters<typeof toolMessagePropsFixture>[0], 'toolName'>) =>
  toolMessagePropsFixture({ toolName: 'search_skills', ...overrides }).props;

/* The card is collapsed until clicked and the renderer only screenshots, so open it from a mount ref. */
const openCard = (node: HTMLDivElement | null) =>
  node?.querySelector<HTMLButtonElement>('[data-testid="tool-expand"]')?.click();

const meta = {
  title: 'Skill/SearchSkillsToolMessage',
  component: SearchSkillsToolMessage,
  tags: ['style-system'],
};

export default meta;

function Cards() {
  return (
    <div className="flex flex-col gap-6 bg-po-bg p-6">
      <div className="flex flex-col gap-2">
        <span className="text-2xs text-po-dim uppercase tracking-widest">collapsed · the default</span>
        <SearchSkillsToolMessage {...props({ args: { query: 'task' }, result: text(MATCHES) })} />
      </div>

      <div className="flex flex-col gap-2" ref={openCard}>
        <span className="text-2xs text-po-dim uppercase tracking-widest">running</span>
        <SearchSkillsToolMessage {...props({ args: { query: 'task' }, running: true })} />
      </div>

      <div className="flex flex-col gap-2" ref={openCard}>
        <span className="text-2xs text-po-dim uppercase tracking-widest">expanded · matches</span>
        <SearchSkillsToolMessage {...props({ args: { query: 'task' }, result: text(MATCHES) })} />
      </div>

      <div className="flex flex-col gap-2" ref={openCard}>
        <span className="text-2xs text-po-dim uppercase tracking-widest">expanded · no query, nothing found</span>
        <SearchSkillsToolMessage {...props({ args: {}, result: text('[]') })} />
      </div>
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
