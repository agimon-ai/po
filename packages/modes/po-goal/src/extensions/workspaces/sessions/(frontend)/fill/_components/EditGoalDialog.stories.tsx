/*
 * Plain CSF objects: the style-system renderer parses this file statically and
 * mounts the exported `render`, so no Storybook runtime is imported and the
 * default export is a bare `const meta`.
 *
 * One open dialog only. DialogContent is a centred fixed portal behind a
 * scrim, so a second open instance would sit exactly on top of the first.
 */
import { EditGoalDialog } from './EditGoalDialog';

const noop = (): void => undefined;

const meta = {
  title: 'Goal/EditGoalDialog',
  component: EditGoalDialog,
  tags: ['style-system'],
};

export default meta;

export const Playground = {
  render: () => (
    <div className="flex flex-col gap-6 bg-po-bg p-6">
      <div className="flex flex-col gap-2">
        <span className="text-sm text-po-dim">Open, budgeted goal</span>
        <EditGoalDialog
          open
          objective="Polish the goal activity row and its dialogs: widen the edit dialog, add pause and resume to the menu, show the state as a coloured chip, and keep the web and native rows at parity."
          budgetHint="100k"
          onSubmit={noop}
          onCancel={noop}
        />
      </div>
    </div>
  ),
};

/** The Definition of Done textarea opened on the goal's three criteria, with its 3/12 counter and the command preview. */
export const DefinitionOfDone = {
  render: () => (
    <div className="flex flex-col gap-6 bg-po-bg p-6">
      <EditGoalDialog
        open
        objective="Ship the release with green CI and the new Activity checklist."
        budgetHint="100k"
        criteria={[
          { text: 'pnpm nx test @agimon-ai/po-goal passes' },
          { text: 'CI is green on the release branch' },
          { text: 'The Activity dock shows the checklist at 390 px phone width' },
        ]}
        onSubmit={noop}
        onCancel={noop}
      />
    </div>
  ),
};
