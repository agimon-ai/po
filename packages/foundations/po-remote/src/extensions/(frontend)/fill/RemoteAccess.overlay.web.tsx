import { defineFill } from '@agimon-ai/po-core/web';

import { RelayGrantOverlay } from '../_components/RelayGrantDialog';
import { RemoteAccessDialog } from '../_components/RemoteAccessDialog';

function RemoteOverlay() {
  return (
    <>
      <RemoteAccessDialog />
      <RelayGrantOverlay />
    </>
  );
}
export default defineFill({ component: RemoteOverlay });
