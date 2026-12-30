import { LiveDesktopMockup } from './LiveDesktop.mockup';

const meta = { title: 'ComputerUse/LiveDesktopStrip', component: LiveDesktopMockup, tags: ['style-system', 'mockup'] };
export default meta;
export const Playground = { render: () => <LiveDesktopMockup /> };
export const Takeover = { render: () => <LiveDesktopMockup initial="paused" recording /> };
export const NonOwner = { render: () => <LiveDesktopMockup initial="paused" owner={false} /> };
export const DelayedStop = { render: () => <LiveDesktopMockup delayed /> };
export const UnconfirmedStop = { render: () => <LiveDesktopMockup initial="warning" /> };
export const Stopped = { render: () => <LiveDesktopMockup initial="stopped" /> };
