import { hostRevisionTopic, hubRevision, subscribeHubRevision, t } from '@agimon-ai/po-core/web';
import { Button } from '@agimon-ai/po-web-components';
import { useNavigate } from '@tanstack/react-router';
import { useStore } from '@tanstack/react-store';
import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';

import type { LoginEvent, LoginFlowSnapshot, ProviderAuthSummary } from '../../../types/auth';
import { AccountStart } from '../../components/AccountJourney';
import { ACCOUNT_JOURNEY_ENABLED } from '../../components/accountRelay';
import { ChoosePoStep } from '../../components/ChoosePoStep';
import { LoginFlowDialog } from '../../components/LoginFlowDialog';
import { WelcomePanel } from '../../components/WelcomePanel';
import { answerLogin, cancelLogin, classifyProvider, listProviders, readLogin, startLogin } from '../../lib/authApi';
import { onboardingLogin } from '../../lib/onboardingLogin';
import { isConnectedModel } from '../../lib/setupChecklist';
import { START_HERE, STARTER_POS } from '../../lib/starterPos';
import { accountStore } from '../../stores/accountStore';
import { useStartPo } from '../../stores/firstRunStore';
import { sessionsStore } from '../../stores/sessionsStore';
import { workspacesStore } from '../../stores/workspacesStore';
import { LanguagePicker } from './LanguagePicker';
import {
  connectsWithKey,
  OnboardingLoadingStep,
  OnboardingModelStep,
  type OnboardingModelPhase,
  type OnboardingProvider,
} from './OnboardingSteps';

/** Shown first, in this order; every other provider waits behind "Show every provider". */
const FEATURED_PROVIDERS = ['anthropic', 'openai-codex', 'github-copilot', 'google', 'openrouter'];

/** What the step shows for a provider: its sign-in methods reduced to the two the button cares about. */
function providerView(provider: ProviderAuthSummary): OnboardingProvider {
  return {
    id: provider.id,
    name: provider.name,
    note: provider.methods.map((method) => method.label).join(t('webDashboard.onboarding.methodSeparator', ' or ')),
    signIn: provider.methods.some((method) => method.type === 'oauth'),
    apiKey: provider.methods.some((method) => method.type === 'api_key'),
  };
}

function lastEvent<Type extends LoginEvent['type']>(
  flow: LoginFlowSnapshot,
  type: Type,
): Extract<LoginEvent, { type: Type }> | undefined {
  return flow.events.findLast((event): event is Extract<LoginEvent, { type: Type }> => event.type === type);
}

function ModelStep({
  models,
  onConnected,
  onSkip,
}: {
  models: readonly ProviderAuthSummary[];
  onConnected: (provider: string) => void;
  /** Absent while the everyday Po is getting ready, so Skip cannot start it twice. */
  onSkip?: () => void;
}) {
  const revisionTopic = hostRevisionTopic('providers');
  const revision = useSyncExternalStore(
    (listener) => subscribeHubRevision(revisionTopic, listener),
    () => hubRevision(revisionTopic),
  );
  const [showAll, setShowAll] = useState(false);
  const signable = models.filter((provider) => provider.methods.length > 0);
  const featured = FEATURED_PROVIDERS.flatMap((id) => signable.filter((provider) => provider.id === id));
  const shown = showAll || featured.length === 0 ? signable : featured;
  const [selectedId, setSelectedId] = useState<string | null>(shown[0]?.id ?? null);
  const [useKey, setUseKey] = useState(false);
  const [keyValue, setKeyValue] = useState('');
  const [flow, setFlow] = useState<LoginFlowSnapshot | null>(null);
  const [busy, setBusy] = useState(false);
  const [statusError, setStatusError] = useState<string>();
  const [starting, setStarting] = useState(() => !!onboardingLogin());
  useEffect(() => {
    const id = onboardingLogin();
    if (!id) return;
    let stopped = false;
    void readLogin(id).then((result) => {
      if (stopped) return;
      setStarting(false);
      if ('flow' in result && result.flow.id === id && result.flow.type === 'oauth') {
        setSelectedId(result.flow.providerId);
        setShowAll(true);
        setFlow(result.flow);
      } else onboardingLogin(null);
    });
    return () => {
      stopped = true;
    };
  }, []);
  useEffect(() => {
    if (!starting) onboardingLogin(flow);
  }, [starting, flow]);
  const [startFailed, setStartFailed] = useState(false);
  const [answered, setAnswered] = useState<{ flowId: string; promptId: string } | null>(null);

  // Read the running sign-in on open and on pushed provider changes.
  const flowId = flow?.id;
  const running = flow?.status === 'running';
  useEffect(() => {
    if (flowId === undefined || !running || busy || statusError) return;
    let stopped = false;
    const fetchFlow = async (): Promise<void> => {
      const result = await readLogin(flowId);
      if (stopped) return;
      if ('error' in result) {
        setStatusError(result.error);
        return;
      }
      setFlow(result.flow);
    };
    void fetchFlow();
    return () => {
      stopped = true;
    };
  }, [flowId, running, onConnected, revision, busy, statusError]);

  const answer = useCallback(
    (target: LoginFlowSnapshot, promptId: string, value: string): void => {
      if (busy || statusError) return;
      setBusy(true);
      void answerLogin(target.id, promptId, value).then(async (result) => {
        const latest = await readLogin(target.id);
        if ('flow' in latest) {
          setFlow(latest.flow);
          if ('error' in result && latest.flow.prompt?.id === promptId) {
            setAnswered(null);
            setKeyValue('');
            setStatusError(result.error);
          }
        } else {
          if ('flow' in result) setFlow(result.flow);
          setKeyValue('');
          setAnswered(null);
          setStatusError(latest.error);
        }
        setBusy(false);
      });
    },
    [busy, statusError],
  );

  useEffect(() => {
    if (!busy && !statusError && flow?.status === 'succeeded') onConnected(flow.providerName);
  }, [busy, statusError, flow, onConnected]);

  // The key typed on the step answers the flow's first secret question; any other question asks in
  // the dialog, and so does a second secret question, so a refused key is never sent twice.
  const prompt = flow?.status === 'running' ? flow.prompt : undefined;
  const autoKey =
    flow !== null &&
    flow.type === 'api_key' &&
    prompt?.type === 'secret' &&
    answered?.flowId !== flow.id &&
    keyValue.trim() !== '';
  useEffect(() => {
    if (busy || statusError || !autoKey || flow === null || prompt === undefined) return;
    setAnswered({ flowId: flow.id, promptId: prompt.id });
    answer(flow, prompt.id, keyValue);
  }, [autoKey, flow, prompt, keyValue, answer, busy, statusError]);
  const asking = prompt !== undefined && !autoKey && answered?.promptId !== prompt.id;

  const providers = shown.map(providerView);
  const selected = providers.find((provider) => provider.id === selectedId);

  const connect = async (): Promise<void> => {
    if (selected === undefined || starting || running) return;
    setStartFailed(false);
    setStatusError(undefined);
    setAnswered(null);
    setStarting(true);
    const result = await startLogin(selected.id, connectsWithKey(selected, useKey) ? 'api_key' : 'oauth');
    setStarting(false);
    if ('flow' in result) setFlow(result.flow);
    else {
      setFlow(null);
      setStartFailed(true);
    }
  };

  let phase: OnboardingModelPhase = { kind: startFailed ? 'failed' : 'choose' };
  if (flow?.status === 'running' && flow.type === 'oauth' && !asking) {
    const url = lastEvent(flow, 'auth_url');
    const code = lastEvent(flow, 'device_code');
    phase = {
      kind: 'waiting',
      ...(url ? { signInUrl: url.url } : {}),
      ...(code ? { code: { userCode: code.userCode, verificationUri: code.verificationUri } } : {}),
    };
  } else if (flow?.status === 'succeeded') phase = { kind: 'connected' };
  else if (flow?.status === 'failed') phase = { kind: 'failed' };
  else if (flow?.status === 'cancelled') phase = { kind: 'unfinished' };

  const cancel = (): void => {
    if (flow === null || busy) return;
    setBusy(true);
    void cancelLogin(flow.id).then((result) => {
      if ('flow' in result) {
        setFlow(result.flow);
        setStatusError(undefined);
      } else setStatusError(result.error);
      setBusy(false);
    });
  };

  return (
    <>
      <OnboardingModelStep
        providers={providers}
        selectedId={selectedId}
        useKey={useKey}
        keyValue={keyValue}
        phase={phase}
        busy={busy || starting || (running && flow?.type === 'api_key')}
        onSelect={(id) => {
          if (starting || busy || running) return;
          setKeyValue('');
          setSelectedId(id);
          setUseKey(false);
          setStartFailed(false);
          setFlow((current) => (current?.status === 'running' ? current : null));
        }}
        onUseKeyChange={setUseKey}
        onKeyChange={setKeyValue}
        onConnect={() => void connect()}
        onCancel={cancel}
        {...(showAll || featured.length === 0 || featured.length === signable.length
          ? {}
          : { onShowAll: () => setShowAll(true) })}
        {...(onSkip === undefined ? {} : { onSkip })}
      />
      {flow && (asking || busy || statusError) ? (
        <LoginFlowDialog
          flow={flow}
          kind={classifyProvider(models, flow.providerId)}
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
          onAnswer={(promptId, value) => answer(flow, promptId, value)}
          onCancel={cancel}
          onClose={() => setFlow(null)}
        />
      ) : null}
    </>
  );
}

/**
 * First run, full window in place of the template, whenever this Po has no sessions yet. A host
 * with no model connected sets one up first, or skips it, and then the everyday Po opens in its
 * first session. A host that already had a model offers the ready-made Pos instead, one click
 * each. A skipped model, another Po and a name wait in the first chat's checklist.
 */
export function OnboardingFlow() {
  const account = useStore(accountStore, (state) => state);
  const [local, stay] = useState(false);
  if (
    ACCOUNT_JOURNEY_ENABLED &&
    !local &&
    account.checked &&
    !account.status.signedIn &&
    account.bridge &&
    account.openAccount
  )
    return <AccountStart step="welcome" local={() => stay(true)} signIn={account.openAccount} />;
  const openCloud =
    account.checked && account.status.signedIn && account.account?.cloud !== false ? account.openAccount : undefined;
  return <LocalOnboarding openCloud={openCloud} />;
}
function LocalOnboarding({ openCloud }: { openCloud: (() => void) | undefined }) {
  const navigate = useNavigate();
  const updateRequired = useStore(sessionsStore, (state) => state.updateRequired);
  const hydrated = useStore(workspacesStore, (state) => state.hydrated);
  const [providers, setProviders] = useState<readonly ProviderAuthSummary[] | 'unavailable' | null>(null);
  const [moving, setMoving] = useState(false);
  const { start, settingUpId, failed } = useStartPo();

  const reload = useCallback((): void => {
    void listProviders().then((result) => setProviders('providers' in result ? result.providers : 'unavailable'));
  }, []);
  useEffect(reload, [reload]);

  // Connected or skipped, the next step is the everyday Po's first chat.
  const next = useCallback((): void => {
    onboardingLogin(null);
    setMoving(true);
    const everyday = STARTER_POS.find((po) => po.id === START_HERE);
    if (everyday) start(everyday);
  }, [start]);
  const skip = () => {
    if (!openCloud) return next();
    onboardingLogin(null);
    openCloud();
  };
  const onConnected = useCallback((): void => {
    reload();
    next();
  }, [reload, next]);
  const openProviders = useCallback((): void => {
    void navigate({ to: '/settings/$section', params: { section: 'providers' } });
  }, [navigate]);

  // An outdated app cannot start sessions at all; the plain welcome says why.
  if (updateRequired) return <WelcomePanel />;
  if (providers === null || !hydrated) return <OnboardingLoadingStep />;

  const models =
    providers === 'unavailable'
      ? []
      : providers.filter((provider) => classifyProvider(providers, provider.id) === 'model');
  const modelConnected = models.some(isConnectedModel);
  // The step stays on screen while the everyday Po opens; a Po that could not open falls back to
  // the choice, with that Po saying why and a click to try again.
  const showModel = failed === undefined && (!modelConnected || moving);
  const failedAction =
    failed !== undefined &&
    (!modelConnected || /no model is configured|no signed-in model|settings > providers/i.test(failed.error))
      ? {
          label: t('webDashboard.onboarding.choose.openProviders', 'Open Settings > Providers'),
          onClick: openProviders,
        }
      : undefined;
  return (
    <>
      {/* Packs arrive with plugins, so the picker's list follows the registry. */}
      <LanguagePicker />
      {showModel && providers === 'unavailable' ? (
        <div>
          <p role="alert">
            {t('webDashboard.onboarding.modelUnknown', 'Po could not check whether a model is connected.')}
          </p>
          <Button variant="outline" type="button" onClick={reload}>
            {t('webDashboard.onboarding.retryModels', 'Try again')}
          </Button>
          <Button variant="outline" type="button" disabled={settingUpId !== undefined} onClick={skip}>
            {t('webDashboard.onboarding.skipModels', 'Skip for now')}
          </Button>
        </div>
      ) : showModel ? (
        <ModelStep models={models} onConnected={onConnected} {...(settingUpId === undefined ? { onSkip: skip } : {})} />
      ) : (
        <ChoosePoStep
          pos={STARTER_POS}
          standalone
          {...(settingUpId === undefined ? {} : { settingUpId })}
          {...(failed === undefined ? {} : { failed })}
          {...(failedAction === undefined ? {} : { failedAction })}
          onChoose={start}
        />
      )}
    </>
  );
}
