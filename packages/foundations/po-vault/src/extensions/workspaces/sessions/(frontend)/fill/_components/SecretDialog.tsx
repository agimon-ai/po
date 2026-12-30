import { useT } from '@agimon-ai/po-core/web';
import {
  Button,
  Checkbox,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  EmptyState,
  Input,
  Label,
  LockIcon,
  OptionLabel,
  OptionRow,
  PlusIcon,
  Spinner,
} from '@agimon-ai/po-web-components';

import type { SecretDraftField, SecretPickerViewProps } from '../../../../../../types/vaultSecrets';
import { secretReference } from '../_lib/secretModel';

export interface SecretDialogProps extends SecretPickerViewProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

const fields = (
  t: ReturnType<typeof useT>,
): Record<SecretDraftField, { label: string; hint?: string; secret?: boolean }> => ({
  name: { label: t('vault.ui.name', 'Name') },
  value: { label: t('vault.ui.secret', 'Secret'), secret: true },
  sites: {
    label: t('vault.ui.sites', 'Sites'),
    hint: t('vault.ui.sitesHint', 'Where Po may type it, such as github.com. Separate several with commas.'),
  },
  plugin: {
    label: t('vault.ui.verifyPlugin', 'Plugin package (optional)'),
    hint: t(
      'vault.ui.verifyPluginHint',
      'Allow this plugin to send the secret as a bearer token to the HTTPS site above for verification without another prompt in Default and environments that inherit it.',
    ),
  },
  iosApps: {
    label: t('vault.ui.iphoneAppsOptional', 'iPhone apps (optional)'),
    hint: t('vault.ui.iosAppsHint', 'App bundle ids, such as com.example.app.'),
  },
  macApps: {
    label: t('vault.ui.macAppsOptional', 'Mac apps (optional)'),
    hint: t('vault.ui.macAppsHint', 'App bundle ids, such as com.example.desktop.'),
  },
});

/**
 * The composer's secret picker: attach a saved secret by name, or save a new one and attach it.
 *
 * DESIGN PATTERNS:
 * - Calm by default: picking is the main act, so the rows carry it and "New secret" stays quiet
 *   until there is nothing to pick. Saving is the one jade action in the add form.
 * - The copy says what the agent gets (a name) and where Po will type the value (only the listed
 *   sites and apps), because that is the whole promise of the feature.
 *
 * AVOID:
 * - Showing or echoing a value anywhere, including after a failed save.
 */
export function SecretDialog({
  open,
  onOpenChange,
  secrets,
  error,
  account,
  mode,
  draft,
  draftError,
  shareNew,
  busy,
  onPick,
  onAdd,
  onBack,
  onDraftChange,
  onShareNewChange,
  onSubmit,
  onRetry,
}: SecretDialogProps) {
  const t = useT();
  const field = (name: SecretDraftField) => {
    const { label, hint, secret } = fields(t)[name];
    const message = draftError?.field === name ? draftError.message : undefined;
    const help =
      name === 'name'
        ? t('vault.ui.referenceHint', 'Prompts use it as {reference}.', {
            reference: secretReference(draft.name || 'NAME'),
          })
        : hint;
    const describedBy = message ? `secret-${name}-error` : help ? `secret-${name}-hint` : undefined;
    return (
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={`secret-${name}`}>{label}</Label>
        <Input
          id={`secret-${name}`}
          type={secret ? 'password' : 'text'}
          className={secret ? undefined : 'font-mono'}
          autoComplete={secret ? 'new-password' : 'off'}
          spellCheck={false}
          value={draft[name] ?? ''}
          disabled={busy}
          aria-invalid={message ? true : undefined}
          aria-describedby={describedBy}
          onChange={(event) => onDraftChange(name, event.target.value)}
        />
        {message ? (
          <p id={`secret-${name}-error`} role="alert" className="text-sm text-po-red">
            {message}
          </p>
        ) : help ? (
          <p id={`secret-${name}-hint`} className="text-sm text-po-dim">
            {help}
          </p>
        ) : null}
      </div>
    );
  };

  const list = error ? (
    <div className="flex items-center justify-between gap-3">
      <p role="alert" className="text-sm text-po-red">
        {error}
      </p>
      <Button onClick={onRetry}>{t('vault.ui.tryAgain', 'Try again')}</Button>
    </div>
  ) : secrets === undefined ? (
    <Spinner label={t('vault.ui.loadingSecrets', 'Loading secrets')} />
  ) : secrets.length === 0 ? (
    <EmptyState
      title={t('vault.ui.noSavedSecrets', 'No saved secrets')}
      description={t('vault.ui.emptyPickerDescription', 'Save a password or key once, then attach it to any prompt.')}
    />
  ) : (
    <div role="list" className="flex max-h-72 flex-col overflow-y-auto">
      {secrets.map((secret) => (
        <div role="listitem" key={secret.name}>
          <OptionRow
            density="compact"
            data-testid={`secret-pick-${secret.name}`}
            className="w-full text-po-text hover:bg-po-tint-blue"
            onClick={() => onPick(secret.name)}
          >
            <LockIcon className="h-3 w-3 shrink-0 text-po-dim" />
            <OptionLabel density="compact" className="font-mono">
              {secret.name}
            </OptionLabel>
            {secret.shared ? (
              <span className="ml-auto text-xs text-po-dim">{t('vault.ui.shared', 'Shared')}</span>
            ) : null}
          </OptionRow>
        </div>
      ))}
    </div>
  );

  return (
    <Dialog open={open} onOpenChange={(next) => (busy ? undefined : onOpenChange(next))}>
      <DialogContent data-testid="secret-dialog">
        {mode === 'pick' ? (
          <>
            <DialogHeader>
              <DialogTitle>{t('vault.ui.attachASecret', 'Attach a secret')}</DialogTitle>
            </DialogHeader>
            <DialogBody className="gap-4">
              <DialogDescription>
                {t(
                  'vault.ui.pickerDescription',
                  'The agent gets its name, never the value. Po types it only on the sites and apps saved with it.',
                )}
              </DialogDescription>
              {list}
              <DialogFooter>
                <Button onClick={() => onOpenChange(false)}>{t('vault.ui.cancel', 'Cancel')}</Button>
                <Button variant={secrets?.length === 0 ? 'primary' : undefined} onClick={onAdd}>
                  <PlusIcon className="h-3 w-3" />
                  {t('vault.ui.newSecret', 'New secret')}
                </Button>
              </DialogFooter>
            </DialogBody>
          </>
        ) : (
          <form
            className="contents"
            onSubmit={(event) => {
              event.preventDefault();
              onSubmit();
            }}
          >
            <DialogHeader>
              <DialogTitle>{t('vault.ui.saveASecret', 'Save a secret')}</DialogTitle>
            </DialogHeader>
            <DialogBody className="gap-4">
              <DialogDescription>
                {shareNew && account
                  ? t(
                      'vault.ui.accountPickerSaveHintBelow',
                      'Saved encrypted in your Po account. Po types it only where you list below.',
                    )
                  : t(
                      'vault.ui.devicePickerSaveHint',
                      'Saved encrypted on this computer. Po types it only where you list below.',
                    )}
              </DialogDescription>
              {field('name')}
              {field('value')}
              {field('sites')}
              {field('plugin')}
              {field('iosApps')}
              {field('macApps')}
              {account ? (
                <div className="flex items-start gap-2">
                  <Checkbox
                    id="secret-share"
                    className="mt-0.5"
                    checked={shareNew}
                    disabled={busy}
                    aria-describedby="secret-share-hint"
                    onCheckedChange={(checked) => onShareNewChange(checked === true)}
                  />
                  <div className="flex flex-col gap-0.5">
                    <Label htmlFor="secret-share">
                      {t('vault.ui.shareWithYourAccount', 'Share with your account')}
                    </Label>
                    <p id="secret-share-hint" className="text-sm text-po-dim">
                      {t(
                        'vault.ui.accountShareHint',
                        'Every Po signed in to your account can use it, including Po Cloud.',
                      )}
                    </p>
                  </div>
                </div>
              ) : null}
              {draftError?.field === 'form' ? (
                <p role="alert" className="text-sm text-po-red">
                  {draftError.message}
                </p>
              ) : null}
              <DialogFooter>
                <Button type="button" disabled={busy} onClick={onBack}>
                  {t('vault.ui.back', 'Back')}
                </Button>
                <Button type="submit" variant="primary" disabled={busy}>
                  {busy ? t('vault.ui.savingProgress', 'Saving…') : t('vault.ui.saveAndAttach', 'Save and attach')}
                </Button>
              </DialogFooter>
            </DialogBody>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
