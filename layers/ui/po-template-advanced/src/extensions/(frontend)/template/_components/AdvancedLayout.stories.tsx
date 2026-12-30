import { TooltipProvider } from '@agimon-ai/po-web-components';
import { templateRailStub } from '@agimon-ai/po-web-dashboard/testing';

import { AdvancedLayout } from './AdvancedLayout';

const slots = {
  header: () => (
    <div className="flex h-12 items-center border-b border-po-border px-5 text-base font-bold text-po-hi">
      Template architecture
    </div>
  ),
  notices: null,
  content: (
    <div className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto p-6 text-sm text-po-text">
      <div className="rounded-md bg-po-panel p-4">
        Advanced keeps sessions, conversation, and activity visible together.
      </div>
      <div className="self-end rounded-md bg-po-tint-blue p-4 text-po-hi">Templates only place host-owned slots.</div>
    </div>
  ),
  composer: (
    <div className="border-t border-po-border p-3">
      <div className="rounded-md border border-po-border bg-po-panel px-4 py-3 text-sm text-po-dim">
        Ask Po anything…
      </div>
    </div>
  ),
  controls: <div className="border-t border-po-border px-4 py-2 text-xs text-po-faint">mode · model · context</div>,
  activity: (
    <div className="h-full w-64 border-l border-po-border bg-po-rail p-4 text-sm text-po-text">
      Activity
      <br />3 tasks completed
      <br />
      Context 42%
    </div>
  ),
};

const meta = { title: 'Templates/AdvancedLayout', component: AdvancedLayout, tags: ['style-system'] };
export default meta;

export const Playground = {
  render: () => (
    <TooltipProvider>
      <div className="h-[720px] w-full max-w-[1180px] bg-po-bg">
        <AdvancedLayout
          view="conversation"
          rail={templateRailStub().rail}
          slots={slots}
          navigationOpen={false}
          desktopActivityOpen
          mobileActivityOpen={false}
          onNavigationOpenChange={() => undefined}
          onDesktopActivityOpenChange={() => undefined}
          onMobileActivityOpenChange={() => undefined}
        />
      </div>
    </TooltipProvider>
  ),
};

/** The add-workspace dialog open over the layout, with a suggested folder. */
export const AddWorkspace = {
  render: () => (
    <TooltipProvider>
      <div className="h-[720px] w-full max-w-[1180px] bg-po-bg">
        <AdvancedLayout
          view="conversation"
          rail={templateRailStub({ addWorkspace: { suggestedPaths: ['/Users/dev/workspace/po'] } }).rail}
          slots={slots}
          navigationOpen={false}
          desktopActivityOpen={false}
          mobileActivityOpen={false}
          onNavigationOpenChange={() => undefined}
          onDesktopActivityOpenChange={() => undefined}
          onMobileActivityOpenChange={() => undefined}
        />
      </div>
    </TooltipProvider>
  ),
};
