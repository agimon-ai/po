import { applyTheme, builtinTheme } from '@agimon-ai/po-theme';
/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * looking for a bare `const meta`, so the export is not named at the point of
 * definition. Props come from po-core's tool fixture so a contract change
 * breaks this story at the type level.
 */
import { toolMessagePropsFixture } from '@agimon-ai/po-web-dashboard/testing';

import { LoadSkillToolMessage } from './LoadSkillToolMessage';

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

/* The card is collapsed until clicked and the renderer only screenshots, so open it from a mount ref. */
const openCard = (node: HTMLDivElement | null) =>
  node?.querySelector<HTMLButtonElement>('[data-testid="tool-expand"]')?.click();

const meta = {
  title: 'Skill/LoadSkillToolMessage',
  component: LoadSkillToolMessage,
  tags: ['style-system'],
};

export default meta;

function Cards() {
  return (
    <div className="flex flex-col gap-6 bg-po-bg p-6">
      <div className="flex flex-col gap-2">
        <span className="text-2xs text-po-dim uppercase tracking-widest">collapsed · the default</span>
        <LoadSkillToolMessage {...props({ args, result: text(SKILL) })} />
      </div>

      <div className="flex flex-col gap-2" ref={openCard}>
        <span className="text-2xs text-po-dim uppercase tracking-widest">running</span>
        <LoadSkillToolMessage {...props({ args, running: true })} />
      </div>

      <div className="flex flex-col gap-2" ref={openCard}>
        <span className="text-2xs text-po-dim uppercase tracking-widest">expanded · instructions read</span>
        <LoadSkillToolMessage {...props({ args, result: text(SKILL) })} />
      </div>

      <div className="flex flex-col gap-2" ref={openCard}>
        <span className="text-2xs text-po-dim uppercase tracking-widest">expanded · long skill, preview first</span>
        <LoadSkillToolMessage {...props({ args, result: text(LONG_SKILL) })} />
      </div>

      <div className="flex flex-col gap-2" ref={openCard}>
        <span className="text-2xs text-po-dim uppercase tracking-widest">failed · no such skill</span>
        <LoadSkillToolMessage
          {...props({
            args: { name: 'how-to-teleport' },
            result: text('No skill named how-to-teleport is available in this session.'),
            output: 'No skill named how-to-teleport is available in this session.',
            isError: true,
          })}
        />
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
