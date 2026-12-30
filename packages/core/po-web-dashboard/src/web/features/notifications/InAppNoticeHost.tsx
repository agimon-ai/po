import { useT } from '@agimon-ai/po-core/web';
import {
  Button,
  Toast,
  ToastAction,
  ToastClose,
  ToastDescription,
  ToastProvider,
  ToastTitle,
  ToastViewport,
} from '@agimon-ai/po-web-components';

import {
  dismissInAppNotice,
  navigateFromNotice,
  useInAppNotices,
  type InAppNotice,
} from '../../stores/inAppNoticeStore';

export interface InAppNoticeHostProps {
  /** Optional controlled notices for Storybook / testing; defaults to the live store. */
  readonly notices?: readonly InAppNotice[];
  readonly onReview?: (notice: InAppNotice) => void;
  readonly onDismiss?: (id: string) => void;
}

/**
 * Accessible in-app notice host built on Radix Toast (`@agimon-ai/po-web-components`).
 * Pauses on hover/blur, announces politely without stealing keyboard focus, and routes Review clicks.
 */
export function InAppNoticeHost({ notices: controlled, onReview, onDismiss }: InAppNoticeHostProps) {
  const t = useT();
  const store = useInAppNotices();
  const notices = controlled ?? store.notices;

  const handleDismiss = (id: string) => {
    if (onDismiss) onDismiss(id);
    else dismissInAppNotice(id);
  };

  const handleReview = (notice: InAppNotice) => {
    if (onReview) {
      onReview(notice);
    } else if (notice.sessionId) {
      navigateFromNotice({
        sessionId: notice.sessionId,
        ...(notice.ref ? { ref: notice.ref } : {}),
        eventKey: notice.eventKey,
      });
    }
    handleDismiss(notice.id);
  };

  return (
    <ToastProvider swipeDirection="right" duration={8_000}>
      {notices.map((notice) => (
        <Toast
          key={notice.id}
          open={true}
          tone={notice.tone ?? 'accent'}
          onOpenChange={(open) => {
            if (!open) handleDismiss(notice.id);
          }}
        >
          <div className="min-w-0 flex-1 space-y-1">
            <ToastTitle>{notice.title}</ToastTitle>
            {notice.body ? <ToastDescription>{notice.body}</ToastDescription> : null}
          </div>
          {notice.sessionId ? (
            <ToastAction altText={notice.actionLabel ?? t('notification.action.review', 'Review')} asChild>
              <Button size="sm" variant="outline" onClick={() => handleReview(notice)}>
                {notice.actionLabel ?? t('notification.action.review', 'Review')}
              </Button>
            </ToastAction>
          ) : null}
          <ToastClose />
        </Toast>
      ))}
      <ToastViewport />
    </ToastProvider>
  );
}
