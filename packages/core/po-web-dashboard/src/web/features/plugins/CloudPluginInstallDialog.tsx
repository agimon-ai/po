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
import { useRef } from 'react';

export interface CloudPluginInstallDialogProps {
  name: string;
  version: string;
  publisher: string;
  organization: string;
  description: string;
  pending?: boolean;
  returnFocusTo?: Element | null;
  onClose: () => void;
  onInstall: () => void;
}

/** The approved permission review. Its container owns release validation and the actual write. */
export function CloudPluginInstallDialog({
  name,
  version,
  publisher,
  organization,
  description,
  pending,
  returnFocusTo,
  onClose,
  onInstall,
}: CloudPluginInstallDialogProps) {
  const t = useT();
  const previousFocus = useRef(returnFocusTo ?? (typeof document === 'undefined' ? null : document.activeElement));
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        width="md"
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          if (previousFocus.current instanceof HTMLElement && previousFocus.current.isConnected)
            previousFocus.current.focus();
        }}
      >
        <DialogHeader>
          <div className="flex min-w-0 flex-col gap-1">
            <DialogTitle>{t('webDashboard.plugins.cloudInstall.title', 'Install {name}?', { name })}</DialogTitle>
            <DialogDescription>
              {t('webDashboard.plugins.cloudInstall.version', 'Version {version} · Published by {publisher}', {
                version,
                publisher,
              })}
            </DialogDescription>
          </div>
        </DialogHeader>
        <DialogBody className="gap-4">
          <p className="text-base leading-relaxed">{description}</p>
          <div className="flex flex-col gap-1">
            <h2 className="text-base font-semibold text-po-hi">
              {t('webDashboard.plugins.cloudInstall.availableTo', 'Available to {organization}', { organization })}
            </h2>
            <p className="text-base leading-relaxed text-po-dim">
              {t(
                'webDashboard.plugins.cloudInstall.everyone',
                'Everyone in this organization can use this plugin in cloud sessions.',
              )}
            </p>
          </div>
          <section className="flex flex-col gap-2" aria-labelledby="cloud-plugin-permission-title">
            <h2 id="cloud-plugin-permission-title" className="text-base font-semibold text-po-hi">
              {t('webDashboard.plugins.cloudInstall.allow', 'Allow this plugin to')}
            </h2>
            <ul className="list-disc space-y-1 pl-5 text-base leading-relaxed">
              <li>{t('webDashboard.plugins.cloudInstall.feedback', 'Ask people for feedback in their sessions')}</li>
            </ul>
          </section>
          <div className="flex flex-col gap-2 rounded border border-po-border bg-po-deep p-3">
            <h2 className="text-base font-semibold text-po-hi">
              {t('webDashboard.plugins.cloudInstall.screensTitle', 'About plugin screens')}
            </h2>
            <p className="text-base leading-relaxed text-po-dim">
              {t(
                'webDashboard.plugins.cloudInstall.screensBody',
                'This plugin’s screens run inside signed-in Po web. They can access what you can access there. Install only code you trust.',
              )}
            </p>
          </div>
          <p className="text-sm leading-relaxed text-po-dim">
            {t(
              'webDashboard.plugins.cloudInstall.reviewed',
              'This exact release was manually reviewed. It stays on version {version} until you choose to update it.',
              { version },
            )}
          </p>
        </DialogBody>
        <DialogFooter className="justify-end px-4 pb-4">
          <Button variant="ghost" disabled={pending} onClick={onClose}>
            {t('webDashboard.common.cancel', 'Cancel')}
          </Button>
          <Button variant="primary" loading={pending} onClick={onInstall}>
            {t('webDashboard.plugins.install', 'Install')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
