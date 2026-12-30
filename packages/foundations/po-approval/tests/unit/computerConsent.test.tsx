import type { WebPluginSlotProps } from '@agimon-ai/po-core/web';
import { ActivityPanelContext } from '@agimon-ai/po-web-components';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';

import { createApprovalPresentation } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/approvalPresentation';
import { ApprovalAttentionFill } from '../../src/extensions/workspaces/sessions/(frontend)/fill/_components/ApprovalActivityFill';
import type { ApprovalCardWire } from '../../src/types/approvalActivity';

const activity = { approvals: [] as ApprovalCardWire[], answers: {} };
const presentation = createApprovalPresentation(
  () => activity,
  async () => undefined,
);
vi.mock('../../src/extensions/workspaces/sessions/(frontend)/_lib/approvalActivityStore', () => ({
  useApprovalActivity: () => activity,
  useHomeApprovalStatus: () => ({ offline: false }),
  useApprovalSnapshotError: () => undefined,
  approvalPresentationFor: () => presentation,
}));

it('renders Fast consent over open Activity until explicitly deferred', () => {
  const sessionId = 'host/session';
  const card: ApprovalCardWire = {
    id: 'fast',
    revision: 1,
    state: 'pending',
    toolCallId: 'call',
    requirement: 'human',
    ownerOnly: true,
    title: 'Let Po control your computer',
    summary: 'Whole desktop',
    operation: { kind: 'tool', name: 'computer_fast_request' },
  };
  activity.approvals.push({ ...card, id: 'other', operation: { kind: 'tool', name: 'other' } }, card);
  const render = () =>
    renderToStaticMarkup(
      <ActivityPanelContext.Provider value={{ sessionId, open: true, setOpen: vi.fn() }}>
        <ApprovalAttentionFill {...({ sessionId } as WebPluginSlotProps)} />
      </ActivityPanelContext.Provider>,
    );
  expect(render()).toContain(card.title);
  presentation.later(sessionId, card);
  expect(render()).toBe('');
});
