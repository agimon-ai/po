import { useStripFixture } from './liveDesktopFixture';
import type { StripFixture } from './liveDesktopFixture';
import { LiveDesktopView } from './LiveDesktopView.native';

export function LiveDesktopTarget(props: StripFixture) {
  const view = useStripFixture(props, true);
  return <LiveDesktopView {...view} />;
}
