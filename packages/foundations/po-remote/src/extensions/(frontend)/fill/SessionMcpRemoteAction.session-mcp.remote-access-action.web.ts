import { defineFill } from '@agimon-ai/po-core/web';

import { openRemoteDialogAndWait } from '../_lib/remoteAccessStore';

export default defineFill({
  data: {
    label: 'Open Remote Access',
    open: () => openRemoteDialogAndWait(),
  },
});
