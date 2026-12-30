import { defineWebLifecycle } from '@agimon-ai/po-core/native';

import { startAuthorBrowserBridge } from '../_lib/authorBrowserBridge';
import { startNativeAuthorRequests } from '../_lib/authorNativeRequests.native';

export default defineWebLifecycle((runtime) => {
  const stopRequests = startNativeAuthorRequests(runtime);
  const stopBridge = startAuthorBrowserBridge(runtime);
  return () => {
    try {
      stopBridge();
    } finally {
      stopRequests();
    }
  };
});
