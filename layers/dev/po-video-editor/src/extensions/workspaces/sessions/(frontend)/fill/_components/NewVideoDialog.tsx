import { useT } from '@agimon-ai/po-core/web';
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
  Spinner,
} from '@agimon-ai/po-web-components';

import { VIDEO_TITLE_MAX_LENGTH } from '../../../../../../constants/videoSlug';
import { videoProjectSlug } from '../_lib/videoSlug';
import { CopyPathButton } from './VideoAssets';

export type NewVideoDialogState =
  | { status: 'idle' }
  | { status: 'creating' }
  | {
      status: 'error';
      code: 'project_exists' | 'invalid_title' | 'scaffold_disabled' | 'project_incomplete' | 'other';
      message: string;
    }
  | { status: 'lost_response'; slug: string }
  | { status: 'created_no_opener'; path: string; folder: string };

export interface NewVideoDialogProps {
  open: boolean;
  title: string;
  state: NewVideoDialogState;
  onTitleChange?: (title: string) => void;
  onCreate?: (title: string) => void;
  onRefreshVideos?: () => void;
  onClose?: () => void;
}

export function NewVideoDialog(props: NewVideoDialogProps) {
  const t = useT();
  if (!props.open) return null;

  const trimmed = props.title.trim();
  const slug = videoProjectSlug(trimmed);
  const canSubmit =
    props.state.status !== 'creating' &&
    trimmed.length >= 1 &&
    trimmed.length <= VIDEO_TITLE_MAX_LENGTH &&
    slug.length > 0;

  return (
    <Dialog open onOpenChange={(open) => (!open ? props.onClose?.() : undefined)}>
      <DialogContent>
        {props.state.status === 'created_no_opener' ? (
          <>
            <DialogHeader>
              <DialogTitle className="text-base">
                {t('videoEditor.projectCreatedTitle', 'Video project created')}
              </DialogTitle>
            </DialogHeader>
            <DialogBody>
              <DialogDescription>
                {t(
                  'videoEditor.projectCreatedNoOpener',
                  'This host cannot open the composition automatically. Copy the path below or open it from Artifacts > Videos.',
                )}
              </DialogDescription>
              <div className="flex items-center justify-between gap-2 rounded border border-po-border bg-po-bg px-3 py-2">
                <code className="min-w-0 flex-1 truncate font-mono text-xs text-po-hi">{props.state.path}</code>
                <CopyPathButton value={props.state.path} />
              </div>
            </DialogBody>
            <DialogFooter className="flex-wrap justify-end px-3 pb-3 sm:px-4 sm:pb-4">
              <Button type="button" variant="primary" size="sm" onClick={props.onClose}>
                {t('videoEditor.done', 'Done')}
              </Button>
            </DialogFooter>
          </>
        ) : props.state.status === 'lost_response' ? (
          <>
            <DialogHeader>
              <DialogTitle className="text-base">
                {t('videoEditor.createLostTitle', 'Creation response lost')}
              </DialogTitle>
            </DialogHeader>
            <DialogBody>
              <DialogDescription>
                {t(
                  'videoEditor.createLostBody',
                  'Creation response lost. Refresh Videos to check if videos/{slug}/ was created before retrying.',
                  { slug: props.state.slug },
                )}
              </DialogDescription>
            </DialogBody>
            <DialogFooter className="flex-wrap justify-end px-3 pb-3 sm:px-4 sm:pb-4">
              <Button type="button" variant="outline" size="sm" onClick={props.onClose}>
                {t('videoEditor.close', 'Close')}
              </Button>
              {props.onRefreshVideos ? (
                <Button type="button" variant="primary" size="sm" onClick={props.onRefreshVideos}>
                  {t('videoEditor.refreshVideos', 'Refresh Videos')}
                </Button>
              ) : null}
            </DialogFooter>
          </>
        ) : (
          <form
            onSubmit={(event) => {
              event.preventDefault();
              if (canSubmit) props.onCreate?.(trimmed);
            }}
          >
            <DialogHeader>
              <DialogTitle className="text-base">{t('videoEditor.newVideo', 'New video')}</DialogTitle>
            </DialogHeader>
            <DialogBody className="flex flex-col gap-2">
              <DialogDescription>
                {t('videoEditor.newVideoDesc', 'Creates a HyperFrames starter project in Session artifacts.')}
              </DialogDescription>
              <label className="text-xs font-medium text-po-hi" htmlFor="po-new-video-title">
                {t('videoEditor.videoTitleLabel', 'Title')}
              </label>
              <Input
                id="po-new-video-title"
                value={props.title}
                maxLength={VIDEO_TITLE_MAX_LENGTH}
                disabled={props.state.status === 'creating'}
                placeholder={t('videoEditor.videoTitlePlaceholder', 'Launch teaser')}
                onChange={(event) => props.onTitleChange?.(event.currentTarget.value)}
              />
              <p className="font-mono text-xs text-po-dim">
                {slug
                  ? t('videoEditor.destinationPreview', 'Session artifacts / videos/{slug}/', { slug })
                  : t('videoEditor.destinationPreviewEmpty', 'Session artifacts / videos/<slug>/')}
              </p>
              {props.state.status === 'error' ? (
                <p role="alert" className="text-xs text-po-red">
                  {props.state.message}
                </p>
              ) : null}
            </DialogBody>
            <DialogFooter className="flex-wrap justify-end px-3 pb-3 sm:px-4 sm:pb-4">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={props.state.status === 'creating'}
                onClick={props.onClose}
              >
                {t('videoEditor.cancel', 'Cancel')}
              </Button>
              <Button type="submit" variant="primary" size="sm" disabled={!canSubmit}>
                {props.state.status === 'creating' ? (
                  <>
                    <Spinner /> {t('videoEditor.creating', 'Creating...')}
                  </>
                ) : (
                  t('videoEditor.createVideo', 'Create video')
                )}
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
