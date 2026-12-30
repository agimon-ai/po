import {
  Button,
  Dialog,
  DialogBody,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@agimon-ai/po-web-components';
/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * looking for a bare `const meta`, so the export is not named at the point of
 * definition. The props come from the contracts package's own testing fixture
 * rather than a hand-rolled stub, so a change to the slot contract breaks this
 * story at the type level instead of silently drifting.
 */
import { slotPropsFixture, storyTheme } from '@agimon-ai/po-web-dashboard/testing';
import { useId, useState } from 'react';

import type { WorkflowCatalogEntryView } from '../../../../../types/webWorkflows';
import { LaunchWorkflowDialog } from './LaunchWorkflowDialog';

// Dialog content is portalled outside the story wrapper.
function launcherTheme(scheme: 'light' | 'dark') {
  const { colorScheme, ...variables } = storyTheme(scheme);
  return (
    ':root {color-scheme:' +
    colorScheme +
    ';' +
    Object.entries(variables)
      .map(([key, value]) => key + ':' + value + ';')
      .join('') +
    '}'
  );
}

const SESSION_ID = 'workflow-launch';
const CWD = '/Users/po/workspace/po';

const RELEASE: WorkflowCatalogEntryView = {
  path: `${CWD}/automations/workflows/release.workflow.yaml`,
  relativePath: 'automations/workflows/release.workflow.yaml',
  name: 'release',
  description: 'Cut a release: build, verify, publish, tag.',
  tags: ['release'],
  triggers: ['workflow_dispatch'],
  inputs: [
    { name: 'version', required: true, type: 'string', description: 'semver to publish' },
    { name: 'channel', default: 'stable', options: ['stable', 'next'] },
    { name: 'dryRun', type: 'boolean', default: 'false' },
  ],
  jobs: [
    { name: 'build', steps: ['pnpm build'] },
    { name: 'verify', steps: ['pnpm test'] },
    { name: 'publish', steps: ['pnpm publish -r'] },
  ],
  artifacts: [],
  runners: ['rmux', 'tmux'],
};

const { props } = slotPropsFixture({ sessionId: SESSION_ID });

const meta = {
  title: 'Workflow/LaunchWorkflowDialog',
  component: LaunchWorkflowDialog,
  tags: ['style-system'],
};

export default meta;

/* One production dialog with the workflow-specific inputs collected in its workflow session. */
export const Playground = {
  render: () => (
    <div className="h-screen w-screen bg-po-bg">
      <LaunchWorkflowDialog
        sessionId={SESSION_ID}
        workflow={RELEASE}
        cwd={CWD}
        initialPrompt="cut 0.4.0 from main"
        send={props.sendSessionFrame}
        onClose={() => undefined}
        onLaunched={() => undefined}
      />
    </div>
  ),
};

// The approved target exercises the production dialog; the fixture never launches a real workflow.
function RunnerAndPromptTarget({
  scheme = 'light',
  requested = false,
}: {
  scheme?: 'light' | 'dark';
  requested?: boolean;
}) {
  const [open, setOpen] = useState(true);
  const [submitted, setSubmitted] = useState(requested);
  const descriptionId = useId();
  return (
    <div className="min-h-screen bg-po-bg p-6 font-sans text-po-text">
      <style>{launcherTheme(scheme)}</style>
      <p className="mb-3 text-sm text-po-dim">Story target only. Nothing is launched.</p>
      <Button
        variant="outline"
        onClick={() => {
          setOpen(true);
          setSubmitted(false);
        }}
      >
        Open launcher
      </Button>
      {open &&
        (submitted ? (
          <Dialog open onOpenChange={setOpen}>
            <DialogContent width="lg" aria-describedby={descriptionId}>
              <DialogHeader>
                <DialogTitle>Launch requested</DialogTitle>
              </DialogHeader>
              <DialogBody>
                <output id={descriptionId} className="block text-base text-po-text">
                  Your request is ready for the workflow session.
                </output>
                <p className="text-sm text-po-dim">Story preview only. No workflow has started.</p>
              </DialogBody>
              <DialogFooter className="px-4 pb-4">
                <Button variant="outline" onClick={() => setSubmitted(false)}>
                  Back
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
        ) : (
          <LaunchWorkflowDialog
            sessionId={SESSION_ID}
            workflow={{ ...RELEASE, description: 'Build, verify, publish, and tag a release.' }}
            cwd={CWD}
            initialPrompt="Release 0.4.0 from main."
            send={props.sendSessionFrame}
            onClose={() => setOpen(false)}
            onLaunched={() => setSubmitted(true)}
          />
        ))}
    </div>
  );
}

export const RunnerAndPrompt = { tags: ['style-system', 'mockup', 'web'], render: () => <RunnerAndPromptTarget /> };
export const RunnerAndPromptDark = {
  tags: ['style-system', 'mockup', 'web'],
  render: () => <RunnerAndPromptTarget scheme="dark" />,
};
export const RunnerAndPromptRequested = {
  tags: ['style-system', 'mockup', 'web'],
  render: () => <RunnerAndPromptTarget requested />,
};

export const LocalDefaults = {
  tags: ['style-system', 'mockup', 'web'],
  render: () => (
    <div className="min-h-screen bg-po-bg font-sans text-po-text">
      <style>{launcherTheme('light')}</style>
      <LaunchWorkflowDialog
        sessionId={SESSION_ID}
        cwd={CWD}
        workflow={{
          ...RELEASE,
          description: 'Build, verify, publish, and tag a release.',
          inputs: [],
          runners: [],
          commands: [],
          warnings: [{ code: 'WORKFLOW_CHOICE_FALLBACK', resolution: 'inherited' }],
        }}
        initialPrompt="Release 0.4.0 from main."
        send={props.sendSessionFrame}
        onClose={() => undefined}
        onLaunched={() => undefined}
      />
    </div>
  ),
};
