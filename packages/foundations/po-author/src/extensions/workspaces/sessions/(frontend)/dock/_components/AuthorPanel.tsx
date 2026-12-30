import { useT } from '@agimon-ai/po-core/web';
import type { WebPluginSlotProps } from '@agimon-ai/po-core/web';
import { EditIcon, EmptyState } from '@agimon-ai/po-web-components';
import { useStore } from '@tanstack/react-store';

import { AuthorAnnotationStatusContainer } from '../../_components/AuthorAnnotationStatusContainer';
import { autonomousVoiceGridVisible } from '../../_components/AuthorGridOverlay';
import { authorGrid } from '../../_lib/authorGrid';
import { authorWorkspace, authorDocumentAnnotations, normalizeAuthorPath } from '../../_lib/authorWorkspaceStore';
import { AuthorFeedbackControls } from './AuthorFeedbackControls';
import { AuthorRequestLog } from './AuthorRequestLog';
import { AuthorToolPalette } from './AuthorToolPalette';

export function AuthorPanel({
  sessionId,
  submitCapture,
  statuses,
  renderSlot,
  renderSessionActivity,
}: WebPluginSlotProps) {
  const t = useT();
  const documents = useStore(authorWorkspace.store, (state) => {
    if (sessionId === null) return [];
    const prefix = `${sessionId}\n`;
    return Object.entries(state.documents)
      .filter(([key]) => key.startsWith(prefix))
      .map(([, document]) => document);
  });
  const workspace = useStore(authorWorkspace.store, (state) =>
    sessionId === null ? undefined : state.sessions[sessionId],
  );
  const grid = useStore(authorGrid.store, (state) => (sessionId === null ? undefined : state.sessions[sessionId]));
  const focused = documents.find((document) => document.path === workspace?.focusedDocument?.path);
  const focusedPath = workspace?.focusedDocument?.path;
  const requests = (workspace?.requests ?? []).filter(
    (request) => focusedPath === undefined || request.documentPath === focusedPath,
  );
  const drafts = useStore(authorWorkspace.store, (state) =>
    authorDocumentAnnotations(sessionId, focusedPath ?? '', state),
  );
  const activity =
    sessionId !== null &&
    focusedPath !== undefined &&
    requests.some((request) => request.status === 'REQUESTED' || request.status === 'CHANGING')
      ? (renderSessionActivity?.() ?? null)
      : null;
  return (
    <section data-testid="author-panel" className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="min-h-0 flex-1 overflow-y-auto p-3">
        <div className="flex flex-col gap-3">
          <div data-testid="author-preview-providers" className="empty:hidden">
            {renderSlot('author.preview-provider')}
          </div>
          {sessionId !== null && workspace !== undefined && focused !== undefined ? (
            <>
              <AuthorToolPalette
                sessionId={sessionId}
                path={focused.path}
                kind={focused.kind}
                activeTool={workspace.toolsByDocument[normalizeAuthorPath(focused.path)] ?? 'select'}
              />
              <h2 className="border-t border-po-border-soft pt-3 text-lg font-semibold text-po-hi">
                {t('author.ui.annotations', 'Annotations')}
              </h2>
              <p className="text-base leading-normal text-po-dim sm:text-sm">
                {focused.kind === 'markdown' || focused.kind === 'text'
                  ? t(
                      'author.ui.chooseRegionOrCommentMarkAPassageAddFeedbackThenSubmitHere',
                      'Choose Region or Comment, mark a passage, add feedback, then submit here.',
                    )
                  : t(
                      'author.ui.dragARegionOrPlaceAPointAddFeedbackThenSubmitHere',
                      'Drag a region or place a point, add feedback, then submit here.',
                    )}{' '}
                {t('author.ui.requestsQueueWhileTheAgentIsWorking', 'Requests queue while the agent is working.')}{' '}
              </p>
              {focused.kind === 'video' ? (
                <p className="text-base text-po-dim sm:text-sm">
                  {t(
                    'author.ui.annotationsReferenceVideoFramesTheyDoNotSaveChangesToTheSource',
                    'Annotations reference video frames. They do not save changes to the source video.',
                  )}
                </p>
              ) : null}
              {autonomousVoiceGridVisible(statuses) && grid !== undefined ? (
                <div
                  data-testid="author-grid-snapshot"
                  className="rounded border border-po-red/40 bg-po-red/5 p-2 text-base text-po-dim"
                >
                  <strong className="text-po-red">{t('author.ui.voiceGridCoordinates', 'VOICE GRID A1–H8')}</strong>
                  <p className="mt-1 truncate">
                    {t('author.ui.token', 'token')} {grid.geometryToken}
                  </p>
                </div>
              ) : null}
              {/* Not `hidden sm:block`: every plugin sheet repeats `.hidden`, and a later sheet beats this one's `sm:block`. */}
              <div className="max-sm:hidden">
                <AuthorFeedbackControls
                  key={focused.path}
                  sessionId={sessionId}
                  document={focused}
                  drafts={drafts}
                  submitCapture={submitCapture}
                />
              </div>
            </>
          ) : null}
          {focusedPath === undefined && requests.length === 0 ? (
            <EmptyState
              data-testid="author-panel-empty"
              size="panel"
              icon={<EditIcon />}
              title={t('author.ui.noDocumentOpen', 'No document open')}
              description={t(
                'author.ui.openAFileFromAToolCardOrArtifactsThenMarkIt',
                'Open a file from a tool card or Artifacts, then mark it up here. Po reads your notes when you submit.',
              )}
            />
          ) : (
            <div className={focused === undefined ? undefined : 'border-t border-po-border-soft pt-3'}>
              {sessionId === null ? null : (
                <div className="mb-3 empty:hidden">
                  <AuthorAnnotationStatusContainer sessionId={sessionId} path={focusedPath} />
                </div>
              )}
              <AuthorRequestLog requests={requests} />
            </div>
          )}
        </div>
      </div>
      {activity === null ? null : (
        <footer data-testid="author-session-activity" className="shrink-0 border-t border-po-border bg-po-rail p-3">
          {activity}
        </footer>
      )}
    </section>
  );
}
