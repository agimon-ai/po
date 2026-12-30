import { useT } from '@agimon-ai/po-core/web';
import { EmptyState, MessageIcon } from '@agimon-ai/po-web-components';
import { useNavigate } from '@tanstack/react-router';

/** Shown instead of endless loading when a session cannot start without a model. */
export function SessionModelMissing() {
  const t = useT();
  const navigate = useNavigate();
  return (
    <EmptyState
      data-testid="session-model-missing"
      size="page"
      icon={<MessageIcon />}
      title={t('webDashboard.session.modelMissingTitle', 'This session needs a model')}
      description={t(
        'webDashboard.session.modelMissingDetail',
        'Po needs a connected model before it can answer. An owner or admin can add one in Settings.',
      )}
      action={{
        label: t('webDashboard.setup.modelMissingTitle', 'Connect a model'),
        testId: 'session-connect-model',
        onAction: () =>
          void navigate({ to: '/settings/$section', params: { section: 'providers' }, hash: 'chat-models' }),
      }}
    />
  );
}
