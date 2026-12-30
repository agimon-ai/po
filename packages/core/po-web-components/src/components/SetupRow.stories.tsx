/*
 * Plain CSF objects; see Badge.stories.tsx for why Storybook's types are not imported.
 */
import { Button } from './Button';
import { SetupRow } from './SetupRow';
import { StatusBadge } from './StatusBadge';

const meta = {
  title: 'Components/SetupRow',
  component: SetupRow,
  tags: ['style-system'],
};
export default meta;

export const Playground = {
  render: () => (
    <div className="flex max-w-xl flex-col gap-3 bg-po-panel p-6">
      <SetupRow
        title="ChatGPT sign-in for Po features"
        description="Opens ChatGPT in a new tab. Nothing is shared until you agree there."
      >
        <Button variant="primary">Sign in with ChatGPT</Button>
      </SetupRow>
      <SetupRow title="Web search" description="Uses the same sign-in.">
        <StatusBadge tone="ok">Ready</StatusBadge>
      </SetupRow>
      <SetupRow eyebrow="Try it" title={'"Draw a calm bamboo forest at dawn"'}>
        <Button>Start a session with this</Button>
      </SetupRow>
    </div>
  ),
};
