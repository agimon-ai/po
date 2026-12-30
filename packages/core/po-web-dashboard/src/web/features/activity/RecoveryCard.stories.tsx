import { StoryFrame } from '../../components/Story.fixture.tsx';
import type { SessionRecoveryBlocker } from '../../lib/hubApi.ts';
import { DockTabs } from './DockTabs.tsx';
import { RecoveryCard, RecoveryView } from './RecoveryCard.tsx';

const meta = { title: 'Web/Activity/RecoveryCard', component: RecoveryCard, tags: ['style-system', 'mockup'] };
export default meta;

const profile: SessionRecoveryBlocker = {
  kind: 'profile',
  missing: 'ponytail',
  allowNone: true,
  choices: ['work', 'writing'],
};
function preview(blockers: SessionRecoveryBlocker[], state?: 'saved' | 'failed') {
  return (
    <StoryFrame className="min-h-screen bg-po-rail">
      <div className="w-full max-w-[360px]">
        <div className="flex h-16 items-end border-b border-po-border-soft px-5">
          <DockTabs active="activity" onSelect={() => undefined} waiting={1} blocked />
        </div>
        <div className="p-4">
          {state === 'saved' ? (
            <RecoveryView state="saved" />
          ) : (
            <RecoveryView
              state={state}
              check={{ blockers }}
              onCheck={() => undefined}
              onApply={async () => ({ ok: true })}
            />
          )}
        </div>
      </div>
    </StoryFrame>
  );
}
export const MessageSaved = { render: () => preview([], 'saved') };
export const PreparationFailed = { render: () => preview([], 'failed') };
export const DeletedProfile = { render: () => preview([profile]) };
export const Multiple = {
  render: () =>
    preview([
      profile,
      { kind: 'preset', missing: 'research', allowNone: true, choices: ['focused'] },
      { kind: 'model', missing: 'gpt-5.1', allowNone: false, choices: ['gpt-5.4'] },
    ]),
};
