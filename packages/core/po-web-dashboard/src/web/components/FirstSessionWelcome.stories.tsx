import type { ReactNode } from 'react';

import type { SetupStatus } from '../lib/setupChecklist';
import { START_HERE, STARTER_POS, type StarterPo } from '../lib/starterPos';
import { FirstSessionWelcome } from './FirstSessionWelcome';
import { SetupChecklistView } from './SetupChecklist';
import { storyTheme } from './Story.fixture.tsx';

// The panda is served by the web client; the story reads the copy kept beside onboarding.
const everyday: StarterPo = {
  ...STARTER_POS.find((po) => po.id === START_HERE)!,
  avatar: new URL('../features/onboarding/avatars/po.png', import.meta.url).href,
};

const noop = (): void => undefined;
const saved = async (): Promise<boolean> => true;

function Welcome({ status }: { status: SetupStatus }) {
  return (
    <div className="flex h-screen w-screen overflow-y-auto bg-po-bg font-sans text-po-text">
      <FirstSessionWelcome
        po={everyday}
        name=""
        interests=""
        onAsk={noop}
        checklist={<SetupChecklistView status={status} onConnect={noop} onSaveName={saved} onHide={noop} />}
      />
    </div>
  );
}

function Dark({ children }: { children: ReactNode }) {
  return <div style={storyTheme('dark')}>{children}</div>;
}

const CONNECTED: SetupStatus = {
  model: { provider: 'Claude' },
  person: { name: '', synced: false },
};
const SKIPPED: SetupStatus = { ...CONNECTED, model: 'missing' };

/** The runtime first chat, under the export names of the approved First run design. */
const meta = {
  title: 'Web/Onboarding/First session welcome',
  component: FirstSessionWelcome,
  tags: ['style-system'],
};
export default meta;

/** The everyday Po's first chat: the cloud-safe starters until local file access is known, the checklist below. */
export const FirstChatCloud = { render: () => <Welcome status={CONNECTED} /> };

/** The person skipped the model: the checklist asks for one first. */
export const FirstChatModelSkipped = { render: () => <Welcome status={SKIPPED} /> };

export const FirstChatCloudDark = {
  render: () => (
    <Dark>
      <Welcome status={CONNECTED} />
    </Dark>
  ),
};

export const FirstChatModelSkippedDark = {
  render: () => (
    <Dark>
      <Welcome status={SKIPPED} />
    </Dark>
  ),
};
