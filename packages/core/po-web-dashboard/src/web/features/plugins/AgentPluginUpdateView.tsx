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
  DialogTrigger,
  SettingsCard,
} from '@agimon-ai/po-web-components';

export interface AgentPluginUpdateReview {
  installedVersion: string;
  version: string;
  scopeLabel: string;
  origin: string;
}

/** Display only. The container freezes the exact candidate pin and owns its confirmation. */
export function AgentPluginUpdateView({
  name,
  installedVersion,
  version,
  review,
  busy,
  disabled,
  error,
  onReview,
  onCancel,
  onConfirm,
}: {
  name: string;
  installedVersion: string;
  version: string;
  review?: AgentPluginUpdateReview;
  busy?: boolean;
  disabled?: boolean;
  error?: string;
  onReview: () => void;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const t = useT();
  return (
    <Dialog open={review !== undefined} onOpenChange={(open) => (open ? onReview() : onCancel())}>
      <SettingsCard>
        <div className="flex flex-wrap items-center justify-between gap-4 px-5 py-4">
          <div className="flex min-w-0 flex-col gap-1">
            <h2 className="text-lg font-semibold text-po-hi">
              {t('webDashboard.plugins.update.available', 'Version {version} is available', { version })}
            </h2>
            <p className="text-base text-po-dim">
              {t(
                'webDashboard.plugins.update.installedNote',
                'Installed: {version}. It stays on this version until you update.',
                { version: installedVersion },
              )}
            </p>
          </div>
          <DialogTrigger asChild>
            <Button variant="primary" disabled={disabled || busy}>
              {t('webDashboard.plugins.update.review', 'Review update')}
            </Button>
          </DialogTrigger>
        </div>
      </SettingsCard>
      {review ? (
        <DialogContent width="md">
          <DialogHeader>
            <div className="flex min-w-0 flex-col gap-1">
              <DialogTitle>{t('webDashboard.plugins.update.title', 'Update {name}?', { name })}</DialogTitle>
              <DialogDescription>
                {t('webDashboard.plugins.update.scope', 'On {scope} · From {origin}', {
                  scope: review.scopeLabel,
                  origin: review.origin,
                })}
              </DialogDescription>
            </div>
          </DialogHeader>
          <DialogBody className="gap-4">
            <dl className="grid grid-cols-2 gap-4">
              <div className="flex flex-col gap-1">
                <dt className="text-sm text-po-dim">{t('webDashboard.plugins.update.installed', 'Installed')}</dt>
                <dd className="text-lg font-semibold text-po-hi">{review.installedVersion}</dd>
              </div>
              <div className="flex flex-col gap-1">
                <dt className="text-sm text-po-dim">{t('webDashboard.plugins.update.reviewed', 'Reviewed update')}</dt>
                <dd className="text-lg font-semibold text-po-hi">{review.version}</dd>
              </div>
            </dl>
            <p className="text-base leading-relaxed text-po-text">
              {t(
                'webDashboard.plugins.update.verify',
                'Po will verify this exact release before replacing the installed version. If verification fails, version {version} stays in place.',
                { version: review.installedVersion },
              )}
            </p>
            <p className="text-base leading-relaxed text-po-dim">
              {t(
                'webDashboard.plugins.update.sameScope',
                'Where this plugin loads stays the same. This update does not turn it on anywhere else.',
              )}
            </p>
            {error ? (
              <p role="alert" className="text-base text-po-red">
                {error}
              </p>
            ) : null}
          </DialogBody>
          <DialogFooter className="justify-end px-4 pb-4">
            <Button variant="ghost" disabled={busy} onClick={onCancel}>
              {t('webDashboard.common.cancel', 'Cancel')}
            </Button>
            <Button variant="primary" loading={busy} disabled={disabled || Boolean(error)} onClick={onConfirm}>
              {t('webDashboard.plugins.update.confirm', 'Update to {version}', { version: review.version })}
            </Button>
          </DialogFooter>
        </DialogContent>
      ) : null}
    </Dialog>
  );
}
