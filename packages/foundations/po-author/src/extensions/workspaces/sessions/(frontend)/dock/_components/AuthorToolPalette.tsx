import { useT } from '@agimon-ai/po-core/web';
import { BoxIcon, Button, EditIcon, HandIcon, MessageIcon } from '@agimon-ai/po-web-components';

import type { AuthorDocumentKind, AuthorToolMode } from '../../_lib/authorViewportTypes';
import { setAuthorToolMode } from '../../_lib/authorWorkspaceStore';
/** One tool tile. An active annotation tool is the person's mark (rose); an active view tool is Po's jade. */
export function authorToolClassName(active: boolean, annotates: boolean): string {
  const tone = !active
    ? 'border-po-border-soft bg-po-panel text-po-dim'
    : annotates
      ? 'border-po-edge-magenta bg-po-tint-magenta font-semibold text-po-magenta hover:text-po-magenta'
      : 'border-po-edge-green bg-po-tint-green font-semibold text-po-green hover:text-po-green';
  return `h-auto min-h-11 min-w-11 flex-col gap-1 rounded-md px-1 py-2 text-base [@media(pointer:fine)]:min-h-8 ${tone}`;
}

export function AuthorToolPalette({
  sessionId,
  path,
  kind,
  activeTool,
}: {
  sessionId: string;
  path: string;
  kind: AuthorDocumentKind;
  activeTool: AuthorToolMode;
}) {
  const t = useT();
  // Text is marked by selecting it, dragging over a passage, or clicking a paragraph (reading view) or line (source).
  const text = kind === 'markdown' || kind === 'text';
  // A story runs live, so its view tool hands the pointer to the page: Interact, lit for Select too.
  const story = kind === 'story-preview';
  // Spreadsheets and slides take notes on a cell or slide directly, so Region and Comment would do nothing there.
  const structured = kind === 'csv' || kind === 'xlsx' || kind === 'pptx';
  const tools = [
    ...(['image', 'pdf', 'video', 'story-preview'].includes(kind)
      ? [
          {
            label: story ? t('author.ui.interact', 'Interact') : t('author.ui.pan', 'Pan'),
            Icon: HandIcon,
            action: () => setAuthorToolMode(sessionId, path, story ? 'pan' : activeTool === 'pan' ? 'select' : 'pan'),
            active: activeTool === 'pan' || (story && activeTool === 'select'),
            annotates: false,
          },
        ]
      : []),
    // A rendered HTML page scrolls itself, so it gets Draw without Pan.
    ...(['image', 'pdf', 'video', 'story-preview', 'html'].includes(kind)
      ? [
          {
            label: t('author.ui.draw', 'Draw'),
            Icon: EditIcon,
            action: () => setAuthorToolMode(sessionId, path, activeTool === 'draw' ? 'select' : 'draw'),
            active: activeTool === 'draw',
            annotates: true,
          },
        ]
      : []),
    ...(structured
      ? []
      : [
          {
            label: t('author.ui.region', 'Region'),
            Icon: BoxIcon,
            action: () => setAuthorToolMode(sessionId, path, activeTool === 'mark' ? 'select' : 'mark'),
            active: activeTool === 'mark',
            annotates: true,
          },
          {
            label: t('author.ui.comment', 'Comment'),
            Icon: MessageIcon,
            action: () => setAuthorToolMode(sessionId, path, activeTool === 'comment' ? 'select' : 'comment'),
            active: activeTool === 'comment',
            annotates: true,
          },
        ]),
  ];
  return (
    <section data-testid="author-tool-palette" className="space-y-2">
      <h3 className="sr-only">{t('author.ui.tools', 'Tools')}</h3>
      {tools.length ? (
        <div className="grid grid-cols-4 gap-1.5">
          {tools.map((tool) => (
            <Button
              key={tool.label}
              size="md"
              variant="outline"
              aria-label={
                tool.label === t('author.ui.region', 'Region') ? t('author.ui.markRegion', 'mark region') : tool.label
              }
              aria-pressed={tool.active}
              onClick={tool.action}
              className={authorToolClassName(tool.active === true, tool.annotates === true)}
            >
              <tool.Icon aria-hidden="true" className="size-5" />
              <span className="text-sm">{tool.label}</span>
            </Button>
          ))}
        </div>
      ) : null}
      <p className="text-base leading-normal text-po-dim sm:text-sm">
        {structured ? (
          t('author.ui.markACellOrSlide', 'Mark a cell or slide.')
        ) : story ? (
          activeTool === 'mark' ? (
            t(
              'author.ui.dragOverWhatYouMeanPoCapturesTheElementYourBoxCovers',
              'Drag over what you mean. Po captures the element your box covers best.',
            )
          ) : activeTool === 'comment' ? (
            t(
              'author.ui.hoverToHighlightAnElementThenClickToMarkIt',
              'Hover to highlight an element, then click to mark it.',
            )
          ) : activeTool === 'draw' ? (
            t(
              'author.ui.drawALocationMarkThenEnterFeedbackTextMarksNeverEditThe',
              'Draw a location mark, then enter feedback text. Marks never edit the source.',
            )
          ) : (
            t(
              'author.ui.useTheStoryNormallyClickTypeScrollChooseCommentOrRegionTo',
              'Use the story normally: click, type, scroll. Choose Comment or Region to mark it.',
            )
          )
        ) : activeTool === 'draw' ? (
          t(
            'author.ui.drawALocationMarkThenEnterFeedbackTextMarksNeverEditThe',
            'Draw a location mark, then enter feedback text. Marks never edit the source.',
          )
        ) : activeTool === 'pan' ? (
          <>
            <span className="[@media(pointer:coarse)]:hidden">
              {t(
                'author.ui.dragToPanPinchToZoomUseFitToResetTheView',
                'Drag to pan; pinch to zoom. Use Fit to reset the view.',
              )}
            </span>
            <span className="hidden [@media(pointer:coarse)]:inline">
              {t(
                'author.ui.pinchToZoomDragToMoveDoubleTapToReset',
                'Pinch to zoom. Drag to move. Double-tap to reset.',
              )}
            </span>
          </>
        ) : activeTool === 'mark' ? (
          text ? (
            t(
              'author.ui.dragOverThePassageYouWantToMarkChooseRegionAgainTo',
              'Drag over the passage you want to mark. Choose Region again to stop.',
            )
          ) : (
            t('author.ui.dragOverTheDocumentToMarkARegion', 'Drag over the document to mark a region.')
          )
        ) : activeTool === 'comment' ? (
          text ? (
            t(
              'author.ui.clickAParagraphOrLineToCommentOnItChooseCommentAgain',
              'Click a paragraph or line to comment on it. Choose Comment again to stop.',
            )
          ) : (
            t('author.ui.clickTheDocumentToPlaceACommentPin', 'Click the document to place a comment pin.')
          )
        ) : text ? (
          t(
            'author.ui.selectEditsTextChooseRegionOrCommentToNoteAPassage',
            'Select edits the text. Choose Region or Comment to note a passage.',
          )
        ) : (
          t(
            'author.ui.chooseRegionToDragAnAreaOrCommentToPlaceAPoint',
            'Choose Region to drag an area, or Comment to place a point.',
          )
        )}
      </p>
    </section>
  );
}
