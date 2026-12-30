/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * looking for a bare `const meta`, so the export is not named at the point of
 * definition.
 *
 * The approved concept: a workflow step opened as its own session. The strip
 * names the run it belongs to, and the Workflow tab shows that run with this
 * step marked. The conversation lines are fixed copy; a template draws the
 * real transcript around the strip.
 */
import { storyTheme } from '@agimon-ai/po-web-dashboard/testing';

import { NOW, running } from '../dock/_components/workflowDock.fixtures';
import { WorkflowDockView } from '../dock/_components/WorkflowDockPanel';
import { StepParentStrip } from './StepParentStrip';

const noop = (): void => undefined;
const CURRENT = { job: 'build', step: 'edit token.ts' };

function StepSession({
  scheme = 'light',
  unavailable = false,
  narrow = false,
}: {
  scheme?: 'light' | 'dark';
  unavailable?: boolean;
  narrow?: boolean;
}) {
  return (
    <div className="flex min-h-screen w-screen bg-po-bg font-sans text-po-text" style={storyTheme(scheme)}>
      <main className={`flex min-w-0 flex-1 flex-col gap-4 p-6 ${narrow ? 'max-w-sm' : ''}`}>
        <h1 className="text-lg font-semibold text-po-hi">{CURRENT.step}</h1>
        <StepParentStrip
          workflow={unavailable ? undefined : running.displayName}
          job={unavailable ? undefined : CURRENT.job}
          onBack={noop}
        />
        <div className="flex max-w-2xl flex-col gap-3 text-lg leading-relaxed">
          <p>I am updating the token refresh in token.ts so expired sessions renew before the next request.</p>
          <p className="text-base text-po-dim">Used read to open src/token.ts · 1m</p>
          <p>The refresh now runs ahead of expiry. Checking the callers next.</p>
        </div>
        <div className="mt-auto max-w-2xl rounded-xl border border-po-border bg-po-panel px-4 py-3 text-base text-po-dim">
          Message this step
        </div>
      </main>
      {narrow ? null : (
        <aside className="flex h-screen w-[320px] shrink-0 flex-col border-l border-po-border bg-po-rail">
          <div className="flex h-11 shrink-0 items-center gap-4 border-b border-po-border px-4 text-base">
            <span className="text-po-dim">Activity</span>
            <span className="text-po-dim">Context</span>
            <span className="font-semibold text-po-hi">Workflow</span>
          </div>
          {unavailable ? (
            <p className="px-4 py-5 text-sm text-po-dim">The run this step belonged to is no longer available.</p>
          ) : (
            <WorkflowDockView
              runs={[running]}
              run={running}
              now={NOW}
              sessionId="step-1"
              current={CURRENT}
              onSelectRun={noop}
              onOpenStep={noop}
              onDeleted={noop}
            />
          )}
        </aside>
      )}
    </div>
  );
}

const meta = {
  title: 'Workflow/StepParentStrip',
  component: StepParentStrip,
  tags: ['style-system', 'mockup', 'web'],
};

export default meta;

/** A step session: the strip above its conversation, its parent run in the Workflow tab. */
export const Playground = { tags: ['style-system', 'mockup', 'web'], render: () => <StepSession /> };
export const StepSessionDark = { tags: ['style-system', 'mockup', 'web'], render: () => <StepSession scheme="dark" /> };
/** The run was deleted or never reached this host: the strip says so and offers no way back. */
export const RunUnavailable = { tags: ['style-system', 'mockup', 'web'], render: () => <StepSession unavailable /> };
/** A phone-width column: the strip truncates the workflow name before the link. */
export const Narrow = { tags: ['style-system', 'mockup', 'web'], render: () => <StepSession narrow /> };
