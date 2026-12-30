/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * finding a bare `const meta`, so it is not named at the point of definition.
 *
 * Design target for the prompt dialog, "quiet list" direction: hairline rows
 * instead of bordered boxes, literal slash names in mono, sentence-case copy,
 * full-width editor fields. Presentation only; PromptsDialog stays the runtime.
 * One open dialog per story, because each portals over the whole page.
 */
import {
  Button,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Textarea,
} from '@agimon-ai/po-web-components';
import type { ReactNode } from 'react';

import type { SavedPromptView } from '../../../../../../types/webPrompts';

const prompts: readonly SavedPromptView[] = [
  {
    name: 'ship-it',
    description: 'Run the affected targets, then report what changed',
    text: 'Run the affected Nx lint, typecheck, build and test targets, then report what changed.',
  },
  {
    name: 'review-diff',
    description: 'Review the working tree for concrete defects',
    text: 'Review the working tree for defects, regressions and missing tests. Name files and lines.',
  },
  {
    name: 'explain-this-flow',
    description: 'Trace one flow end to end before touching it',
    text: 'Trace this flow from entry point to persistence and list every side effect on the way.',
  },
];

function Frame({
  title,
  description,
  children,
  footer,
}: {
  title: string;
  description: string;
  children: ReactNode;
  footer?: ReactNode;
}) {
  return (
    <div className="min-h-screen bg-po-bg">
      <Dialog open>
        <DialogContent
          aria-describedby="prompts-design-description"
          onOpenAutoFocus={(event) => event.preventDefault()}
        >
          <DialogHeader dismissible closeLabel="Close prompts">
            <div className="min-w-0">
              <DialogTitle>{title}</DialogTitle>
              <DialogDescription id="prompts-design-description">{description}</DialogDescription>
            </div>
          </DialogHeader>
          <DialogBody>{children}</DialogBody>
          {footer}
        </DialogContent>
      </Dialog>
    </div>
  );
}

function LibraryFooter({ count }: { count: number }) {
  return (
    <DialogFooter variant="bar">
      <span className="text-sm text-po-dim">{count === 0 ? 'Build your reusable library' : `${count} saved`}</span>
      <Button variant="outline" size="sm">
        New prompt
      </Button>
    </DialogFooter>
  );
}

function Library({ items, state = 'ready' }: { items: readonly SavedPromptView[]; state?: 'ready' | 'error' }) {
  return (
    <Frame title="Prompts" description="Choose a prompt to send it now" footer={<LibraryFooter count={items.length} />}>
      <div className="flex flex-col gap-3">
        <Input placeholder="Filter prompts" aria-label="Filter prompts" />
        {state === 'error' ? (
          <div className="flex items-center justify-between gap-3 rounded-md border border-po-red/40 p-3">
            <span className="text-sm text-po-red">Your prompts could not be loaded. The hub did not answer.</span>
            <Button variant="outline" size="sm">
              Retry
            </Button>
          </div>
        ) : items.length === 0 ? (
          <p className="py-6 text-center text-sm text-po-dim">No saved prompts yet. New prompt saves one for later.</p>
        ) : (
          <ul className="flex flex-col divide-y divide-po-border-soft border-y border-po-border-soft">
            {items.map((prompt) => (
              <li key={prompt.name} className="flex min-h-11 items-center gap-1 py-1">
                <Button
                  variant="ghost"
                  size="md"
                  className="h-auto min-w-0 flex-1 flex-col items-start justify-center gap-0.5 px-2 py-1.5 text-left"
                  title="Send this prompt to the focused session"
                >
                  <span className="w-full truncate font-mono text-base font-semibold text-po-hi">/{prompt.name}</span>
                  <span className="w-full truncate text-sm font-normal text-po-dim">{prompt.description}</span>
                </Button>
                <Button variant="ghost" size="sm" aria-label={`Edit /${prompt.name}`}>
                  Edit
                </Button>
                <Button variant="ghost" size="sm" aria-label={`Remove /${prompt.name}`}>
                  Remove
                </Button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </Frame>
  );
}

function Editor({ editing }: { editing: boolean }) {
  const draft = editing ? prompts[0] : undefined;
  return (
    <Frame
      title={editing ? 'Edit prompt' : 'New prompt'}
      description={editing ? 'Make this prompt work your way' : 'Save a message you send often'}
    >
      <div className="flex flex-col gap-4">
        <div className="flex flex-col gap-1.5">
          <label htmlFor="prompts-design-name" className="text-base font-medium text-po-text">
            Prompt name
          </label>
          <Input
            id="prompts-design-name"
            className="w-full"
            defaultValue={draft?.name}
            placeholder="Lowercase letters, digits and dashes"
          />
        </div>
        <div className="flex flex-col gap-1.5">
          <label htmlFor="prompts-design-text" className="text-base font-medium text-po-text">
            Prompt text
          </label>
          <Textarea
            id="prompts-design-text"
            className="w-full"
            rows={8}
            defaultValue={draft?.text}
            placeholder="What Po should do when you send it"
          />
        </div>
        <div className="flex items-center justify-end gap-2">
          <Button variant="outline" size="md">
            Cancel
          </Button>
          <Button variant="primary" size="md" disabled={!editing}>
            {editing ? 'Save changes' : 'Save prompt'}
          </Button>
        </div>
      </div>
    </Frame>
  );
}

const meta = {
  title: 'Prompt/Design/PromptsDialog',
  tags: ['style-system', 'mockup'],
};

export default meta;

export const Playground = { render: () => <Library items={prompts} /> };
export const Editing = { render: () => <Editor editing /> };
export const NewPrompt = { render: () => <Editor editing={false} /> };
export const Empty = { render: () => <Library items={[]} /> };
export const LoadError = { render: () => <Library items={[]} state="error" /> };
