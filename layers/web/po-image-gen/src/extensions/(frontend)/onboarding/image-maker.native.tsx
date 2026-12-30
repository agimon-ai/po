import { defineOnboarding, t, useT, type OnboardingProps } from '@agimon-ai/po-core/native';
import { Button, fontOf } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { useState } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { CODEX_PROVIDER } from '../../../constants/imagegen';

/** Native setup body for Image maker, mounted inside the phone app's PluginOnboardingScreen. */
function NativeImageMakerSetup({ signIn, openSettings, onComplete }: OnboardingProps) {
  const tr = useT();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  const start = async (): Promise<void> => {
    setBusy(true);
    setFailed(false);
    const outcome = await signIn(CODEX_PROVIDER);
    setBusy(false);
    if (outcome === 'signed-in') onComplete();
    else setFailed(outcome === 'failed');
  };

  return (
    <View style={styles.body}>
      <Text style={styles.text}>
        {tr(
          'imageGen.setup.explanation',
          'Image maker uses your ChatGPT account to make pictures. Each picture counts toward your ChatGPT plan.',
        )}
      </Text>
      <Text style={styles.small}>
        {tr(
          'imageGen.setup.codex',
          'Image maker uses your OpenAI Codex sign-in. You do not need to select a chat model.',
        )}
      </Text>
      <Button variant="primary" disabled={busy} loading={busy} onPress={() => void start()}>
        {tr('imageGen.setup.signIn', 'Sign in with ChatGPT')}
      </Button>
      <Button variant="outline" disabled={busy} onPress={() => openSettings?.('providers', { anchor: 'openai-codex' })}>
        {tr('imageGen.setup.openProviders', 'Open Providers')}
      </Button>
      {failed ? (
        <Text style={styles.small}>
          {tr('imageGen.setup.failed', "The sign-in didn't finish. Try again whenever you're ready.")}
        </Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  body: {
    gap: theme.spacing(3),
  },
  text: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeightRelaxed.base,
    color: theme.colors.text,
  },
  small: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeightRelaxed.sm,
    color: theme.colors.dim,
  },
}));

/** Image maker works once the "OpenAI Codex" sign-in exists; it may be on before that. */
export default defineOnboarding({
  id: 'image-maker',
  activation: 'before-setup',
  status: async ({ isSignedIn }) =>
    (await isSignedIn(CODEX_PROVIDER))
      ? { state: 'ready', detail: t('imageGen.setup.ready', 'Signed in to OpenAI Codex.') }
      : { state: 'needs-setup', detail: t('imageGen.setup.needed', 'Sign in to OpenAI Codex.') },
  component: NativeImageMakerSetup,
});
