import { defineWebLifecycle } from '@agimon-ai/po-core/native';
import { AppState } from 'react-native';

import {
  refreshApprovals,
  startApprovalRuntime,
} from '../../workspaces/sessions/(frontend)/_lib/approvalActivityStore.native';

/** Hydrates approvals and refreshes them whenever the app returns to the foreground. */
export default defineWebLifecycle((runtime) => {
  const stop = startApprovalRuntime(runtime);
  const subscription = AppState.addEventListener('change', (state) => {
    if (state === 'active') void refreshApprovals();
  });
  return () => {
    subscription.remove();
    stop();
  };
});
