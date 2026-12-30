import { useT } from '@agimon-ai/po-core/web';
import {
  AlertIcon,
  Button,
  CheckIcon,
  Input,
  Label,
  LoadingState,
  LockIcon,
  Panel,
  RadioGroup,
  RadioGroupItem,
  Spinner,
} from '@agimon-ai/po-web-components';
import type { ReactNode } from 'react';

import { teamPageUrl } from '../../lib/selfHostShell';

export function OnboardingLoadingStep() {
  const t = useT();
  return <LoadingState label={t('webDashboard.onboarding.checkingModels', 'Checking model connections')} />;
}

export interface OnboardingProvider {
  id: string;
  name: string;
  /** One plain fact about what it takes, such as "Claude Pro, Max, Team or Enterprise". */
  note: string;
  /** Offers a browser sign-in with the person's plan. */
  signIn: boolean;
  /** Takes a pasted API key. */
  apiKey: boolean;
}

/** Where connecting stands: choosing, waiting on the browser, or ended one way or another. */
export type OnboardingModelPhase =
  | { kind: 'choose' }
  | { kind: 'waiting'; signInUrl?: string; code?: { userCode: string; verificationUri: string } }
  | { kind: 'unfinished' }
  | { kind: 'failed' }
  | { kind: 'connected' };

/** A provider with no sign-in, or one the person switched to its key, connects with a key. */
export function connectsWithKey(provider: OnboardingProvider, useKey: boolean): boolean {
  return !provider.signIn || (useKey && provider.apiKey);
}

function StepFrame({ children, testId }: { children: ReactNode; testId: string }) {
  return (
    <div data-testid={testId} className="flex min-h-0 flex-1 items-center justify-center overflow-y-auto px-4 py-10">
      <section className="flex w-full max-w-xl flex-col gap-6">{children}</section>
    </div>
  );
}

/** The step count under the step, with Skip on the right: first run is two steps, this and the first chat. */
function StepFooter({ onSkip }: { onSkip?: (() => void) | undefined }) {
  const t = useT();
  return (
    <footer className="flex items-center justify-between gap-3 border-t border-po-border-soft pt-4">
      <div className="flex items-center gap-2 text-sm text-po-dim">
        <ol aria-label={t('webDashboard.onboarding.steps', 'Setup steps')} className="flex gap-1.5">
          <li aria-current="step" className="size-1.5 rounded-full bg-po-selected" />
          <li className="size-1.5 rounded-full bg-po-border-soft" />
        </ol>
        {t('webDashboard.onboarding.model.step', 'Step 1 of 2')}
        <span className="hidden sm:inline">
          {t('webDashboard.onboarding.model.later', '· You can connect a model later in Settings.')}
        </span>
      </div>
      {onSkip ? (
        <Button variant="ghost" size="sm" data-testid="onboarding-skip" onClick={onSkip}>
          {t('webDashboard.onboarding.model.skip', 'Skip for now')}
        </Button>
      ) : null}
    </footer>
  );
}

function Heading({ title, description }: { title: string; description: ReactNode }) {
  return (
    <header className="flex flex-col gap-1.5 text-center">
      <h1 className="text-xl font-semibold text-po-hi">{title}</h1>
      <p className="text-base text-po-dim">{description}</p>
    </header>
  );
}

function Waiting({
  provider,
  phase,
  onCancel,
}: {
  provider: string;
  phase: Extract<OnboardingModelPhase, { kind: 'waiting' }>;
  onCancel: () => void;
}) {
  const t = useT();
  return (
    <Panel data-testid="onboarding-waiting" className="flex flex-col gap-3 p-4" aria-live="polite">
      <span className="flex items-center gap-2 text-base text-po-hi">
        <Spinner label={t('webDashboard.onboarding.model.waitingLabel', 'Waiting')} className="size-4" />
        {t('webDashboard.onboarding.model.waiting', 'Waiting for you to finish signing in')}
      </span>
      {phase.code ? (
        <span className="text-sm text-po-dim">
          {t('webDashboard.onboarding.model.enterCode', 'Enter the code {code} on the sign-in page.', {
            code: phase.code.userCode,
          })}
        </span>
      ) : (
        <span className="text-sm text-po-dim">
          {t(
            'webDashboard.onboarding.model.finishInBrowser',
            "{provider} opened in your browser. Come back here when it says you're done.",
            { provider },
          )}
        </span>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <Button variant="outline" size="md" data-testid="onboarding-cancel" onClick={onCancel}>
          {t('webDashboard.common.cancel', 'Cancel')}
        </Button>
        {phase.signInUrl || phase.code ? (
          <Button asChild variant="link" size="sm">
            <a
              data-testid="onboarding-sign-in-url"
              href={phase.code?.verificationUri ?? phase.signInUrl}
              target="_blank"
              rel="noreferrer"
            >
              {t('webDashboard.onboarding.model.openSignIn', 'Open the sign-in page again')}
            </a>
          </Button>
        ) : null}
      </div>
    </Panel>
  );
}

/**
 * Choose the provider that runs the models and connect it. The one jade button matches how the
 * chosen provider connects: a browser sign-in with the person's plan, or a pasted key. Connecting
 * moves on by itself, so there is no Continue; Skip moves on without a model.
 */
export function OnboardingModelStep({
  cloud = teamPageUrl() !== undefined,
  providers,
  selectedId,
  useKey,
  keyValue,
  phase,
  busy,
  onSelect,
  onUseKeyChange,
  onKeyChange,
  onConnect,
  onCancel,
  onShowAll,
  onSkip,
}: {
  cloud?: boolean;
  providers: readonly OnboardingProvider[];
  selectedId: string | null;
  useKey: boolean;
  keyValue: string;
  phase: OnboardingModelPhase;
  busy: boolean;
  onSelect: (providerId: string) => void;
  onUseKeyChange: (useKey: boolean) => void;
  onKeyChange: (value: string) => void;
  onConnect: () => void;
  onCancel: () => void;
  onShowAll?: () => void;
  /** Goes to the first chat without a model; hidden while a sign-in is running or done. */
  onSkip?: () => void;
}) {
  const t = useT();
  const provider = providers.find((candidate) => candidate.id === selectedId);
  const withKey = provider !== undefined && connectsWithKey(provider, useKey);
  const locked = phase.kind === 'waiting' || phase.kind === 'connected';
  return (
    <StepFrame testId="onboarding-model">
      <Heading
        title={t('webDashboard.onboarding.model.heading', 'Connect a model')}
        description={
          cloud
            ? t(
                'webDashboard.onboarding.model.cloudLede',
                'Connect an AI account or API key for this Po Cloud workspace.',
              )
            : t(
                'webDashboard.onboarding.model.lede',
                'Po thinks with an AI account or key you already have. Pick yours.',
              )
        }
      />
      <RadioGroup
        aria-label={t('webDashboard.onboarding.model.provider', 'Model provider')}
        value={selectedId ?? ''}
        onValueChange={onSelect}
        disabled={locked}
        // Every provider is a long list; it scrolls inside its own box so the buttons below stay in view.
        className="flex max-h-96 flex-col gap-2 overflow-y-auto overscroll-contain p-0.5"
      >
        {providers.map((item) => (
          <label
            key={item.id}
            htmlFor={`onboarding-provider-${item.id}`}
            data-testid={`onboarding-provider-${item.id}`}
            className={`flex cursor-pointer items-center gap-3 rounded-lg border px-4 py-3 transition-colors ${
              item.id === selectedId
                ? 'border-po-selected bg-po-selected/5'
                : 'border-po-border-soft hover:border-po-green/50'
            }`}
          >
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="text-base font-semibold text-po-hi">{item.name}</span>
              <span className="text-sm text-po-dim">{item.note}</span>
            </span>
            <RadioGroupItem id={`onboarding-provider-${item.id}`} value={item.id} />
          </label>
        ))}
      </RadioGroup>
      {onShowAll ? (
        <Button variant="ghost" size="sm" className="self-start" disabled={locked} onClick={onShowAll}>
          {t('webDashboard.onboarding.model.showAll', 'Show every provider')}
        </Button>
      ) : null}

      {provider && withKey && phase.kind !== 'connected' ? (
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="onboarding-key">
            {t('webDashboard.onboarding.model.keyLabel', '{provider} API key', { provider: provider.name })}
          </Label>
          <Input
            id="onboarding-key"
            data-testid="onboarding-key"
            type="password"
            value={keyValue}
            autoComplete="off"
            disabled={locked}
            onChange={(event) => onKeyChange(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && keyValue.trim() !== '' && !busy) onConnect();
            }}
          />
        </div>
      ) : null}

      {provider && phase.kind === 'waiting' ? (
        <Waiting provider={provider.name} phase={phase} onCancel={onCancel} />
      ) : null}

      {phase.kind === 'unfinished' ? (
        <p role="status" className="text-sm text-po-dim">
          {t(
            'webDashboard.onboarding.model.unfinished',
            "The sign-in didn't finish, so nothing changed. Try again whenever you like.",
          )}
        </p>
      ) : null}

      {provider && phase.kind === 'failed' ? (
        <p role="alert" className="flex items-start gap-2 text-sm text-po-text">
          <AlertIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-po-red" />
          {t(
            'webDashboard.onboarding.model.failed',
            "Couldn't connect to {provider}. Po will keep your choice, so you can try again.",
            { provider: provider.name },
          )}
        </p>
      ) : null}

      {provider && phase.kind === 'connected' ? (
        <p
          role="status"
          data-testid="onboarding-connected"
          className="flex items-center justify-center gap-2 text-base text-po-hi"
        >
          <CheckIcon aria-hidden className="size-4 text-po-green" />
          {t('webDashboard.onboarding.model.connected', '{provider} is connected. Opening your first chat…', {
            provider: provider.name,
          })}
        </p>
      ) : null}

      {provider && (phase.kind === 'choose' || phase.kind === 'unfinished' || phase.kind === 'failed') ? (
        <div className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center gap-3">
            <Button
              variant="primary"
              size="lg"
              data-testid="onboarding-connect"
              disabled={busy || (withKey && keyValue.trim() === '')}
              onClick={onConnect}
            >
              {busy
                ? t('webDashboard.onboarding.model.connecting', 'Connecting…')
                : withKey
                  ? t('webDashboard.onboarding.model.connectNamed', 'Connect {provider}', { provider: provider.name })
                  : t('webDashboard.onboarding.model.signIn', 'Sign in with {provider}', { provider: provider.name })}
            </Button>
            {provider.signIn && provider.apiKey ? (
              <Button
                variant="link"
                size="sm"
                data-testid="onboarding-method-switch"
                disabled={busy}
                onClick={() => onUseKeyChange(!useKey)}
              >
                {useKey
                  ? t('webDashboard.onboarding.model.usePlan', 'Sign in with my plan instead')
                  : t('webDashboard.onboarding.model.useKey', 'Use an API key instead')}
              </Button>
            ) : null}
          </div>
          <span className="flex items-center gap-1.5 text-sm text-po-dim">
            <LockIcon aria-hidden className="size-3.5" />
            {cloud
              ? withKey
                ? t('webDashboard.onboarding.model.cloudKey', 'Po Cloud uses your key for this workspace.')
                : t(
                    'webDashboard.onboarding.model.cloudSignIn',
                    '{provider} opens in your browser. You’re connecting it to Po Cloud.',
                    { provider: provider.name },
                  )
              : withKey
                ? t('webDashboard.onboarding.model.keyLocal', 'Your key stays on this computer.')
                : t(
                    'webDashboard.onboarding.model.signInLocal',
                    '{provider} opens in your browser. Your sign-in stays on this computer.',
                    { provider: provider.name },
                  )}
          </span>
        </div>
      ) : null}
      <StepFooter onSkip={locked ? undefined : onSkip} />
    </StepFrame>
  );
}
