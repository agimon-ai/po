/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * looking for a bare `const meta`. Props come from the contracts fixture so a
 * slot contract change breaks this story at the type level.
 */
import { toolMessagePropsFixture } from '@agimon-ai/po-web-dashboard/testing';

import { ArtifactMoveToolMessage } from './ArtifactMoveToolMessage';

const props = (overrides: Omit<Parameters<typeof toolMessagePropsFixture>[0], 'toolName'>) => ({
  ...toolMessagePropsFixture({
    toolName: 'artifacts_move_to_space',
    args: { path: 'out/report.md', space: 'team' },
    ...overrides,
  }).props,
  openPage: () => {},
});

// The renderer only screenshots, so the body is opened from a mount ref.
const openCard = (node: HTMLDivElement | null) =>
  node?.querySelector<HTMLButtonElement>('[data-testid="tool-expand"]')?.click();

const meta = {
  title: 'Artifact/ArtifactMoveToolMessage',
  component: ArtifactMoveToolMessage,
  tags: ['style-system'],
};

export default meta;

export const Playground = {
  render: () => (
    <div className="flex flex-col gap-6 bg-po-bg p-6">
      <div className="flex flex-col gap-2" ref={openCard}>
        <span className="text-2xs text-po-dim uppercase tracking-widest">running</span>
        <ArtifactMoveToolMessage {...props({ running: true })} />
      </div>
      <div className="flex flex-col gap-2" ref={openCard}>
        <span className="text-2xs text-po-dim uppercase tracking-widest">moved</span>
        <ArtifactMoveToolMessage
          {...props({ result: { content: [], details: { path: 'out/report.md', reference: 'space:team/report.md' } } })}
        />
      </div>
      <div className="flex flex-col gap-2" ref={openCard}>
        <span className="text-2xs text-po-dim uppercase tracking-widest">moved · session copy kept</span>
        <ArtifactMoveToolMessage
          {...props({
            result: {
              content: [],
              details: { path: 'out/report.md', reference: 'space:team/report.md', partial: 'kept' },
            },
          })}
        />
      </div>
      <div className="flex flex-col gap-2" ref={openCard}>
        <span className="text-2xs text-po-dim uppercase tracking-widest">failed</span>
        <ArtifactMoveToolMessage {...props({ isError: true, result: { content: [], details: null } })} />
      </div>
      <div className="flex flex-col gap-2" ref={openCard}>
        <span className="text-2xs text-po-dim uppercase tracking-widest">older result · no details</span>
        <ArtifactMoveToolMessage
          {...props({ result: { content: [{ type: 'text', text: 'Moved to space:team/report.md' }], details: null } })}
        />
      </div>
    </div>
  ),
};
