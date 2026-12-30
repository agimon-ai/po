import type { StepUpStatus } from '@agimon-ai/po-web-security/browser';
import { useState } from 'react';

import type { TrustedDeviceView } from '../../../types/remoteAccess';
import { StoryFrame } from './Story.fixture';
import { TrustedDeviceListView } from './TrustedDeviceList';

const meta = {
  title: 'Web/Remote/TrustedDeviceList',
  component: TrustedDeviceListView,
  tags: ['style-system'],
};
export default meta;

const devices: TrustedDeviceView[] = [
  {
    id: 'story-trusted-iphone',
    label: 'A trusted phone with a long descriptive name that should truncate',
    platform: 'ios',
    createdAt: '2026-09-01T10:00:00.000Z',
    lastSeenAt: '2026-09-02T08:30:00.000Z',
    self: false,
  },
  {
    id: 'story-trusted-android',
    label: 'Pixel in the kitchen',
    platform: 'android',
    createdAt: '2026-08-20T18:15:00.000Z',
    lastSeenAt: '2026-09-01T21:00:00.000Z',
    self: false,
  },
];

function Interactive({
  initial,
  busy,
  stepUp,
}: {
  initial: TrustedDeviceView[];
  busy?: boolean;
  stepUp?: StepUpStatus | 'waiting';
}) {
  const [list, setList] = useState(initial);
  const [notice, setNotice] = useState(stepUp);
  return (
    <StoryFrame>
      <TrustedDeviceListView
        devices={list}
        busy={busy}
        {...(notice ? { stepUp: notice } : {})}
        onRevoke={async (id) => setList((current) => current.filter((device) => device.id !== id))}
        onDismissStepUp={() => setNotice(undefined)}
      />
    </StoryFrame>
  );
}

export const Playground = { render: () => <Interactive initial={devices} /> };

export const ThisDevice = {
  render: () => <Interactive initial={[{ ...devices[0]!, self: true, label: 'My phone' }, devices[1]!]} />,
};

export const Busy = { render: () => <Interactive initial={devices} busy /> };

export const StepUpWaiting = { render: () => <Interactive initial={devices} busy stepUp="waiting" /> };
export const StepUpCancelled = { render: () => <Interactive initial={devices} stepUp="cancelled" /> };
export const StepUpNoPasskey = { render: () => <Interactive initial={devices} stepUp="no-passkey" /> };
export const StepUpUnsupported = { render: () => <Interactive initial={devices} stepUp="unsupported" /> };
