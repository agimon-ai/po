import type { WebPluginSlotProps } from '@agimon-ai/po-core/web';

import { computerUse } from '../../_lib/computerUseStore';
import { useLiveDesktopView } from '../../_lib/liveDesktopView';
import { useLiveDesktop } from '../../_lib/useLiveDesktop';
import { LiveDesktopView } from './LiveDesktopView';
type StripProps = WebPluginSlotProps & { panel?: boolean };
export function LiveDesktopStrip(props: StripProps) {
  return props.sessionId === null ? null : (
    <SessionStrip key={props.sessionId} {...props} sessionId={props.sessionId} />
  );
}
function SessionStrip({ sessionId, sendSessionFrame, panel }: StripProps & { sessionId: string }) {
  const control = useLiveDesktop(sessionId, sendSessionFrame, computerUse);
  const props = useLiveDesktopView(control, panel);
  return props ? <LiveDesktopView {...props} /> : null;
}
