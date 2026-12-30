import { useT } from '@agimon-ai/po-core/web';
import {
  AlertIcon,
  Button,
  CheckIcon,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Skeleton,
  Spinner,
  StatusBadge,
} from '@agimon-ai/po-web-components';
import type { ReactNode } from 'react';

import type { PluginEntry } from '../../../types/plugins';
import { PluginMark } from './PluginMark';

/**
 * What the frame shows. `loading` is the plugin's component still arriving, `crashed` is it throwing;
 * the rest come from the plugin's `status()`.
 */
export type OnboardingFrameState =
  | 'loading'
  | 'checking'
  | 'needs-setup'
  | 'ready'
  | 'failed'
  | 'crashed'
  | 'unavailable';

export interface PluginOnboardingFrameProps {
  open: boolean;
  plugin: Pick<PluginEntry, 'name' | 'icon' | 'logo' | 'mark' | 'description'>;
  state: OnboardingFrameState;
  /** From the plugin's onboarding: whether it may be on before setup finishes. */
  activation: 'before-setup' | 'after-setup';
  /** "Joins Everyday (host default)". After setup it reads as done: "Joined Everyday". */
  destination: string;
  detail?: string;
  /** The plugin's own onboarding body. The host never draws plugin-specific steps. */
  children?: ReactNode;
  onChangeDestination: () => void;
  onRetry: () => void;
  /** Closing never reports ready; the next `status()` decides. */
  onClose: () => void;
}

type Translate = ReturnType<typeof useT>;

function pillFor(
  state: OnboardingFrameState,
  t: Translate,
): { tone: 'neutral' | 'ok' | 'error' | 'accent'; label: string } | undefined {
  switch (state) {
    case 'loading':
      return undefined;
    case 'checking':
      return { tone: 'neutral', label: t('webDashboard.plugins.onboarding.pill.checking', 'Checking') };
    case 'needs-setup':
      return { tone: 'accent', label: t('webDashboard.plugins.onboarding.pill.needsSetup', 'Needs setup') };
    case 'ready':
      return { tone: 'ok', label: t('webDashboard.plugins.onboarding.pill.ready', 'Ready') };
    case 'failed':
      return { tone: 'error', label: t('webDashboard.plugins.onboarding.pill.failed', "Couldn't check") };
    case 'crashed':
      return { tone: 'error', label: t('webDashboard.plugins.onboarding.pill.crashed', "Didn't load") };
    case 'unavailable':
      return { tone: 'neutral', label: t('webDashboard.plugins.onboarding.pill.unavailable', 'Not on this device') };
  }
}

/** The standard setup frame around a plugin's own onboarding. */
export function PluginOnboardingFrame(props: PluginOnboardingFrameProps) {
  const t = useT();
  const { plugin, state } = props;
  const pill = pillFor(state, t);
  const later = props.activation === 'before-setup';
  return (
    <Dialog open={props.open} onOpenChange={(open) => (open ? undefined : props.onClose())}>
      <DialogContent width="lg" aria-busy={state === 'loading' || state === 'checking'}>
        <DialogHeader
          dismissible
          closeLabel={t('webDashboard.plugins.onboarding.close', 'Close {name} setup', { name: plugin.name })}
        >
          <div className="flex min-w-0 items-center gap-3">
            <PluginMark icon={plugin.icon} logo={plugin.logo} mark={plugin.mark} />
            <div className="flex min-w-0 flex-col gap-0.5">
              <DialogTitle>
                {t('webDashboard.plugins.onboarding.title', 'Set up {name}', { name: plugin.name })}
              </DialogTitle>
              <DialogDescription>{plugin.description}</DialogDescription>
            </div>
          </div>
          {pill ? (
            <StatusBadge tone={pill.tone} className="ml-auto">
              {pill.label}
            </StatusBadge>
          ) : null}
        </DialogHeader>
        <DialogBody className="gap-4 sm:px-5 sm:py-5">
          <FrameBody {...props} />
        </DialogBody>
        <DialogFooter variant="bar">
          <span className="text-sm text-po-dim">
            {state === 'ready' ? (
              props.destination
            ) : (
              <>
                {props.destination}.{' '}
                <Button
                  variant="link"
                  size="xs"
                  className="h-auto px-0 align-baseline"
                  onClick={props.onChangeDestination}
                >
                  {t('webDashboard.common.change', 'Change')}
                </Button>
              </>
            )}
          </span>
          {state === 'ready' ? (
            <Button variant="primary" size="sm" onClick={props.onClose}>
              {t('webDashboard.common.done', 'Done')}
            </Button>
          ) : (
            <Button variant="ghost" size="sm" onClick={props.onClose}>
              {later ? t('webDashboard.plugins.onboarding.later', 'Later') : t('webDashboard.common.cancel', 'Cancel')}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function FrameBody({ plugin, state, activation, detail, children, onRetry }: PluginOnboardingFrameProps) {
  const t = useT();
  if (state === 'loading') {
    return (
      <div
        aria-label={t('webDashboard.plugins.onboarding.loading', 'Loading {name} setup', { name: plugin.name })}
        className="flex flex-col gap-3"
      >
        <Skeleton className="h-5 w-2/3" />
        <Skeleton className="h-16" />
        <Skeleton className="h-16" />
      </div>
    );
  }
  if (state === 'checking') {
    return (
      <p className="inline-flex items-center gap-2 text-base text-po-dim">
        <Spinner
          label={t('webDashboard.plugins.onboarding.checkingLabel', 'Checking what {name} needs', {
            name: plugin.name,
          })}
        />{' '}
        {t('webDashboard.plugins.onboarding.checking', 'Checking what {name} needs.', { name: plugin.name })}
      </p>
    );
  }
  if (state === 'ready') {
    return (
      <div className="flex flex-col gap-4">
        <p className="inline-flex items-center gap-2 text-base text-po-hi">
          <CheckIcon aria-hidden className="h-4 w-4 text-po-green" />{' '}
          {t('webDashboard.plugins.onboarding.ready', '{name} is ready. New sessions start with it.', {
            name: plugin.name,
          })}
        </p>
        {children}
      </div>
    );
  }
  if (state === 'failed' || state === 'crashed') {
    return (
      <div role="alert" className="flex flex-col items-start gap-3">
        <p className="inline-flex items-start gap-2 text-base text-po-hi">
          <AlertIcon aria-hidden className="mt-0.5 h-4 w-4 shrink-0 text-po-red" />
          {state === 'failed'
            ? t('webDashboard.plugins.onboarding.checkFailed', "Po couldn't check {name}'s setup.", {
                name: plugin.name,
              })
            : t('webDashboard.plugins.onboarding.loadFailed', "{name}'s setup didn't load.", { name: plugin.name })}
        </p>
        <p className="text-sm text-po-dim">
          {detail ?? t('webDashboard.plugins.onboarding.nothingChanged', 'Nothing was changed.')}{' '}
          {activation === 'before-setup'
            ? t(
                'webDashboard.plugins.onboarding.staysOn',
                '{name} stays on; you can finish setup from its page later.',
                {
                  name: plugin.name,
                },
              )
            : t('webDashboard.plugins.onboarding.staysOff', '{name} stays off until setup finishes.', {
                name: plugin.name,
              })}
        </p>
        <Button onClick={onRetry}>{t('webDashboard.common.tryAgain', 'Try again')}</Button>
      </div>
    );
  }
  if (state === 'unavailable') {
    return (
      <p className="text-base text-po-text">
        {detail ??
          t(
            'webDashboard.plugins.onboarding.browserOnly',
            '{name} sets up in a browser. Open Po on the web to finish; it stays as it is until then.',
            { name: plugin.name },
          )}
      </p>
    );
  }
  return <>{children}</>;
}
