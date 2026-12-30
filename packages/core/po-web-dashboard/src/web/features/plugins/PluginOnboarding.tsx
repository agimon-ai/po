import type { OnboardingProps } from '@agimon-ai/po-core/web';
import { Deferred, Effect } from 'effect';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type { LoginFlowSnapshot } from '../../../types/auth';
import type { PluginEntry } from '../../../types/plugins';
import { LoginFlowDialog } from '../../components/LoginFlowDialog';
import {
  answerLogin,
  cancelLogin,
  classifyProvider,
  listProviders,
  readLogin,
  startLogin,
  type ProviderKind,
} from '../../lib/authApi';
import { pluginOnboarding } from '../../lib/pluginRegistry';
import { providerTarget } from '../../lib/providerRequests';
import { ToolRendererBoundary } from '../../lib/ToolRendererBoundary';
import { checkOnboarding, onboardingContext, type OnboardingCheck } from './onboardingStatus';
import { type OnboardingFrameState, PluginOnboardingFrame } from './PluginOnboardingFrame';

type SignInOutcome = Awaited<ReturnType<OnboardingProps['signIn']>>;

// ponytail: polls a running sign-in at this pace; Settings > Providers also listens for hub pushes.
const FLOW_POLL_MS = 1500;

export interface PluginOnboardingProps {
  pluginId: string;
  plugin: Pick<PluginEntry, 'name' | 'icon' | 'logo' | 'mark' | 'description'>;
  destination: string;
  onChangeDestination: () => void;
  /** Closing never reports ready: the plugin page asks `status()` again. */
  onClose: () => void;
  /** Each answer of `status()`, so the card behind the dialog never lags it. Keep it stable: a new one re-checks. */
  onCheck?: (check: OnboardingCheck) => void;
}

/** Hosts one plugin's onboarding: runs its status check, frames its body, and lends it Po's own sign-in. */
export function PluginOnboarding({
  pluginId,
  plugin,
  destination,
  onChangeDestination,
  onClose,
  onCheck,
}: PluginOnboardingProps) {
  const onboarding = pluginOnboarding().find((entry) => entry.pluginId === pluginId);
  const [check, setCheck] = useState<OnboardingCheck | 'checking'>('checking');
  const [attempt, setAttempt] = useState(0);
  const [flow, setFlow] = useState<LoginFlowSnapshot | null>(null);
  const [flowKind, setFlowKind] = useState<ProviderKind>('unknown');
  const [busy, setBusy] = useState(false);
  const [statusError, setStatusError] = useState<string>();
  const settle = useRef<((outcome: SignInOutcome) => void) | undefined>(undefined);

  const context = useMemo(() => onboardingContext(pluginId), [pluginId]);

  const recheck = useCallback(() => {
    if (onboarding === undefined) return;
    setCheck('checking');
    void checkOnboarding(onboarding, context).then((next) => {
      setCheck(next);
      onCheck?.(next);
    });
  }, [onboarding, context, onCheck]);

  useEffect(recheck, [recheck]);

  // A running sign-in is read until it settles; the plugin's promise resolves with how it ended.
  const flowId = flow?.status === 'running' ? flow.id : undefined;
  useEffect(() => {
    if (flowId === undefined || busy || statusError) return;
    let stopped = false;
    const timer = setInterval(() => {
      void readLogin(flowId).then((result) => {
        if (stopped) return;
        if ('flow' in result) setFlow(result.flow);
        else setStatusError(result.error);
      });
    }, FLOW_POLL_MS);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [flowId, busy, statusError]);

  useEffect(() => {
    if (flow === null || flow.status === 'running' || settle.current === undefined) return;
    settle.current(flow.status === 'succeeded' ? 'signed-in' : flow.status === 'cancelled' ? 'cancelled' : 'failed');
    settle.current = undefined;
  }, [flow]);

  const signIn = useCallback(async (requestedId: string): Promise<SignInOutcome> => {
    const providerId = providerTarget(requestedId);
    const providers = await listProviders();
    const kind = classifyProvider(providers, providerId);
    if (kind === 'unknown') return 'failed';
    const provider =
      'providers' in providers ? providers.providers.find((entry) => entry.id === providerId) : undefined;
    const method = provider?.methods.find((entry) => entry.type === 'oauth') ?? provider?.methods[0];
    if (method === undefined) return 'failed';
    const started = await startLogin(providerId, method.type);
    if ('error' in started) return 'failed';
    const outcome = Deferred.makeUnsafe<SignInOutcome>();
    settle.current = (value) => Deferred.doneUnsafe(outcome, Effect.succeed(value));
    setStatusError(undefined);
    setFlowKind(kind);
    setFlow(started.flow);
    return Effect.runPromise(Deferred.await(outcome));
  }, []);

  const frameState = (failed: boolean): OnboardingFrameState => {
    if (onboarding === undefined) return 'unavailable';
    if (failed) return 'crashed';
    return check === 'checking' ? 'checking' : check.state;
  };
  const Body = onboarding?.component;

  return (
    <>
      <ToolRendererBoundary key={attempt} toolName={`onboarding:${pluginId}`}>
        {(failed) => (
          <PluginOnboardingFrame
            open
            plugin={plugin}
            state={frameState(failed)}
            activation={onboarding?.activation ?? 'before-setup'}
            destination={destination}
            detail={check === 'checking' ? undefined : check.detail}
            onChangeDestination={onChangeDestination}
            onRetry={() => {
              setAttempt((value) => value + 1);
              recheck();
            }}
            onClose={onClose}
          >
            {Body !== undefined && !failed && check !== 'checking' && check.state === 'needs-setup' ? (
              <Body {...context} signIn={signIn} onComplete={recheck} onCancel={onClose} />
            ) : null}
          </PluginOnboardingFrame>
        )}
      </ToolRendererBoundary>
      {flow ? (
        <LoginFlowDialog
          flow={flow}
          kind={flowKind}
          targetLabel={destination}
          busy={busy}
          statusError={statusError}
          onRetryStatus={() => {
            if (busy) return;
            setBusy(true);
            void readLogin(flow.id).then((result) => {
              if ('flow' in result) {
                setFlow(result.flow);
                setStatusError(undefined);
              } else setStatusError(result.error);
              setBusy(false);
            });
          }}
          onAnswer={(promptId, value) => {
            if (busy || statusError) return;
            setBusy(true);
            void answerLogin(flow.id, promptId, value).then(async (result) => {
              const latest = await readLogin(flow.id);
              if ('flow' in latest) {
                setFlow(latest.flow);
                setStatusError('error' in result && latest.flow.prompt?.id === promptId ? result.error : undefined);
              } else {
                if ('flow' in result) setFlow(result.flow);
                setStatusError(latest.error);
              }
              setBusy(false);
            });
          }}
          onCancel={() => {
            if (busy) return;
            setBusy(true);
            void cancelLogin(flow.id).then((result) => {
              if ('flow' in result) {
                setFlow(result.flow);
                setStatusError(undefined);
              } else setStatusError(result.error);
              setBusy(false);
            });
          }}
          onClose={() => {
            settle.current?.('cancelled');
            settle.current = undefined;
            setFlow(null);
          }}
        />
      ) : null}
    </>
  );
}
