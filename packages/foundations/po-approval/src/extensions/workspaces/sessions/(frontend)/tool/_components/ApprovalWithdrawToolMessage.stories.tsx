import { applyTheme, builtinTheme } from '@agimon-ai/po-theme';
/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * looking for a bare `const meta`, so the export is not named at the point of
 * definition. Props come from po-core's tool fixture so a contract change
 * breaks this story at the type level.
 */
import { toolMessagePropsFixture } from '@agimon-ai/po-web-dashboard/testing';

import { ApprovalWithdrawToolMessage } from './ApprovalWithdrawToolMessage';

const ID = 'appr_7f3c2a';

const outcome = (text: string, withdrawn: boolean) => ({
  content: [{ type: 'text', text }],
  details: { approvalId: ID, withdrawn },
});

const props = (overrides: Omit<Parameters<typeof toolMessagePropsFixture>[0], 'toolName'>) =>
  toolMessagePropsFixture({ toolName: 'approval_withdraw', ...overrides }).props;

const args = { id: ID };

/* The card is collapsed until clicked and the renderer only screenshots, so open it from a mount ref. */
const openCard = (node: HTMLDivElement | null) =>
  node?.querySelector<HTMLButtonElement>('[data-testid="tool-expand"]')?.click();

const meta = {
  title: 'Approval/ApprovalWithdrawToolMessage',
  component: ApprovalWithdrawToolMessage,
  tags: ['style-system'],
};

export default meta;

function Cards() {
  return (
    <div className="flex flex-col gap-6 bg-po-bg p-6">
      <div className="flex flex-col gap-2">
        <span className="text-2xs text-po-dim uppercase tracking-widest">collapsed · the default</span>
        <ApprovalWithdrawToolMessage
          {...props({ args, result: outcome(`Withdrew approval ${ID}. bash will not run.`, true) })}
        />
      </div>

      <div className="flex flex-col gap-2" ref={openCard}>
        <span className="text-2xs text-po-dim uppercase tracking-widest">running</span>
        <ApprovalWithdrawToolMessage {...props({ args, running: true })} />
      </div>

      <div className="flex flex-col gap-2" ref={openCard}>
        <span className="text-2xs text-po-dim uppercase tracking-widest">expanded · withdrawn</span>
        <ApprovalWithdrawToolMessage
          {...props({ args, result: outcome(`Withdrew approval ${ID}. bash will not run.`, true) })}
        />
      </div>

      <div className="flex flex-col gap-2" ref={openCard}>
        <span className="text-2xs text-po-dim uppercase tracking-widest">expanded · already settled</span>
        <ApprovalWithdrawToolMessage
          {...props({
            args,
            result: outcome(`Approval ${ID} is not pending in this session, so there was nothing to withdraw.`, false),
          })}
        />
      </div>
    </div>
  );
}

export const Playground = { render: () => <Cards /> };

/* The po-plugin preset pins light, so the dark scheme is applied to a wrapper the way the approval dock story does. */
export const Dark = {
  render: () => (
    <div ref={(node) => (node ? applyTheme(builtinTheme('po-nord-dark')!, node) : undefined)}>
      <Cards />
    </div>
  ),
};
