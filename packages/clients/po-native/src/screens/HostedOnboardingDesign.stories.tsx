/*
 * Design target: the phone's first run after Po Cloud sign-in. Mirrors Web/Onboarding/Hosted sign-up:
 * choose your Po, optionally say who you are, then meet them in the first session with Help mode on.
 * Every view is the app's own component; only the stack header and composer stand-ins are drawn here.
 */
import { Button, fontOf, Input, LoadingState, SendIcon } from '@agimon-ai/po-native-components';
import { STARTER_POS, type StarterPo } from '@agimon-ai/po-web-dashboard/core';
import { type ReactNode, useState } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { type DesignScheme, PhoneFrame } from './designFrame';
import {
  AboutYouStep,
  ChoosePoDeck,
  FirstSessionWelcome as Welcome,
  Painting,
  SignInFormStep,
  SignInWelcomeStep,
  SignInCodeView,
  ConnectProviderStep,
  LanguagePicker,
} from './HostedOnboarding';

const devPo: StarterPo = STARTER_POS.find((po) => po.id === 'coding') ?? STARTER_POS[0]!;
const INTERESTS = 'Shipping my side project, TypeScript, running.';
const noop = (): void => undefined;
/** Packs arrive with the person's computers, so before sign-in English is the only language offered. */
const NO_PACKS: readonly { name: string; nativeLabel: string }[] = [];
const LOCALES = [
  { name: 'vi', nativeLabel: 'Tiếng Việt' },
  { name: 'zh-CN', nativeLabel: '简体中文' },
];

type SignInStep = 'welcome' | 'email' | 'code' | 'team';

/** Po Cloud email code, then the team, as AccountView drives them; only the look changed. */
function SignIn({ step, error, busy = false }: { step: SignInStep; error?: string; busy?: boolean }) {
  if (step === 'welcome') return <WelcomeTarget busy={busy} />;
  if (step === 'code') return <CodeTarget value={error ? '000000' : ''} error={error} />;
  const page = {
    email: {
      title: 'Continue with email',
      summary: 'We will send you a code. No password to remember.',
      label: 'Email',
      kind: 'email',
      value: 'alex@example.com',
      primary: 'Send code',
      secondary: 'Use a different sign-in server',
      onBack: noop,
    },
    team: {
      title: 'Name your team',
      summary: 'Your sessions and settings live in a team. You can invite people later.',
      label: 'Team name',
      kind: 'text',
      value: 'Ngo family',
      primary: 'Create team',
      secondary: 'Use a different email',
    },
  } as const;
  return <SignInFormStep {...page[step]} error={error} onChangeText={noop} onPrimary={noop} onSecondary={noop} />;
}

function WelcomeTarget({ busy = false }: { busy?: boolean }) {
  return <SignInWelcomeStep busy={busy} onEmail={noop} onConnectComputer={noop} onOwnServer={noop} />;
}

type CodeFixture = {
  value?: string;
  error?: string | undefined;
  busy?: boolean;
  expired?: boolean;
  resend?: boolean;
  reconcile?: boolean;
};
function CodeTarget({
  value = '',
  error,
  busy = false,
  expired = false,
  resend = false,
  reconcile = false,
}: CodeFixture) {
  const [digits, setDigits] = useState(value);
  return (
    <SignInCodeView
      email="alex@example.com"
      digits={digits}
      busy={busy}
      error={error}
      reconcile={reconcile}
      expiresIn={expired ? 0 : resend ? 228 : 288}
      resendIn={resend ? 0 : 18}
      onChangeText={(text) => setDigits(text.replace(/\D/gu, '').slice(0, 6))}
      onPrimary={noop}
      onSecondary={noop}
      onBack={noop}
    />
  );
}

function ChooseAssistant(props: { settingUpId?: string; failedId?: string; start?: number; dragX?: number }) {
  return (
    <ChoosePoDeck
      pos={STARTER_POS}
      onChoose={noop}
      {...(props.settingUpId === undefined ? {} : { settingUpId: props.settingUpId })}
      {...(props.failedId === undefined
        ? {}
        : {
            failed: {
              id: props.failedId,
              error: `${devPo.name} couldn't get ready. Nothing was changed, so try again.`,
            },
          })}
      {...(props.start === undefined ? {} : { start: props.start })}
      {...(props.dragX === undefined ? {} : { dragX: props.dragX })}
    />
  );
}

function AboutYou({ name, interests, error }: { name: string; interests: string; error?: string }) {
  return (
    <AboutYouStep
      po={devPo}
      name={name}
      interests={interests}
      {...(error === undefined ? {} : { error })}
      onNameChange={noop}
      onInterestsChange={noop}
      onBack={noop}
      onContinue={noop}
    />
  );
}

/** The first session's empty conversation, under stand-ins for the stack header and composer the app draws. */
function FirstSession({ po, interests }: { po: StarterPo; name: string; interests: string }) {
  return (
    <Painting>
      <View style={styles.navBar}>
        <Text style={styles.navTitle}>{po.name}</Text>
      </View>
      <Welcome po={po} interests={interests} readDraft={() => ''} onInsert={noop} />
      <View style={styles.composer}>
        <Input
          style={styles.composerInput}
          accessibilityLabel={`Message ${po.name}`}
          placeholder={`Tell ${po.name} what you'd like done…`}
        />
        <Button variant="primary" size="icon-md" accessibilityLabel="Send" disabled>
          <SendIcon size={16} color="on-selected" />
        </Button>
      </View>
    </Painting>
  );
}

function Phone({
  scheme = 'light',
  locales = LOCALES,
  language = true,
  languageOpen,
  children,
}: {
  scheme?: DesignScheme;
  locales?: readonly { name: string; nativeLabel: string }[];
  /** The first session is the ordinary session screen, so it has no language switch. */
  language?: boolean;
  languageOpen?: boolean;
  children: ReactNode;
}) {
  return (
    <PhoneFrame scheme={scheme}>
      {children}
      {language ? <LanguagePicker locales={locales} value="en" onChange={noop} defaultOpen={languageOpen} /> : null}
    </PhoneFrame>
  );
}

export const meta = { title: 'Native/Design/Hosted onboarding', tags: ['style-system', 'mockup', 'native'] };
export default meta;

/** Sign-in on a phone: email or your own server only. */
export const SignInWelcome = {
  render: () => (
    <Phone locales={NO_PACKS}>
      <SignIn step="welcome" />
    </Phone>
  ),
};
export const SignInEmail = {
  render: () => (
    <Phone locales={NO_PACKS}>
      <SignIn step="email" />
    </Phone>
  ),
};
export const SignInCode = {
  render: () => (
    <Phone locales={NO_PACKS}>
      <SignIn step="code" />
    </Phone>
  ),
};
export const SignInCodeWrong = {
  render: () => (
    <Phone locales={NO_PACKS}>
      <SignIn step="code" error="That code is wrong or expired. Send a new code to try again." />
    </Phone>
  ),
};
export const SignInCodePartial = {
  render: () => (
    <Phone>
      <CodeTarget value="032" />
    </Phone>
  ),
};
export const SignInCodeChecking = {
  render: () => (
    <Phone>
      <CodeTarget busy value="032194" />
    </Phone>
  ),
};
export const SignInCodeExpired = {
  render: () => (
    <Phone>
      <CodeTarget expired />
    </Phone>
  ),
};
export const SignInCodeResend = {
  render: () => (
    <Phone>
      <CodeTarget resend />
    </Phone>
  ),
};
export const SignInCodeRateLimited = {
  render: () => (
    <Phone>
      <CodeTarget resend error="Too many requests. Wait a few minutes and try again." />
    </Phone>
  ),
};
export const SignInCodeReconcile = {
  render: () => (
    <Phone>
      <CodeTarget reconcile />
    </Phone>
  ),
};
export const SignInCodeDark = {
  render: () => (
    <Phone scheme="dark">
      <CodeTarget value="032" />
    </Phone>
  ),
};
export const SignInCodeLargeText = {
  render: () => (
    <PhoneFrame scheme="light" fontScale={1.4} width={375} height={667}>
      <CodeTarget />
    </PhoneFrame>
  ),
};
export const SignInWelcomeLargeText = {
  render: () => (
    <PhoneFrame scheme="light" fontScale={1.4} width={375} height={667}>
      <WelcomeTarget />
    </PhoneFrame>
  ),
};
export const SignInTeam = {
  render: () => (
    <Phone locales={NO_PACKS}>
      <SignIn step="team" />
    </Phone>
  ),
};
export const SignInWelcomeDark = {
  render: () => (
    <Phone scheme="dark" locales={NO_PACKS}>
      <SignIn step="welcome" />
    </Phone>
  ),
};
export const SignInWelcomeChecking = {
  render: () => (
    <Phone>
      <SignIn step="welcome" busy />
    </Phone>
  ),
};
/** Before sign-in no computer has sent its packs yet, so the sheet offers English alone. */
export const SignInLanguageMenu = {
  render: () => (
    <Phone locales={NO_PACKS} languageOpen>
      <SignIn step="welcome" />
    </Phone>
  ),
};
/** While Po asks the computer whether an AI provider is connected: quiet rows, never a blank screen. */
export const ProviderCheck = {
  render: () => (
    <Phone>
      <LoadingState label="Checking your AI provider…" size="page" />
    </Phone>
  ),
};
/** Before the deck, only when the computer has no AI provider yet; Connect opens the Providers screen. */
export const ConnectProvider = {
  render: () => (
    <Phone>
      <ConnectProviderStep onConnect={noop} />
    </Phone>
  ),
};
export const ConnectProviderDark = {
  render: () => (
    <Phone scheme="dark">
      <ConnectProviderStep onConnect={noop} />
    </Phone>
  ),
};
/** Once a computer connects, its packs join English, each named in its own language. */
export const LanguageMenuOpen = {
  render: () => (
    <Phone languageOpen>
      <ChooseAssistant />
    </Phone>
  ),
};
/** Step 1 of 2, after Po Cloud sign-in and team. */
export const Playground = {
  render: () => (
    <Phone>
      <ChooseAssistant />
    </Phone>
  ),
};
/** Mid-swipe to the right: the card tilts and the jade Choose label fades in. */
export const ChooseBotSwipingRight = {
  render: () => (
    <Phone>
      <ChooseAssistant start={2} dragX={90} />
    </Phone>
  ),
};
/** Mid-swipe to the left: the quiet Next label, never red, since passing on a Po is not a failure. */
export const ChooseBotSwipingLeft = {
  render: () => (
    <Phone>
      <ChooseAssistant start={2} dragX={-90} />
    </Phone>
  ),
};
export const ChooseBotSettingUp = {
  render: () => (
    <Phone>
      <ChooseAssistant start={2} settingUpId="coding" />
    </Phone>
  ),
};
export const ChooseBotFailed = {
  render: () => (
    <Phone>
      <ChooseAssistant start={2} failedId="coding" />
    </Phone>
  ),
};
export const AboutYouEmpty = {
  render: () => (
    <Phone>
      <AboutYou name="" interests="" />
    </Phone>
  ),
};
export const AboutYouFilled = {
  render: () => (
    <Phone>
      <AboutYou name="Alex" interests={INTERESTS} />
    </Phone>
  ),
};
export const AboutYouFailed = {
  render: () => (
    <Phone>
      <AboutYou
        name="Alex"
        interests={INTERESTS}
        error="Dev Po couldn't save that just now. Your answers are still here, so you can try again."
      />
    </Phone>
  ),
};
export const FirstSessionWelcome = {
  render: () => (
    <Phone language={false}>
      <FirstSession po={devPo} name="Alex" interests={INTERESTS} />
    </Phone>
  ),
};
export const FirstSessionWithoutName = {
  render: () => (
    <Phone language={false}>
      <FirstSession po={devPo} name="" interests="" />
    </Phone>
  ),
};
export const ChooseBotDark = {
  render: () => (
    <Phone scheme="dark">
      <ChooseAssistant />
    </Phone>
  ),
};
export const AboutYouFilledDark = {
  render: () => (
    <Phone scheme="dark">
      <AboutYou name="Alex" interests={INTERESTS} />
    </Phone>
  ),
};
export const FirstSessionWelcomeDark = {
  render: () => (
    <Phone scheme="dark" language={false}>
      <FirstSession po={devPo} name="Alex" interests={INTERESTS} />
    </Phone>
  ),
};

const styles = StyleSheet.create((theme, rt) => {
  const sans = fontOf(theme.fontFamily.sans);
  const text = (size: 'base' | '2xl' | 'lg', color: string) => ({
    fontFamily: sans,
    fontSize: theme.fontSize[size],
    lineHeight: theme.lineHeight[size],
    color,
  });
  return {
    navBar: {
      paddingTop: rt.insets.top + theme.spacing(3),
      paddingBottom: theme.spacing(3),
      alignItems: 'center',
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: theme.colors['border-soft'],
      backgroundColor: theme.colors.bg,
    },
    navTitle: { ...text('base', theme.colors.hi), fontWeight: theme.fontWeight.semibold },
    composer: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: theme.spacing(2),
      paddingHorizontal: theme.spacing(4),
      paddingTop: theme.spacing(2),
      paddingBottom: rt.insets.bottom + theme.spacing(3),
      backgroundColor: theme.colors.bg,
    },
    composerInput: { flex: 1 },
  };
});
