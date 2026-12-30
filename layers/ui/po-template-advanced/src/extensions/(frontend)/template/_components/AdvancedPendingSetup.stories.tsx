import type { WebTemplateRailPendingSetup } from '@agimon-ai/po-core/web';
import { TooltipProvider } from '@agimon-ai/po-web-components';
import { templateRailStub } from '@agimon-ai/po-web-dashboard/testing';
import { storyTheme } from '@agimon-ai/po-web-dashboard/testing';

import { AdvancedPendingSetup } from './AdvancedPendingSetup';

const actions = templateRailStub().rail.actions;

function Setup({ setup, scheme = 'light' }: { setup: WebTemplateRailPendingSetup; scheme?: 'light' | 'dark' }) {
  return (
    <TooltipProvider>
      <div style={storyTheme(scheme)} className="w-[300px] bg-po-rail p-2 font-sans text-po-text">
        <AdvancedPendingSetup sessionId="rail" setup={setup} actions={actions} />
      </div>
    </TooltipProvider>
  );
}

const inProgress: WebTemplateRailPendingSetup = {
  id: 'setup',
  name: 'docs worktree',
  status: 'automatic worktree setup',
  failed: false,
};
const failed: WebTemplateRailPendingSetup = {
  id: 'setup',
  name: 'docs worktree',
  status: 'automatic worktree setup failed',
  failed: true,
  recovery: 'Resolve the Git setup, then retry the authenticated conversation.',
};

const meta = { title: 'Templates/Advanced/Pending setup', component: AdvancedPendingSetup, tags: ['style-system'] };
export default meta;

export const Playground = { render: () => <Setup setup={inProgress} /> };

/** Failed setups are red and say what to do next. */
export const Failed = { render: () => <Setup setup={failed} /> };

export const FailedDark = { render: () => <Setup setup={failed} scheme="dark" /> };
