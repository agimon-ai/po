import { AlertIcon, EditIcon } from '../icons/icons';
import { Button } from './Button';
import { MediaViewerDialog } from './MediaViewerDialog';
import { Spinner } from './Spinner';

const DIAGRAM =
  "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='640' height='320'%3E%3Crect width='640' height='320' fill='%23303446'/%3E%3Crect x='40' y='120' width='160' height='80' rx='8' fill='none' stroke='%23a6d189' stroke-width='3'/%3E%3Crect x='440' y='120' width='160' height='80' rx='8' fill='none' stroke='%23a6d189' stroke-width='3'/%3E%3Cpath d='M200 160H440' stroke='%23c6d0f5' stroke-width='3'/%3E%3C/svg%3E";

const meta = {
  title: 'Components/MediaViewerDialog',
  component: MediaViewerDialog,
  tags: ['style-system', 'mockup'],
};

export default meta;

/** The plain viewer: what every Markdown surface shows when the Author mode is not installed. */
export const Playground = {
  render: () => (
    <div className="min-h-96 bg-po-bg p-6 text-po-dim">
      viewer renders over this surface
      <MediaViewerDialog
        media={{ kind: 'mermaid', title: 'Diagram', url: DIAGRAM, documentPath: 'plans/01-architecture.md' }}
        onClose={() => undefined}
      />
    </div>
  ),
};

/**
 * Story-only stand-in for Author's footer action (it needs a live session to open
 * its tab); the markup matches AuthorMediaReviewPanel's three states.
 */
function AuthorAction({ state }: { state: 'idle' | 'opening' | 'failed' }) {
  return (
    <>
      {state === 'failed' ? (
        <output role="alert" className="flex min-w-0 items-center gap-1.5 text-sm text-po-red">
          <AlertIcon aria-hidden className="size-3.5 shrink-0" />
          <span className="truncate">Couldn't open in Author: This picture comes from another site.</span>
        </output>
      ) : null}
      <Button
        size="sm"
        variant="outline"
        disabled={state === 'opening'}
        aria-busy={state === 'opening'}
        className="shrink-0 gap-1.5"
      >
        {state === 'opening' ? (
          <Spinner label="Opening in Author" className="size-3.5" />
        ) : (
          <EditIcon aria-hidden className="size-3.5" />
        )}
        {state === 'opening' ? 'Opening…' : 'Open in Author'}
      </Button>
    </>
  );
}

function withAction(state: 'idle' | 'opening' | 'failed') {
  return (
    <div className="min-h-96 bg-po-bg p-6 text-po-dim">
      viewer renders over this surface
      <MediaViewerDialog
        media={{ kind: 'image', title: 'Platform boundary', url: DIAGRAM, sourcePath: 'charts/c01.png' }}
        onClose={() => undefined}
        review={<AuthorAction state={state} />}
      />
    </div>
  );
}

/** With Author installed, its Open in Author button sits at the end of the footer; the body stays pan and zoom. */
export const WithReview = { render: () => withAction('idle') };
export const WithReviewOpening = { render: () => withAction('opening') };
export const WithReviewFailed = { render: () => withAction('failed') };
