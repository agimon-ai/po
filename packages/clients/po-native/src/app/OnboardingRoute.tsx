import { encodeBase64, t, useLocale } from '@agimon-ai/po-core/native';
import { LoadingState } from '@agimon-ai/po-native-components';
import {
  createStarterProfile,
  ensureStarterProfiles,
  invokeModeAction,
  saveStarterAboutYou,
  STARTER_POS,
  type StarterPo,
  subscribeWebPluginRegistry,
  waitForSession,
  webPluginRegistryRevision,
  whenSessionReady,
} from '@agimon-ai/po-web-dashboard/core';
import { useFocusEffect } from '@react-navigation/native';
import { type ReactNode, useCallback, useState, useSyncExternalStore } from 'react';
import { Image, View } from 'react-native';

import { AboutYouStep, ChoosePoDeck, ConnectProviderStep, LanguagePicker } from '../screens/HostedOnboarding';
import { apiTransportForHost } from '../services/apiTransport';
import { openFirstSession } from '../services/hostActions';
import { listProviders } from '../services/settingsApi';
import { crewArt } from './crew';
import { rememberFirstSessionWelcome } from './firstSteps';
import { nativeLocales, setLocalePick } from './locale';

const FILL = { flex: 1 } as const;

/** A first-run screen with the language switch over its top-right corner. Packs arrive with computers. */
export function WithOnboardingLanguage({ children }: { children: ReactNode }) {
  useSyncExternalStore(subscribeWebPluginRegistry, webPluginRegistryRevision);
  const locale = useLocale();
  return (
    <View style={FILL}>
      {children}
      <LanguagePicker locales={nativeLocales()} value={locale} onChange={setLocalePick} />
    </View>
  );
}

/** Read when it is shown, so it follows the language. */
const notListed = () =>
  t(
    'native.onboarding.notListed',
    'Your Po is ready, but its conversation has not shown up yet. Pull to refresh Home.',
  );

/** The panda as a PNG data URL for the profile; undefined if it cannot be read, so the Po starts without one. */
async function avatarPngBase64(po: StarterPo): Promise<string | undefined> {
  try {
    const uri = Image.resolveAssetSource(crewArt(po.id).face)?.uri;
    if (uri === undefined) return undefined;
    const response = await fetch(uri);
    if (!response.ok) return undefined;
    return `data:image/png;base64,${encodeBase64(new Uint8Array(await response.arrayBuffer()))}`;
  } catch {
    return undefined;
  }
}

/**
 * The phone's first run on a computer with no sessions yet: an AI provider if none is connected, then
 * the deck, then About you, then the Po's first session with Help mode on. That session ends it.
 */
export function OnboardingRoute({
  hostId,
  onOpenSession,
  onConnectProvider,
}: {
  hostId: string;
  onOpenSession: (sessionId: string) => void;
  onConnectProvider: () => void;
}) {
  const [provider, setProvider] = useState<'checking' | 'connected' | 'missing'>('checking');
  const [po, setPo] = useState<StarterPo | null>(null);
  const [settingUpId, setSettingUpId] = useState<string | undefined>(undefined);
  const [failed, setFailed] = useState<{ id: string; error: string } | undefined>(undefined);
  const [name, setName] = useState('');
  const [interests, setInterests] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  // Read again on coming back from the Providers screen.
  useFocusEffect(
    useCallback(() => {
      let active = true;
      void listProviders(hostId).then((result) => {
        if (!active) return;
        // An unreadable list must not trap anyone in setup, so it counts as connected.
        const connected =
          !('providers' in result) ||
          result.providers.some((entry) => entry.kind !== 'po-feature' && entry.authenticated !== undefined);
        setProvider(connected ? 'connected' : 'missing');
      });
      return () => {
        active = false;
      };
    }, [hostId]),
  );

  const choose = async (chosen: StarterPo): Promise<void> => {
    setFailed(undefined);
    setSettingUpId(chosen.id);
    const ready = await createStarterProfile(chosen, apiTransportForHost(hostId), await avatarPngBase64(chosen));
    setSettingUpId(undefined);
    if (ready) setPo(chosen);
    else
      setFailed({
        id: chosen.id,
        error: t('native.onboarding.profileFailed', "{name} couldn't get ready. Try again.", { name: chosen.name }),
      });
  };

  // The new session ends this flow, so only a failure comes back here.
  const finish = async (chosen: StarterPo): Promise<void> => {
    if (busy) return;
    setError('');
    setBusy(true);
    const fail = (message: string) => {
      setBusy(false);
      setError(message);
    };
    const transport = apiTransportForHost(hostId);
    if (!(await saveStarterAboutYou(name, interests, transport)))
      return fail(
        t(
          'native.onboarding.saveFailed',
          "{name} couldn't save that just now. Your answers are still here, so you can try again.",
          { name: chosen.name },
        ),
      );
    const failedProfile = await ensureStarterProfiles(chosen, transport, avatarPngBase64);
    if (failedProfile !== undefined)
      return fail(
        t('native.onboarding.profileFailed', "{name} couldn't get ready. Try again.", {
          name: failedProfile.name,
        }),
      );
    const opened = await openFirstSession(hostId, chosen);
    if ('error' in opened) return fail(opened.error);
    const { sessionId } = opened;
    rememberFirstSessionWelcome({ sessionId, poId: chosen.id, name: name.trim(), interests: interests.trim() });
    if (!(await waitForSession(sessionId))) return fail(notListed());
    // The mode's own activate action over the modes API, as the mode menu sends it: a mode already on stays on.
    void whenSessionReady(sessionId, () => invokeModeAction('help', 'activate', sessionId, transport));
    onOpenSession(sessionId);
  };

  if (provider === 'checking')
    return <LoadingState label={t('native.onboarding.checkingProvider', 'Checking your AI provider…')} size="page" />;
  if (provider === 'missing')
    return (
      <WithOnboardingLanguage>
        <ConnectProviderStep onConnect={onConnectProvider} />
      </WithOnboardingLanguage>
    );
  if (po === null)
    return (
      <WithOnboardingLanguage>
        <ChoosePoDeck
          pos={STARTER_POS}
          {...(settingUpId === undefined ? {} : { settingUpId })}
          {...(failed === undefined ? {} : { failed })}
          onChoose={(chosen) => void choose(chosen)}
        />
      </WithOnboardingLanguage>
    );
  return (
    <WithOnboardingLanguage>
      <AboutYouStep
        po={po}
        name={name}
        interests={interests}
        busy={busy}
        {...(error === '' ? {} : { error })}
        onNameChange={setName}
        onInterestsChange={setInterests}
        onBack={() => {
          setError('');
          setPo(null);
        }}
        onContinue={() => void finish(po)}
      />
    </WithOnboardingLanguage>
  );
}
