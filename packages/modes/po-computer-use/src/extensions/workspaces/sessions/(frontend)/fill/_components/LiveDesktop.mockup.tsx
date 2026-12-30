import { useStripFixture } from './liveDesktopFixture';
import type { StripFixture } from './liveDesktopFixture';
import { LiveDesktopView } from './LiveDesktopView';

export function LiveDesktopMockup(props: StripFixture) {
  const view = useStripFixture(props, false);
  return <LiveDesktopView {...view} />;
}
