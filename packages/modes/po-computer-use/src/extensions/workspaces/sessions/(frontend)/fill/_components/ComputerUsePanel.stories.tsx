/*
 * Plain CSF objects: the style-system renderer parses this file statically and
 * mounts the exported `render`, so no Storybook runtime is imported and the
 * default export is a bare `const meta`.
 *
 * The panel reads its own session store rather than props, so each variant is
 * a different session id seeded with the payload the session channel would
 * have delivered. A finished recording renders as a pointer to session
 * artifacts; the panel plays nothing itself. Live targets use fixed countdown labels.
 */
import { bindSessionApiWorkspace } from '@agimon-ai/po-core/web';
import { slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';

import type { ComputerUseChannelPayload } from '../../../../../../types/computerUseApi';
import { computerUse } from '../../_lib/computerUseStore';
import { ComputerUsePanel } from './ComputerUsePanel';
import { LiveDesktopMockup } from './LiveDesktop.mockup';

bindSessionApiWorkspace(() => 'story-workspace');

const seed = (sessionId: string, payload: ComputerUseChannelPayload): string => {
  computerUse.update(sessionId, () => payload);
  return sessionId;
};

const STARTING = seed('cu-starting', {
  state: {
    sessionId: 'cu-starting',
    revision: 4,
    wake: 1,
    phase: 'awaiting_confirmation',
    target: { applicationName: 'Reports', windowTitle: 'Reports: Acme' },
    durationMs: 900_000,
  },
  targets: [],
});

const STOPPING = seed('cu-stopping', {
  state: {
    sessionId: 'cu-stopping',
    revision: 10,
    wake: 3,
    phase: 'stopping',
    target: { scope: 'desktop' },
    durationMs: 300_000,
  },
  targets: [],
});

const IDLE = seed('cu-idle', {
  state: { sessionId: 'cu-idle', revision: 1, wake: 1, phase: 'inactive' },
  targets: [],
});

const ACTIVE = seed('cu-active', {
  state: {
    sessionId: 'cu-active',
    revision: 9,
    wake: 3,
    phase: 'active',
    target: { scope: 'desktop' },
    durationMs: 300_000,
  },
  targets: [],
});

const ACTIVE_WINDOW = seed('cu-active-window', {
  state: {
    sessionId: 'cu-active-window',
    revision: 9,
    wake: 3,
    phase: 'active',
    target: { applicationName: 'Reports', windowTitle: 'Reports: Acme' },
    durationMs: 300_000,
  },
  targets: [],
});

function seedRecording(failed: boolean) {
  const sessionId = failed ? 'cu-recording-failed' : 'cu-recording-ready';
  return seed(sessionId, {
    state: {
      sessionId,
      revision: 1,
      wake: 1,
      phase: 'inactive',
      artifact: {
        artifactId: 'rec-41c9',
        status: failed ? 'failed' : 'ready',
        actionCount: 6,
        completedAt: '2024-05-14T14:32:10.000Z',
      },
    },
    targets: [],
  });
}
const READY = seedRecording(false);
const UNAVAILABLE = seedRecording(true);

const SEEING = seed('cu-seeing', {
  state: {
    sessionId: 'cu-seeing',
    revision: 9,
    wake: 3,
    phase: 'active',
    access: ['see'],
    target: { applicationName: 'Reports', windowTitle: 'Reports: Acme' },
  },
  targets: [],
});

function InactiveRecording({ failed = false }: { failed?: boolean }) {
  return <ComputerUsePanel {...slot(failed ? UNAVAILABLE : READY)} />;
}

const FAILED = seed('cu-failed', {
  state: {
    sessionId: 'cu-failed',
    revision: 12,
    wake: 5,
    phase: 'failed',
    failure: {
      code: 'grant_expired',
      message: 'The activation grant expired before the action ran.',
    },
    artifact: {
      artifactId: 'rec-8f21',
      status: 'ready',
      downloadUrl: '/api/plugins/computer-use/artifacts/rec-8f21',
      actionCount: 14,
      completedAt: '2024-05-14T14:32:10.000Z',
    },
  },
  targets: [],
});

const slot = (sessionId: string | null) => slotPropsFixture({ sessionId }).props;

const meta = {
  title: 'ComputerUse/ComputerUsePanel',
  component: ComputerUsePanel,
  tags: ['style-system', 'mockup'],
};

export default meta;

export const Playground = {
  render: () => (
    <div className="flex flex-col gap-6 bg-po-bg p-6">
      <div className="flex flex-col gap-2">
        <span className="text-sm text-po-dim">Idle: nothing shown</span>
        <ComputerUsePanel {...slot(IDLE)} />
      </div>

      <div className="flex flex-col gap-2">
        <span className="text-sm text-po-dim">Starting</span>
        <ComputerUsePanel {...slot(STARTING)} />
      </div>

      <div className="flex flex-col gap-2">
        <span className="text-sm text-po-dim">Stopping</span>
        <ComputerUsePanel {...slot(STOPPING)} />
      </div>

      <div className="flex flex-col gap-2">
        <span className="text-sm text-po-dim">Active: whole desktop</span>
        <ComputerUsePanel {...slot(ACTIVE)} />
      </div>

      <div className="flex flex-col gap-2">
        <span className="text-sm text-po-dim">Active: one window</span>
        <ComputerUsePanel {...slot(ACTIVE_WINDOW)} />
      </div>

      <div className="flex flex-col gap-2">
        <span className="text-sm text-po-dim">Active: seeing only</span>
        <ComputerUsePanel {...slot(SEEING)} />
      </div>

      <div className="flex flex-col gap-2">
        <span className="text-sm text-po-dim">Finished</span>
        <InactiveRecording />
      </div>

      <div className="flex flex-col gap-2">
        <span className="text-sm text-po-dim">Failed: with a recording</span>
        <ComputerUsePanel {...slot(FAILED)} />
      </div>

      <div className="flex flex-col gap-2">
        <span className="text-sm text-po-dim">No session</span>
        <ComputerUsePanel {...slot(null)} />
      </div>
    </div>
  ),
};

export const LiveDesktop = { render: () => <LiveDesktopMockup panel /> };
export const Takeover = { render: () => <LiveDesktopMockup panel initial="paused" recording /> };
export const NonOwner = { render: () => <LiveDesktopMockup panel initial="paused" owner={false} /> };
export const InactiveReady = { render: () => <InactiveRecording /> };
export const InactiveFailure = { render: () => <InactiveRecording failed /> };
