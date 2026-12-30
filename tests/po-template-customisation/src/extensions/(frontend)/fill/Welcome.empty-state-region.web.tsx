import { defineFill } from '@agimon-ai/po-core/web';

/** Leaves out `children`, so it replaces the default empty state instead of wrapping it. */
function Welcome() {
  return (
    <div data-testid="customisation-welcome" className="flex flex-1 flex-col items-center justify-center gap-2 p-6">
      <p className="bg-gradient-to-r from-po-cyan via-po-violet to-po-magenta bg-clip-text text-3xl font-semibold text-transparent">
        What shall we build next?
      </p>
      <p className="text-base text-po-dim">Your own welcome, from your own package.</p>
    </div>
  );
}

export default defineFill({ component: Welcome });
