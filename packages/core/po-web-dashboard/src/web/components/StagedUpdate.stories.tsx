import { Button, GearIcon } from '@agimon-ai/po-web-components';
import type { ComponentProps } from 'react';

import { StagedUpdate, type StagedUpdatePhase } from './StagedUpdate.tsx';
import { StagedUpdateIcon } from './StagedUpdateIcon.tsx';
import { StoryFrame, storyTheme } from './Story.fixture.tsx';

const APPLY_MS = 2500;
const STATES: readonly [StagedUpdatePhase, string][] = [
  ['ready', 'Waiting for a click'],
  ['applying', 'Syncing and reloading Po'],
  ['reloading', 'Done, page is about to reload'],
  ['failed', 'Failed, click to try again'],
];

/** The foot of a rail, where the update sits beside Settings. */
function RailFoot(props: Omit<ComponentProps<typeof StagedUpdate>, 'children' | 'available'>) {
  return (
    <div className="flex w-60 items-center gap-1 border-t border-po-border-soft bg-po-rail px-3 py-3">
      <Button variant="ghost" size="lg" className="min-w-0 flex-1 justify-start gap-2.5 px-2 text-po-text">
        <GearIcon aria-hidden className="size-5 text-po-dim" />
        Settings
      </Button>
      <StagedUpdate available {...props}>
        {({ label, phase, busy, apply }) => (
          <Button
            variant="ghost"
            size="icon"
            title={label}
            aria-label={label}
            aria-busy={busy}
            onClick={apply}
            className="size-10 shrink-0"
          >
            <StagedUpdateIcon phase={phase} />
          </Button>
        )}
      </StagedUpdate>
    </div>
  );
}

function States({ scheme }: { scheme: 'light' | 'dark' }) {
  return (
    <div style={storyTheme(scheme)} className="flex flex-col gap-3 bg-po-bg p-6 text-po-text">
      {STATES.map(([phase, meaning]) => (
        <div key={phase} className="flex items-center gap-5">
          <RailFoot initialPhase={phase} />
          <span className="text-sm text-po-dim">{meaning}</span>
        </div>
      ))}
    </div>
  );
}

const meta = { title: 'Web/Updates/StagedUpdate', component: StagedUpdate, tags: ['style-system', 'mockup'] };
export default meta;

/** Every state, in both themes. */
export const Playground = {
  render: () => (
    <StoryFrame className="flex">
      <States scheme="light" />
      <States scheme="dark" />
    </StoryFrame>
  ),
};

/** Click it: the first try fails, the next one succeeds. */
export const Interaction = {
  render: () => {
    let tries = 0;
    const onApply = () =>
      new Promise<void>((resolve, reject) => {
        tries += 1;
        setTimeout(tries === 1 ? () => reject(new Error('refused')) : resolve, APPLY_MS);
      });
    return (
      <StoryFrame className="flex min-h-screen items-center justify-center bg-po-bg">
        <RailFoot onApply={onApply} />
      </StoryFrame>
    );
  },
};
