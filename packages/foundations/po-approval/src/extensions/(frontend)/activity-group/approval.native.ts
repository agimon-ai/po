import { defineActivityGroup } from '@agimon-ai/po-core/native';
import { ShieldIcon } from '@agimon-ai/po-native-components';
import { createElement } from 'react';

import { actionableCount, applyAnswers } from '../../workspaces/sessions/(frontend)/_lib/approvalActivityModel';
import {
  approvalActivity,
  approvalActivitySource,
  refreshApprovals,
  refreshHomeRequest,
} from '../../workspaces/sessions/(frontend)/_lib/approvalActivityStore.native';

export default defineActivityGroup({
  label: (t) => t('approval.activityGroup.label', 'Approval'),
  keys: 'g a',
  icon: () => createElement(ShieldIcon),
  activeSource: approvalActivitySource,
  attentionCountSource: {
    subscribe: (_sessionId, listener) => approvalActivitySource.subscribe(listener),
    getSnapshot(sessionId) {
      const activity = approvalActivity.select(approvalActivity.store.state, sessionId);
      return actionableCount(applyAnswers(activity.approvals, activity.answers));
    },
  },
  // The owning computer's snapshot first; every polled computer when no runtime owns the session yet.
  refresh: async (sessionId) => {
    if (!(await refreshHomeRequest(sessionId))) await refreshApprovals();
  },
  // A request waiting for the person is a question, not work running.
  marksBackgroundWork: false,
  // Only there while something waits for the person; an empty Approval row would say nothing.
  collapsible: false,
  hideWhenEmpty: true,
  order: 5,
});
