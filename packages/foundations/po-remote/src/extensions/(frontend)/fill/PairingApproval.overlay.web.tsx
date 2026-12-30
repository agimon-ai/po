import { defineFill } from '@agimon-ai/po-core/web';

import { PairingApprovalDialog } from '../_components/PairingApprovalDialog';

/** The host-side approval for a device that scanned the code; renders nothing while none waits. */
export default defineFill({ component: PairingApprovalDialog });
