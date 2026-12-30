import { useT } from '@agimon-ai/po-core/web';
import type { SessionFrameSender } from '@agimon-ai/po-core/web';
import {
  Button,
  Dialog,
  DialogBody,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Textarea,
} from '@agimon-ai/po-web-components';
import { useId, useState } from 'react';

import type { WorkflowCatalogEntryView } from '../../../../../types/webWorkflows';
import { initialInputs, initialRunner, launchWarningText, workflowLaunchLine } from '../_lib/launchLine';
import { requestLaunch } from '../_lib/workflowsStore';
import { useRestoreFocus } from './WorkflowRunParts';

/** The workflow session collects any missing workflow-specific inputs before execution. */
export function LaunchWorkflowDialog({
  sessionId,
  workflow,
  initialPrompt,
  send,
  onClose,
  onLaunched,
}: {
  sessionId: string;
  workflow: WorkflowCatalogEntryView;
  cwd: string;
  initialPrompt: string;
  send: SessionFrameSender;
  onClose: () => void;
  onLaunched: () => void;
}) {
  useRestoreFocus();
  const t = useT();
  const [prompt, setPrompt] = useState(initialPrompt);
  const [runner, setRunner] = useState(() => initialRunner(workflow));
  const promptId = useId();
  const runnerId = useId();
  const descriptionId = useId();
  const problem = workflow.error;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent width="lg" data-testid="launch-workflow-dialog" aria-describedby={descriptionId}>
        <DialogHeader>
          <DialogTitle data-testid="launch-workflow-name">
            {t('workflow.ui.startNamedWorkflow', 'Start {name}', { name: workflow.name })}
          </DialogTitle>
        </DialogHeader>
        <form
          className="contents"
          onSubmit={(event) => {
            event.preventDefault();
            if (!prompt.trim() || problem !== undefined) return;
            requestLaunch(
              send,
              sessionId,
              workflowLaunchLine({
                workflow: workflow.relativePath,
                ...(runner === undefined ? {} : { runner }),
                inputs: initialInputs(workflow),
                prompt: prompt.trim(),
              }),
              workflow.path,
            );
            onLaunched();
          }}
        >
          <DialogBody>
            <p id={descriptionId} className="text-base text-po-dim">
              {workflow.description ||
                t('workflow.extra.tellPoWhatYouWantThisWorkflowToDo', 'Tell Po what you want this workflow to do.')}
            </p>
            {workflow.runners?.length ? (
              <div className="flex flex-col gap-2">
                <label htmlFor={runnerId} className="text-base font-medium text-po-hi">
                  {' '}
                  {t('workflow.ui.runner', 'Runner')}{' '}
                </label>
                <select
                  id={runnerId}
                  data-testid="launch-runner"
                  value={runner ?? ''}
                  onChange={(event) => setRunner(event.target.value)}
                  className="h-11 w-full rounded-md border border-po-border bg-po-deep px-3 text-base text-po-text focus-visible:outline focus-visible:outline-2 focus-visible:outline-po-green"
                >
                  {workflow.runners.map((value) => (
                    <option key={value} value={value}>
                      {value}
                    </option>
                  ))}
                </select>
              </div>
            ) : null}{' '}
            <div className="flex flex-col gap-2">
              <label htmlFor={promptId} className="text-base font-medium text-po-hi">
                {' '}
                {t('workflow.ui.prompt', 'Prompt')}{' '}
              </label>
              <Textarea
                id={promptId}
                data-testid="launch-prompt"
                rows={5}
                required
                value={prompt}
                onChange={(event) => setPrompt(event.target.value)}
                placeholder={t(
                  'workflow.ui.whatWouldYouLikeThisWorkflowToDo',
                  'What would you like this workflow to do?',
                )}
                className="text-lg font-medium"
              />
            </div>
            {workflow.warnings?.map(({ code, resolution }) => (
              <output key={code} className="text-base text-po-dim">
                {launchWarningText(t, resolution)}
              </output>
            ))}
            {problem === undefined ? null : (
              <p role="alert" className="text-base text-po-red">
                {problem}
              </p>
            )}
          </DialogBody>
          <DialogFooter className="px-4 pb-4">
            <Button type="button" variant="outline" className="h-11 px-4" data-testid="launch-cancel" onClick={onClose}>
              {' '}
              {t('workflow.ui.cancel', 'Cancel')}{' '}
            </Button>
            <Button
              type="submit"
              variant="primary"
              className="h-11 px-4"
              data-testid="launch-submit"
              disabled={!prompt.trim() || problem !== undefined}
            >
              {' '}
              {t('workflow.ui.startWorkflow', 'Start workflow')}{' '}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
