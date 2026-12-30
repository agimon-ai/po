import { useT } from '@agimon-ai/po-core/web';
import {
  AlertIcon,
  Badge,
  Button,
  CopyButton,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  ExternalLinkIcon,
  Input,
  SparklesIcon,
  Spinner,
} from '@agimon-ai/po-web-components';

import type { AuthMethodType, LoginEvent, LoginFlowSnapshot, LoginPromptView } from '../../types/auth';
import type { ProviderKind } from '../lib/authApi';
import { useDashboardState } from '../stores/dashboardStateStore';

export const METHOD_LABEL: Readonly<Record<AuthMethodType, string>> = { api_key: 'API key', oauth: 'OAuth' };

const linkClass = 'inline break-all decoration-po-blue/40 hover:decoration-po-blue';

function hostFromUrl(raw: string): string {
  try {
    return new URL(raw).host || raw;
  } catch {
    return raw;
  }
}

function OtherEvent({ event }: { event: LoginEvent }) {
  if (event.type === 'info') {
    return (
      <div className="flex flex-col gap-1 text-sm text-po-text">
        <span>{event.message}</span>
        {event.links?.map((link) => (
          <a key={link.url} href={link.url} target="_blank" rel="noreferrer" className={linkClass}>
            {link.label ?? link.url}
          </a>
        ))}
      </div>
    );
  }
  if (event.type === 'progress') {
    return <span className="text-sm text-po-dim">{event.message}</span>;
  }
  return null;
}

function SelectPrompt({
  prompt,
  disabled,
  onSelect,
}: {
  prompt: LoginPromptView;
  disabled: boolean;
  onSelect: (optionId: string) => void;
}) {
  return (
    <div data-testid="login-prompt" data-prompt-type={prompt.type} className="flex flex-col gap-2">
      <span className="text-sm font-medium text-po-hi">{prompt.message}</span>
      <div className="flex flex-col gap-1.5">
        {(prompt.options ?? []).map((option) => (
          <Button
            key={option.id}
            variant="outline"
            data-testid={`login-prompt-option-${option.id}`}
            disabled={disabled}
            onClick={() => onSelect(option.id)}
            className="h-auto min-h-11 flex-col items-start gap-0.5 px-3 py-2 text-left whitespace-normal focus-visible:border-po-blue/50 focus-visible:ring-0"
          >
            <span className="text-base font-medium text-po-hi">{option.label}</span>
            {option.description ? <span className="text-sm text-po-dim">{option.description}</span> : null}
          </Button>
        ))}
      </div>
    </div>
  );
}

/**
 * A provider's login, rendered from the hub's snapshots: the links and codes
 * it announced, the one question it is waiting on, and how it ended.
 */
export function LoginFlowDialog({
  flow,
  kind = 'unknown',
  targetLabel,
  busy = false,
  statusError,
  onRetryStatus,
  onAnswer,
  onCancel,
  onClose,
}: {
  flow: LoginFlowSnapshot;
  kind?: ProviderKind;
  targetLabel?: string;
  busy?: boolean;
  statusError?: string | undefined;
  onRetryStatus?: () => void;
  onAnswer: (promptId: string, value: string) => void;
  onCancel: () => void;
  onClose: () => void;
}) {
  const t = useT();
  const prompt = flow.prompt;
  const promptId = JSON.stringify([flow.id, prompt?.id]);
  const running = flow.status === 'running';
  const [value, setValue] = useDashboardState('providers/answer', '');
  const [lastPromptId, setLastPromptId] = useDashboardState('providers/prompt', promptId);
  if (lastPromptId !== promptId || (!running && value !== '')) {
    setLastPromptId(promptId);
    setValue('');
  }

  const hasValue = value.trim().length > 0;
  const promptDisabled = busy || Boolean(statusError);
  const submit = (): void => {
    if (promptDisabled || !prompt || !hasValue) return;
    onAnswer(prompt.id, value);
  };

  const authUrlEvent = [...flow.events].reverse().find((event) => event.type === 'auth_url');
  const deviceCodeEvent = [...flow.events].reverse().find((event) => event.type === 'device_code');
  const otherEvents = flow.events.filter((event) => event.type !== 'auth_url' && event.type !== 'device_code');
  const target = targetLabel || t('webDashboard.plugins.thisComputer', 'this computer');
  const isTextPrompt = running && prompt !== undefined && prompt.type !== 'select';

  const methodText =
    flow.type === 'api_key'
      ? t('webDashboard.login.method.apiKey', 'API key')
      : t('webDashboard.login.method.oauth', 'OAuth');

  const description =
    kind === 'po-feature'
      ? t(
          'webDashboard.login.poFeaturesDescription',
          'Powers Image generation, Web search, and Live Voice on {target}. Separate from your chat model providers.',
          { target },
        )
      : kind === 'model'
        ? t(
            'webDashboard.login.modelDescription',
            'AI chat model provider ({method}) for {target}. Not your Po account.',
            { method: methodText, target },
          )
        : t('webDashboard.login.providerMethod', 'AI provider sign-in, {method}. Not your Po account.', {
            method: methodText,
          });

  let outcome: { text: string; className: string } | undefined;
  if (flow.status === 'succeeded') {
    outcome = {
      text: t('webDashboard.login.succeeded', "You're signed in to {provider}. Every session can use it now.", {
        provider: flow.providerName,
      }),
      className: 'text-po-green',
    };
  } else if (flow.status === 'failed') {
    outcome = {
      text: flow.error ?? t('webDashboard.login.failed', 'Sign-in failed.'),
      className: 'text-po-red',
    };
  } else if (flow.status === 'cancelled') {
    outcome = { text: t('webDashboard.login.cancelled', 'Sign-in cancelled.'), className: 'text-po-dim' };
  }

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (next || busy) return;
        if (running) onCancel();
        else onClose();
      }}
    >
      <DialogContent width="md" data-testid="login-flow" data-status={flow.status}>
        <DialogHeader className="flex-col items-start gap-1.5">
          {kind !== 'unknown' || targetLabel ? (
            <div className="flex flex-wrap items-center gap-2">
              {kind === 'po-feature' ? (
                <Badge tone="violet" size="sm">
                  <SparklesIcon aria-hidden className="size-3" />
                  {t('webDashboard.settings.providers.jumpPoFeatures', 'Po features')}
                </Badge>
              ) : kind === 'model' ? (
                <Badge tone="green" size="sm">
                  {t('webDashboard.login.chatModelBadge', 'Chat model provider')}
                </Badge>
              ) : null}
              {targetLabel ? (
                <Badge tone="neutral" size="sm">
                  {targetLabel}
                </Badge>
              ) : null}
            </div>
          ) : null}
          <DialogTitle>
            {t('webDashboard.login.title', 'Sign in to {provider}', { provider: flow.providerName })}
          </DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>

        <DialogBody className="flex flex-col gap-4">
          {statusError ? (
            <div
              role="alert"
              data-testid="login-flow-status-error"
              className="flex flex-wrap items-center justify-between gap-2.5 rounded-lg border border-po-edge-red bg-po-tint-red px-3 py-2.5"
            >
              <div className="flex min-w-0 flex-1 items-start gap-2">
                <AlertIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-po-red" />
                <span className="text-sm text-po-hi">{statusError}</span>
              </div>
              {onRetryStatus ? (
                <Button
                  variant="outline"
                  size="sm"
                  className="min-h-11 sm:min-h-8"
                  disabled={busy}
                  onClick={onRetryStatus}
                >
                  {t('webDashboard.settings.providers.tryAgain', 'Try again')}
                </Button>
              ) : null}
            </div>
          ) : null}

          {flow.events.length > 0 ? (
            <div data-testid="login-flow-events" className="flex flex-col gap-4">
              {deviceCodeEvent ? (
                <div className="flex flex-col gap-3">
                  <p className="text-sm text-po-dim">
                    {t(
                      'webDashboard.login.deviceCodeInstruction',
                      'Enter this code on {host} to finish signing in on {target}.',
                      { host: hostFromUrl(deviceCodeEvent.verificationUri), target },
                    )}
                  </p>
                  <div className="flex items-center justify-between gap-2 rounded-lg border border-po-border bg-po-panel px-3 py-2">
                    <code
                      data-testid="login-flow-device-code"
                      className="select-all font-mono text-lg font-semibold tracking-wider text-po-hi"
                    >
                      {deviceCodeEvent.userCode}
                    </code>
                    <CopyButton
                      text={deviceCodeEvent.userCode}
                      label={t('webDashboard.login.copyCode', 'Copy sign-in code')}
                      className="min-h-11 min-w-11"
                    />
                  </div>
                  <Button asChild variant="primary" disabled={busy} className="min-h-11 w-full">
                    <a href={deviceCodeEvent.verificationUri} target="_blank" rel="noreferrer">
                      <ExternalLinkIcon aria-hidden className="size-4" />
                      {t('webDashboard.login.openHost', 'Open {host}', {
                        host: hostFromUrl(deviceCodeEvent.verificationUri),
                      })}
                    </a>
                  </Button>
                </div>
              ) : null}

              {authUrlEvent ? (
                <div className="flex flex-col gap-2">
                  <span className="text-sm font-semibold text-po-hi">
                    {t('webDashboard.login.step1Browser', 'Step 1. Sign in in your browser')}
                  </span>
                  <p className="text-sm leading-relaxed text-po-dim">
                    {flow.remote
                      ? t(
                          'webDashboard.login.remoteBrowserHint',
                          'Because {target} is remote, the browser callback will land on an unreachable local URL after you sign in. Copy that full address bar URL and paste it below.',
                          { target },
                        )
                      : t(
                          'webDashboard.login.localBrowserHint',
                          'Open the sign-in page in a new tab. Po usually detects completion automatically.',
                        )}
                  </p>
                  {authUrlEvent.instructions ? (
                    <p className="text-sm text-po-dim">{authUrlEvent.instructions}</p>
                  ) : null}
                  <div className="flex items-center gap-2">
                    <Button
                      asChild
                      variant={hasValue ? 'outline' : 'primary'}
                      disabled={busy}
                      className="min-h-11 flex-1"
                    >
                      <a data-testid="login-flow-auth-url" href={authUrlEvent.url} target="_blank" rel="noreferrer">
                        <ExternalLinkIcon aria-hidden className="size-4" />
                        {t('webDashboard.login.openSignInPage', 'Open sign-in page')}
                      </a>
                    </Button>
                    <CopyButton
                      text={authUrlEvent.url}
                      label={t('webDashboard.login.copyLink', 'Copy sign-in link')}
                      className="min-h-11 min-w-11"
                    />
                  </div>
                </div>
              ) : null}

              {otherEvents.length > 0 ? (
                <ol className="flex flex-col gap-2">
                  {otherEvents.map((event, index) => (
                    <li key={index}>
                      <OtherEvent event={event} />
                    </li>
                  ))}
                </ol>
              ) : null}
            </div>
          ) : null}

          {running && prompt ? (
            prompt.type === 'select' ? (
              <SelectPrompt
                prompt={prompt}
                disabled={promptDisabled}
                onSelect={(optionId) => {
                  if (!promptDisabled) onAnswer(prompt.id, optionId);
                }}
              />
            ) : (
              <div data-testid="login-prompt" data-prompt-type={prompt.type} className="flex flex-col gap-2">
                <label htmlFor="po-login-prompt-input" className="text-sm font-semibold text-po-hi">
                  {authUrlEvent
                    ? flow.remote
                      ? t('webDashboard.login.step2RemoteRequired', 'Step 2. Paste the redirect URL or code (required)')
                      : t(
                          'webDashboard.login.step2LocalFallback',
                          'Step 2. Paste redirect URL or code if the browser does not return automatically',
                        )
                    : prompt.message}
                </label>
                <Input
                  id="po-login-prompt-input"
                  data-testid="login-prompt-input"
                  type={prompt.type === 'secret' ? 'password' : 'text'}
                  autoFocus
                  disabled={promptDisabled}
                  value={value}
                  placeholder={prompt.placeholder}
                  onChange={(event) => setValue(event.target.value)}
                  onKeyDown={(event) => {
                    if (!promptDisabled && event.key === 'Enter') submit();
                  }}
                  className="min-h-11"
                />
              </div>
            )
          ) : null}

          {running && !prompt && !deviceCodeEvent && !authUrlEvent ? (
            <div className="flex items-center gap-2 text-sm text-po-dim">
              <Spinner />
              <span>{t('webDashboard.login.waiting', 'Waiting for sign-in to finish...')}</span>
            </div>
          ) : null}

          {outcome ? (
            <p data-testid="login-flow-outcome" className={`text-sm ${outcome.className}`}>
              {outcome.text}
            </p>
          ) : null}
        </DialogBody>

        <DialogFooter className="px-5 pb-4 pt-3">
          {running ? (
            <>
              <Button
                variant="outline"
                data-testid="login-flow-cancel"
                disabled={busy}
                onClick={onCancel}
                className="min-h-11 sm:min-h-8"
              >
                {t('webDashboard.common.cancel', 'Cancel')}
              </Button>
              {isTextPrompt ? (
                <Button
                  variant={hasValue ? 'primary' : 'outline'}
                  data-testid="login-prompt-submit"
                  disabled={promptDisabled || !hasValue}
                  loading={busy}
                  loadingLabel={t('webDashboard.login.checkingSignIn', 'Checking sign-in')}
                  onClick={submit}
                  className="min-h-11 sm:min-h-8"
                >
                  {t('webDashboard.common.continue', 'Continue')}
                </Button>
              ) : null}
            </>
          ) : (
            <Button
              variant="primary"
              data-testid="login-flow-close"
              disabled={busy}
              onClick={onClose}
              className="min-h-11 sm:min-h-8"
            >
              {t('webDashboard.common.done', 'Done')}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
