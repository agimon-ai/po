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
} from '@agimon-ai/po-web-components';
import { useEffect, useRef, useState } from 'react';

import {
  installReviewedRuntime,
  readReviewedRuntime,
  type ReviewedRuntimeReview,
} from '../../lib/pluginMarketplaceApi';
import { CloudPluginInstallDialog } from './CloudPluginInstallDialog';

/** No write happens while loading or closing a review. Approval belongs to one exact returned release. */
export function ReviewedRuntimeInstall({
  release,
  organization,
  onClose,
  onInstalled,
}: {
  release: string;
  organization: string;
  onClose: () => void;
  onInstalled: () => void;
}) {
  const t = useT();
  const previousFocus = useRef(typeof document === 'undefined' ? null : document.activeElement);
  const generation = useRef(0);
  const writing = useRef(false);
  const [state, setState] = useState<{
    release: string;
    review?: ReviewedRuntimeReview;
    error?: string;
    installing?: boolean;
  }>({ release });

  useEffect(() => {
    const token = ++generation.current;
    void readReviewedRuntime(release).then((result) => {
      if (token !== generation.current) return;
      setState(
        result.ok && result.value.organization === organization
          ? { release, review: result.value }
          : {
              release,
              error: result.ok
                ? t(
                    'webDashboard.plugins.reviewed.otherOrganization',
                    'This review belongs to another organization. Reload Plugins to review it again.',
                  )
                : result.error,
            },
      );
    });
    return () => {
      generation.current++;
    };
  }, [release, organization]);

  const close = () => {
    if (writing.current) return;
    generation.current++;
    onClose();
  };
  const review = state.release === release && state.review?.organization === organization ? state.review : undefined;
  const error = state.release === release ? state.error : undefined;

  const install = async () => {
    if (!review || writing.current) return;
    writing.current = true;
    const token = generation.current;
    setState({ release, review, installing: true });
    const result = await installReviewedRuntime(review);
    writing.current = false;
    if (token !== generation.current) return;
    if (result.ok) onInstalled();
    else
      setState({
        release,
        error: t(
          'webDashboard.plugins.reviewed.installFailed',
          '{error} Close this dialog and review the plugin again.',
          {
            error: result.error,
          },
        ),
      });
  };

  return review ? (
    <CloudPluginInstallDialog
      name={review.name}
      version={review.version}
      publisher={review.publisher}
      description={review.description}
      organization={review.organizationName ?? t('webDashboard.plugins.reviewed.thisOrganization', 'this organization')}
      pending={state.installing}
      returnFocusTo={previousFocus.current}
      onClose={close}
      onInstall={() => void install()}
    />
  ) : (
    <Dialog open onOpenChange={(open) => !open && close()}>
      <DialogContent
        width="md"
        aria-describedby={undefined}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          if (previousFocus.current instanceof HTMLElement && previousFocus.current.isConnected)
            previousFocus.current.focus();
        }}
      >
        <DialogHeader>
          <DialogTitle>{t('webDashboard.plugins.reviewed.title', 'Review cloud plugin')}</DialogTitle>
        </DialogHeader>
        <DialogBody>
          {error ? (
            <p role="alert" className="text-base text-po-red">
              {error}
            </p>
          ) : (
            <DialogDescription role="status">
              {t('webDashboard.plugins.reviewed.reading', 'Reading this release’s permissions from Po cloud.')}
            </DialogDescription>
          )}
        </DialogBody>
        <DialogFooter className="justify-end px-4 pb-4">
          <Button variant="ghost" onClick={close}>
            {t('webDashboard.common.cancel', 'Cancel')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
