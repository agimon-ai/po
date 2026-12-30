import { t, type OnboardingContext, type OnboardingContribution } from '@agimon-ai/po-core/web';
import { browserTransport, fetchWithStepUp } from '@agimon-ai/po-web-security/browser';
import { Data, Duration, Effect } from 'effect';

import { listProviders } from '../../lib/authApi';
import { providerSetupReady, providerTarget } from '../../lib/providerRequests';

export type OnboardingCheck = Awaited<ReturnType<OnboardingContribution['status']>>;

async function isSignedIn(providerId: string): Promise<boolean> {
  const result = await listProviders();
  if ('error' in result) throw new Error(result.error);
  return result.providers.some(
    (provider) => provider.id === providerTarget(providerId) && providerSetupReady(provider),
  );
}

/** What a plugin's onboarding may use: the host's own transports and sign-in state, never a hand-built URL. */
export function onboardingContext(pluginId: string): OnboardingContext {
  return {
    pluginId,
    scope: { scope: 'host' },
    request: (input, init) => browserTransport.fetch(input, init),
    requestWithStepUp: fetchWithStepUp,
    isSignedIn,
  };
}

/** A plugin's status check gets this long before the frame says it couldn't check. */
export const ONBOARDING_STATUS_TIMEOUT_MS = 10_000;

/**
 * Runs a plugin's `status()` with a deadline. A throw, a rejection, a timeout or an answer outside the
 * contract all read as `failed`: the host never guesses `ready`.
 */
class OnboardingStatusError extends Data.TaggedError('OnboardingStatusError')<{ readonly cause: unknown }> {}

export async function checkOnboarding(
  onboarding: Pick<OnboardingContribution, 'status'>,
  context: OnboardingContext,
  timeoutMs = ONBOARDING_STATUS_TIMEOUT_MS,
): Promise<OnboardingCheck> {
  try {
    const result = await Effect.runPromise(
      Effect.tryPromise({
        try: () => Promise.resolve().then(() => onboarding.status(context)),
        catch: (cause) => new OnboardingStatusError({ cause }),
      }).pipe(
        Effect.timeoutOrElse({
          duration: Duration.millis(timeoutMs),
          orElse: () =>
            Effect.succeed<OnboardingCheck>({
              state: 'failed',
              detail: t('webDashboard.plugins.onboarding.timeout', 'The check took too long.'),
            }),
        }),
      ),
    );
    if (result?.state === 'ready' || result?.state === 'needs-setup' || result?.state === 'failed') {
      return typeof result.detail === 'string'
        ? { state: result.state, detail: result.detail }
        : { state: result.state };
    }
    return {
      state: 'failed',
      detail: t('webDashboard.plugins.onboarding.badAnswer', 'The plugin gave an answer Po does not understand.'),
    };
  } catch (error) {
    const cause = error instanceof OnboardingStatusError ? error.cause : error;
    return {
      state: 'failed',
      detail:
        cause instanceof Error
          ? cause.message
          : t('webDashboard.plugins.onboarding.stopped', 'The check stopped part way.'),
    };
  }
}
