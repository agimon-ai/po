/*
 * The phone's first run: choose a Po on a deck of cards, optionally say who you are, then meet them in
 * the first session with Help mode on. The same five Pos and starters as the web (po-web-dashboard
 * starterPos), drawn for a phone on ink-wash silk.
 */
import { DEFAULT_LOCALE, type LocaleTag, t } from '@agimon-ai/po-core/native';
import {
  InfoStrip,
  Badge,
  Button,
  CheckIcon,
  fontOf,
  Input,
  GlobeIcon,
  Label,
  ListRow,
  Panel,
  EmptyState,
  StepForwardIcon,
  Spinner,
  Select,
  Textarea,
} from '@agimon-ai/po-native-components';
import { START_HERE, starterPoCopy, type StarterPo, startersFor } from '@agimon-ai/po-web-dashboard/core';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import {
  AppState,
  KeyboardAvoidingView,
  AccessibilityInfo,
  Animated,
  Image,
  ImageBackground,
  PanResponder,
  ScrollView,
  Text,
  View,
} from 'react-native';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';

import inkDay from '../../assets/onboarding/ink-day.webp';
import inkNight from '../../assets/onboarding/ink-night.webp';
import welcomePosNight from '../../assets/onboarding/welcome-pos-night.png';
import welcomePos from '../../assets/onboarding/welcome-pos.png';
import { crewArt } from '../app/crew';

/** Whether the person asked the system for less motion; the deck then moves without tilting or flying. */
function useReduceMotion(): boolean {
  const [reduce, setReduce] = useState(false);
  useEffect(() => {
    let active = true;
    void AccessibilityInfo.isReduceMotionEnabled().then(
      (enabled) => active && setReduce(enabled),
      // Unknown means the default motion, which every control still works with.
      () => undefined,
    );
    const subscription = AccessibilityInfo.addEventListener('reduceMotionChanged', setReduce);
    return () => {
      active = false;
      subscription.remove();
    };
  }, []);
  return reduce;
}

/**
 * A quiet ink-wash parchment behind first run, day or night with the theme: the desktop eucalyptus
 * backdrop's style, redrawn for a phone so the cards on top keep the stage. Faint eucalyptus only at the corners.
 */
export function Painting({ children }: { children: ReactNode }) {
  const { theme } = useUnistyles();
  return (
    <ImageBackground
      source={theme.scheme === 'dark' ? inkNight : inkDay}
      resizeMode="cover"
      style={styles.painting}
      accessibilityIgnoresInvertColors
    >
      {children}
    </ImageBackground>
  );
}

/** How far a card travels before letting go chooses (right) or moves on (left). */
const SWIPE_THRESHOLD = 110;
const FLY_OUT = 480;

export interface ChoosePoDeckProps {
  pos: readonly StarterPo[];
  /** The Po being set up; the deck holds still until it is ready or fails. */
  settingUpId?: string;
  failed?: { id: string; error: string };
  onChoose: (po: StarterPo) => void;
  /** Which card is on top first; the deck wraps, so no Po is lost. */
  start?: number;
  /** A frozen drag offset, so a story can show the mid-swipe state. */
  dragX?: number;
}

/**
 * Step 1 of 2: one Po at a time on a deck. Swipe right (or tap Choose) sets that Po up; swipe left
 * (or tap Next) shows the next one. The two buttons and the card's accessibility actions do the same
 * as the swipes, so nobody has to drag.
 */
export function ChoosePoDeck({ pos, settingUpId, failed, onChoose, start, dragX = 0 }: ChoosePoDeckProps) {
  const reduceMotion = useReduceMotion();
  const [index, setIndex] = useState(
    () =>
      start ??
      Math.max(
        0,
        pos.findIndex((po) => po.id === START_HERE),
      ),
  );
  const x = useRef(new Animated.Value(dragX)).current;
  const po = pos[index % pos.length]!;
  const settingUp = settingUpId === po.id;
  const failure = failed !== undefined && failed.id === po.id ? failed.error : undefined;
  const busy = settingUpId !== undefined;

  const next = (): void => {
    if (busy) return;
    if (reduceMotion) {
      setIndex((current) => current + 1);
      x.setValue(0);
      return;
    }
    Animated.timing(x, { toValue: -FLY_OUT, duration: 180, useNativeDriver: false }).start(() => {
      setIndex((current) => current + 1);
      x.setValue(0);
    });
  };
  const choose = (): void => {
    if (busy) return;
    if (reduceMotion) x.setValue(0);
    else Animated.spring(x, { toValue: 0, useNativeDriver: false }).start();
    onChoose(po);
  };
  const latest = useRef({ next, choose, busy });
  latest.current = { next, choose, busy };
  const pan = useRef(
    PanResponder.create({
      onMoveShouldSetPanResponder: (_, gesture) => !latest.current.busy && Math.abs(gesture.dx) > 8,
      onPanResponderMove: (_, gesture) => x.setValue(gesture.dx),
      onPanResponderRelease: (_, gesture) => {
        if (gesture.dx > SWIPE_THRESHOLD) latest.current.choose();
        else if (gesture.dx < -SWIPE_THRESHOLD) latest.current.next();
        else Animated.spring(x, { toValue: 0, useNativeDriver: false }).start();
      },
    }),
  ).current;

  const rotate = x.interpolate({
    inputRange: [-200, 0, 200],
    outputRange: reduceMotion ? ['0deg', '0deg', '0deg'] : ['-10deg', '0deg', '10deg'],
  });
  const chooseOpacity = x.interpolate({ inputRange: [0, SWIPE_THRESHOLD], outputRange: [0, 1], extrapolate: 'clamp' });
  const nextOpacity = x.interpolate({ inputRange: [-SWIPE_THRESHOLD, 0], outputRange: [1, 0], extrapolate: 'clamp' });
  const copy = starterPoCopy(po, t);
  const behind = [1, 2].map((offset) => pos[(index + offset) % pos.length]!);

  return (
    <Painting>
      <View style={styles.content}>
        <View style={styles.header}>
          <Text style={styles.step}>{t('native.onboarding.step1', 'Step 1 of 2')}</Text>
          <Text style={styles.title} accessibilityRole="header">
            {t('native.onboarding.deck.title', 'Who would you like by your side?')}
          </Text>
        </View>
        <View style={styles.deck}>
          {behind
            .slice()
            .reverse()
            .map((card, layer) => (
              <View key={card.id} style={[styles.deckCard, layer === 0 ? styles.behind2 : styles.behind1]}>
                <ImageBackground
                  source={crewArt(card.id).body}
                  resizeMode="contain"
                  style={styles.cardInner}
                  imageStyle={styles.cardArt}
                />
              </View>
            ))}
          <Animated.View
            {...pan.panHandlers}
            accessible
            accessibilityLabel={t('native.onboarding.deck.cardLabel', '{name}, your {role}. {purpose}', {
              name: copy.name,
              role: copy.role.toLowerCase(),
              purpose: copy.purpose,
            })}
            accessibilityActions={[
              { name: 'activate', label: t('native.onboarding.deck.chooseName', 'Choose {name}', { name: copy.name }) },
              { name: 'next', label: t('native.onboarding.deck.nextPo', 'Next Po') },
            ]}
            onAccessibilityAction={(event) => {
              if (event.nativeEvent.actionName === 'activate') choose();
              else next();
            }}
            style={[
              styles.deckCard,
              settingUp ? styles.cardActive : null,
              failure ? styles.cardFailed : null,
              { transform: [{ translateX: x }, { rotate }] },
            ]}
          >
            <ImageBackground
              source={crewArt(po.id).body}
              resizeMode="contain"
              style={styles.cardInner}
              imageStyle={styles.cardArt}
              accessibilityIgnoresInvertColors
            >
              <View style={styles.titleBar}>
                <Text style={styles.deckName} numberOfLines={1}>
                  {copy.name}
                </Text>
              </View>
              {po.id === START_HERE ? (
                <Badge size="sm" tone="green" style={styles.startHere}>
                  {t('native.onboarding.deck.startHere', 'Start here')}
                </Badge>
              ) : null}
              <Animated.View style={[styles.stamp, styles.stampChoose, { opacity: chooseOpacity }]}>
                <Text style={styles.stampChooseText}>{t('native.onboarding.deck.choose', 'Choose')}</Text>
              </Animated.View>
              <Animated.View style={[styles.stamp, styles.stampNext, { opacity: nextOpacity }]}>
                <Text style={styles.stampNextText}>{t('native.onboarding.deck.next', 'Next')}</Text>
              </Animated.View>
              <View style={styles.deckBody}>
                <View style={styles.typeLine}>
                  <Text style={styles.typeText}>{copy.role}</Text>
                </View>
                {settingUp ? (
                  <View style={styles.cue}>
                    <Spinner color="green" />
                    <Text style={styles.cueActive}>
                      {t('native.onboarding.deck.gettingReady', 'Getting {name} ready…', { name: copy.name })}
                    </Text>
                  </View>
                ) : failure ? (
                  <Text style={styles.error} accessibilityRole="alert">
                    {failure}
                  </Text>
                ) : (
                  copy.starters.map((ask) => (
                    <View key={ask} style={styles.move}>
                      <Text style={styles.moveText}>{`“${ask}”`}</Text>
                    </View>
                  ))
                )}
                <View style={styles.flavourRule} />
                <Text style={styles.flavour}>{copy.purpose}</Text>
              </View>
            </ImageBackground>
          </Animated.View>
        </View>
        <View style={styles.controls}>
          <View style={styles.deckActions}>
            <View style={styles.roundAction}>
              <Button
                variant="outline"
                disabled={busy}
                onPress={next}
                accessibilityLabel={t('native.onboarding.deck.nextPo', 'Next Po')}
                style={[styles.round, styles.roundNext]}
              >
                <StepForwardIcon size={22} color="dim" />
              </Button>
              <Text style={styles.roundLabel}>{t('native.onboarding.deck.next', 'Next')}</Text>
            </View>
            <View style={styles.roundAction}>
              <Button
                variant="primary"
                disabled={busy}
                onPress={choose}
                accessibilityLabel={t('native.onboarding.deck.chooseName', 'Choose {name}', { name: copy.name })}
                style={[styles.round, styles.roundChoose]}
              >
                <CheckIcon size={30} color="on-selected" />
              </Button>
              <Text style={styles.roundLabel}>{t('native.onboarding.deck.choose', 'Choose')}</Text>
            </View>
          </View>
          <Text style={styles.counter}>
            {t('native.onboarding.deck.counter', '{index} of {total} · swipe right to choose', {
              index: (index % pos.length) + 1,
              total: pos.length,
            })}
          </Text>
        </View>
      </View>
    </Painting>
  );
}

export interface AboutYouStepProps {
  po: StarterPo;
  name: string;
  interests: string;
  busy?: boolean;
  error?: string;
  onNameChange: (name: string) => void;
  onInterestsChange: (interests: string) => void;
  onBack: () => void;
  onContinue: () => void;
}

/** Step 2 of 2: both fields optional; Continue always works, and the Po can still be changed. */
export function AboutYouStep(props: AboutYouStepProps) {
  const { po, busy = false, error } = props;
  const copy = starterPoCopy(po, t);
  return (
    <Painting>
      <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
        <View style={styles.aboutCard}>
          <View style={styles.aboutHeader}>
            <View>
              <Image source={crewArt(po.id).body} style={styles.bigAvatar} accessibilityIgnoresInvertColors />
              <View style={styles.readyTick}>
                <CheckIcon size={14} color="on-selected" />
              </View>
            </View>
            <Text style={styles.step}>
              {t('native.onboarding.step2', 'Step 2 of 2 · {name} is ready', { name: copy.name })}
            </Text>
            <Text style={styles.cardTitle} accessibilityRole="header">
              {t('native.onboarding.about.title', 'Tell {name} about you', { name: copy.name })}
            </Text>
            <Text style={styles.centred}>
              {t(
                'native.onboarding.about.body',
                'Share a little about yourself so you start off as friends, not strangers.',
              )}
            </Text>
          </View>
          <View style={styles.field}>
            <Label>{t('native.onboarding.about.name', 'Name')}</Label>
            <Input
              accessibilityLabel={t('native.onboarding.about.name', 'Name')}
              value={props.name}
              placeholder={t('native.onboarding.about.namePlaceholder', 'What should Po call you?')}
              autoComplete="given-name"
              onChangeText={props.onNameChange}
            />
          </View>
          <View style={styles.field}>
            <Label>{t('native.onboarding.about.interests', 'What are you interested in?')}</Label>
            <Textarea
              accessibilityLabel={t('native.onboarding.about.interests', 'What are you interested in?')}
              rows={3}
              value={props.interests}
              placeholder={t(
                'native.onboarding.about.interestsPlaceholder',
                'Your work, your hobbies, what you would like help with.',
              )}
              onChangeText={props.onInterestsChange}
            />
            <Text style={styles.hint}>
              {t(
                'native.onboarding.about.interestsHint',
                'Optional. {name} uses it to suggest where to start. You can change it later in Settings.',
                { name: copy.name },
              )}
            </Text>
          </View>
          {error ? (
            <Text style={styles.error} accessibilityRole="alert">
              {error}
            </Text>
          ) : null}
          <View style={styles.actions}>
            <Button
              variant="primary"
              size="lg"
              loading={busy}
              loadingLabel={t('native.common.saving', 'Saving')}
              onPress={props.onContinue}
            >
              {t('native.common.continue', 'Continue')}
            </Button>
            <Button variant="ghost" size="lg" disabled={busy} onPress={props.onBack}>
              {t('native.onboarding.about.differentPo', 'Choose a different Po')}
            </Button>
          </View>
        </View>
      </ScrollView>
    </Painting>
  );
}

/** Starter presses edit only text. The composer retains its own files and captures. */
export function FirstSessionWelcome({
  po,
  interests,
  avatarUrl,
  readDraft,
  onInsert,
}: {
  po?: StarterPo;
  interests?: string;
  avatarUrl?: string;
  readDraft: () => string;
  onInsert: (text: string) => void;
}) {
  const [replacement, setReplacement] = useState<string>();
  const examples =
    po && interests?.trim()
      ? startersFor(po, interests, t)
      : [t('native.welcome.trip', 'Plan a day trip by train'), t('native.welcome.dinner', 'Help me plan dinner')];
  function insert(text: string) {
    setReplacement(undefined);
    onInsert(text);
  }
  return (
    <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.welcome}>
      <Image
        source={avatarUrl ? { uri: avatarUrl } : crewArt(po?.id).body}
        resizeMode="contain"
        style={styles.welcomeBody}
        accessibilityIgnoresInvertColors
      />
      <EmptyState
        surface="plain"
        title={t('native.welcome.title', 'What can I help with?')}
        description={t('native.welcome.hint', 'Choose an idea to edit, or write your own.')}
      />
      <View style={styles.starters}>
        {examples.map((text) => (
          <Button key={text} size="card" onPress={() => (readDraft().length ? setReplacement(text) : insert(text))}>
            {text}
          </Button>
        ))}
        {replacement ? (
          <View style={styles.starters}>
            <Text style={styles.starterText} accessibilityRole="alert">
              {t('native.welcome.replace', 'Replace your draft with this example?')}
            </Text>
            <Text style={styles.centred}>{replacement}</Text>
            <View style={styles.starterRow}>
              <Button size="card" onPress={() => insert(readDraft())}>
                {t('native.welcome.keep', 'Keep writing')}
              </Button>
              <Button size="card" onPress={() => insert(replacement)}>
                {t('native.welcome.use', 'Use example')}
              </Button>
            </View>
          </View>
        ) : null}
      </View>
    </ScrollView>
  );
}

/**
 * Before the deck, when the computer has no AI connected yet: no session can start without one. The
 * existing Providers screen does the connecting; this only says why and comes back when it is done.
 */
export function ConnectProviderStep({ onConnect }: { onConnect: () => void }) {
  return (
    <Painting>
      <View style={[styles.content, styles.centredContent]}>
        <View style={styles.aboutHeader}>
          <Image source={crewArt().body} style={styles.bigAvatar} accessibilityIgnoresInvertColors />
          <Text style={styles.step}>{t('native.onboarding.provider.step', 'Before we start')}</Text>
          <Text style={styles.cardTitle} accessibilityRole="header">
            {t('native.onboarding.provider.title', 'Choose the AI that does the thinking')}
          </Text>
          <Text style={styles.centred}>
            {t(
              'native.onboarding.provider.body',
              'Po thinks and talks through an AI provider you already use. Connect one, then come back here to meet your Po.',
            )}
          </Text>
        </View>
        <View style={styles.actions}>
          <Button variant="primary" size="lg" onPress={onConnect}>
            {t('native.onboarding.provider.connect', 'Connect a provider')}
          </Button>
        </View>
      </View>
    </Painting>
  );
}

/** Sign-in before the deck, on the same silk: email, computer pairing, or a different sign-in server. */
export function SignInWelcomeStep({
  busy = false,
  error,
  notice,
  onEmail,
  onConnectComputer,
  onOwnServer,
}: {
  busy?: boolean;
  error?: string | undefined;
  notice?: string | undefined;
  onEmail: () => void;
  onConnectComputer: () => void;
  onOwnServer: () => void;
}) {
  const [width, setWidth] = useState(0);
  const night = useUnistyles().theme.scheme === 'dark';
  return (
    <Painting>
      <ScrollView contentContainerStyle={signInStyles.page}>
        <View onLayout={(event) => setWidth(event.nativeEvent.layout.width)}>
          <Image
            source={night ? welcomePosNight : welcomePos}
            resizeMode="contain"
            style={{ width: width || '100%', aspectRatio: 4 / 3 }}
            accessibilityIgnoresInvertColors
          />
        </View>
        <Text accessibilityRole="header" style={signInStyles.title}>
          {t('native.account.title.welcome', 'Po handles it.')}
        </Text>
        <Text style={signInStyles.body}>
          {t('native.account.welcome.body', 'One account for this phone, your computers and Po Cloud.')}
        </Text>
        <SignInMessages error={error} notice={notice} />
        <Button
          variant="primary"
          size="lg"
          loading={busy}
          loadingLabel={t('native.account.checking', 'Checking sign-in')}
          onPress={onEmail}
        >
          {t('native.account.continueWithEmail', 'Continue with email')}
        </Button>
        <Button variant="outline" size="lg" onPress={onConnectComputer}>
          {t('native.account.connectComputer', 'Connect a computer')}
        </Button>
        <Text style={signInStyles.body}>
          {t('native.account.connectComputer.hint', 'Scan a code or paste a link. No account needed.')}
        </Text>
        <Button variant="ghost" size="lg" disabled={busy} onPress={onOwnServer}>
          {t('native.account.differentServer', 'Use a different sign-in server')}
        </Button>
      </ScrollView>
    </Painting>
  );
}

interface CodeStepProps {
  email: string;
  digits: string;
  error?: string | undefined;
  busy: boolean;
  reconcile: boolean;
  onChangeText: (value: string) => void;
  onPrimary: () => void;
  onSecondary: () => void;
  onBack: () => void;
}
export function SignInCodeStep({
  expiresAt,
  resendAt,
  ...props
}: CodeStepProps & { expiresAt: number | undefined; resendAt: number | undefined }) {
  const [, refresh] = useState(0);
  const now = Date.now();
  const remaining = (deadline: number | undefined) => Math.max(0, Math.ceil(((deadline ?? now) - now) / 1000));
  const expiresIn = remaining(expiresAt);
  const resendIn = remaining(resendAt);
  const active = (expiresIn > 0 || resendIn > 0) && !props.reconcile;
  useEffect(() => {
    if (!active) return;
    const tick = () => refresh(Date.now());
    const timer = setInterval(tick, 1000);
    const listener = AppState.addEventListener('change', (state) => {
      if (state === 'active') tick();
    });
    return () => {
      clearInterval(timer);
      listener.remove();
    };
  }, [active, expiresAt, resendAt]);
  return <SignInCodeView {...props} expiresIn={expiresIn} resendIn={resendIn} />;
}

export function SignInCodeView({
  email,
  digits,
  busy,
  error,
  reconcile,
  onChangeText,
  onPrimary,
  onSecondary,
  onBack,
  expiresIn,
  resendIn,
}: CodeStepProps & { expiresIn: number; resendIn: number }) {
  const expired = expiresIn === 0;
  const resend = resendIn === 0;
  const [focused, setFocused] = useState(false);
  return (
    <Painting>
      <KeyboardAvoidingView behavior="padding" style={signInStyles.fill}>
        <ScrollView contentContainerStyle={signInStyles.page} keyboardShouldPersistTaps="handled">
          <Text accessibilityRole="header" style={signInStyles.title}>
            {reconcile
              ? t('native.account.confirmSignIn', 'Confirm your sign-in')
              : t('native.account.checkEmail', 'Check your email')}
          </Text>
          <Text style={signInStyles.body}>
            {reconcile
              ? busy
                ? t('native.account.checkingSession', 'Code accepted. Checking your sign-in.')
                : t('native.account.reconcile', 'Code accepted. Check your connection to finish signing in.')
              : t('native.account.codeSent', 'Enter the 6-digit code sent to {email}.', { email })}
          </Text>
          {!reconcile && (
            <>
              <View>
                <View
                  style={signInStyles.cells}
                  accessible={false}
                  accessibilityElementsHidden
                  importantForAccessibility="no-hide-descendants"
                  pointerEvents="none"
                >
                  {Array.from({ length: 6 }, (_, i) => (
                    <Text
                      key={i}
                      style={[signInStyles.cell, focused && i === Math.min(5, digits.length) && signInStyles.focus]}
                    >
                      {digits[i] ?? ' '}
                    </Text>
                  ))}
                </View>
                <Input
                  variant="bare"
                  caretHidden
                  style={signInStyles.overlay}
                  accessibilityLabel={t('native.account.sixDigits', 'Six-digit email code')}
                  keyboardType="number-pad"
                  textContentType="oneTimeCode"
                  autoComplete="one-time-code"
                  value={digits}
                  onFocus={() => setFocused(true)}
                  onBlur={() => setFocused(false)}
                  onChangeText={onChangeText}
                  disabled={busy || expired}
                />
              </View>
              <Text
                accessibilityRole={expired ? 'alert' : undefined}
                accessibilityLiveRegion={expired ? 'polite' : 'none'}
                style={signInStyles.body}
              >
                {expired
                  ? t('native.account.expired', 'Code expired. Request a new one.')
                  : t('native.account.expiresIn', 'Expires in {time}', {
                      time: Math.floor(expiresIn / 60) + ':' + String(expiresIn % 60).padStart(2, '0'),
                    })}
              </Text>
            </>
          )}
          {error && (
            <View accessible accessibilityLabel={error} accessibilityRole="alert" accessibilityLiveRegion="polite">
              <InfoStrip message={error} />
            </View>
          )}
          <Button
            variant="primary"
            size="lg"
            disabled={busy || (!reconcile && (expired ? !resend : digits.length !== 6))}
            loading={busy}
            loadingLabel={t('native.account.checking', 'Checking sign-in')}
            onPress={expired && !reconcile ? onSecondary : onPrimary}
          >
            {reconcile
              ? t('native.account.checkAgain', 'Check sign-in again')
              : expired
                ? t('native.account.newCode', 'Send a new code')
                : t('native.account.continue', 'Continue')}
          </Button>
          {!expired && !reconcile && (
            <Button variant="ghost" size="lg" disabled={busy || !resend} onPress={onSecondary}>
              {resend
                ? t('native.account.newCode', 'Send a new code')
                : t('native.account.resendIn', 'Resend in {seconds}s', { seconds: resendIn })}
            </Button>
          )}
          <Button variant="ghost" size="lg" disabled={busy} onPress={onBack}>
            {t('native.account.differentEmail', 'Use a different email')}
          </Button>
        </ScrollView>
      </KeyboardAvoidingView>
    </Painting>
  );
}

const signInStyles = StyleSheet.create((theme, rt) => {
  const sans = fontOf(theme.fontFamily.sans);
  const text = (size: 'base' | '2xl' | 'lg', color: string) => ({
    fontFamily: sans,
    fontSize: theme.fontSize[size],
    lineHeight: theme.lineHeight[size],
    color,
  });
  return {
    fill: { flex: 1 },
    page: {
      flexGrow: 1,
      justifyContent: 'center',
      gap: theme.spacing(4),
      paddingHorizontal: theme.spacing(5),
      paddingTop: rt.insets.top + theme.spacing(15),
      paddingBottom: rt.insets.bottom + theme.spacing(6),
    },
    title: { ...text('2xl', theme.colors.hi), fontWeight: theme.fontWeight.semibold, textAlign: 'center' },
    body: { ...text('base', theme.colors.hi), textAlign: 'center' },
    cells: { flexDirection: 'row', gap: theme.spacing(2) },
    cell: {
      ...text('lg', theme.colors.hi),
      flex: 1,
      textAlign: 'center',
      paddingVertical: theme.spacing(3),
      backgroundColor: theme.colors.bg,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: theme.colors.dim,
      borderRadius: theme.spacing(2),
    },
    focus: { borderColor: theme.colors.hi, borderWidth: theme.spacing(0.5) },
    overlay: { position: 'absolute', width: '100%', height: '100%', color: 'transparent' },
  };
});
export interface SignInFormStepProps {
  title: string;
  summary: string;
  label: string;
  value: string;
  kind: 'email' | 'text';
  onChangeText: (value: string) => void;
  primary: string;
  onPrimary: () => void;
  secondary: string;
  onSecondary: () => void;
  /** Absent where the flow has no step back. */
  onBack?: (() => void) | undefined;
  busy?: boolean | undefined;
  error?: string | undefined;
  notice?: string | undefined;
}

/** One sign-in step: email or the team name. */
export function SignInFormStep(props: SignInFormStepProps) {
  const busy = props.busy ?? false;
  const field =
    props.kind === 'email'
      ? ({ keyboardType: 'email-address', autoCapitalize: 'none', autoComplete: 'email' } as const)
      : ({ maxLength: 64 } as const);
  return (
    <Painting>
      <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
        {props.onBack ? (
          <Button variant="ghost" size="sm" disabled={busy} onPress={props.onBack} style={styles.back}>
            {t('native.common.back', 'Back')}
          </Button>
        ) : null}
        <View style={styles.aboutCard}>
          <View style={styles.aboutHeader}>
            <Image source={crewArt().body} style={styles.bigAvatar} accessibilityIgnoresInvertColors />
            <Text style={styles.cardTitle} accessibilityRole="header">
              {props.title}
            </Text>
            <Text style={styles.centred}>{props.summary}</Text>
          </View>
          <View style={styles.field}>
            <Label>{props.label}</Label>
            <Input
              {...field}
              accessibilityLabel={props.label}
              value={props.value}
              invalid={Boolean(props.error)}
              disabled={busy}
              onChangeText={props.onChangeText}
            />
          </View>
          <SignInMessages error={props.error} notice={props.notice} />
          <View style={styles.actions}>
            <Button
              variant="primary"
              size="lg"
              loading={busy}
              loadingLabel={t('native.account.workingShort', 'Po is working on it')}
              onPress={props.onPrimary}
            >
              {props.primary}
            </Button>
            <Button variant="ghost" size="lg" disabled={busy} onPress={props.onSecondary}>
              {props.secondary}
            </Button>
          </View>
        </View>
      </ScrollView>
    </Painting>
  );
}

/**
 * The language switch in the top-right corner of every first-run step. English is always offered
 * beside the packs the person's computers contribute, so before sign-in it may be the only one.
 */
export function LanguagePicker({
  locales,
  value,
  onChange,
  defaultOpen,
}: {
  locales: readonly { readonly name: LocaleTag; readonly nativeLabel: string }[];
  value: LocaleTag;
  onChange: (tag: LocaleTag) => void;
  /** Start with the sheet up, as a story shows it. */
  defaultOpen?: boolean | undefined;
}) {
  const options = [
    { value: DEFAULT_LOCALE, label: 'English' },
    ...locales.map((locale) => ({ value: locale.name, label: locale.nativeLabel })),
  ];
  return (
    <View style={styles.language}>
      <GlobeIcon size={14} color="dim" />
      <Select
        title={t('native.onboarding.language', 'Language')}
        options={options}
        value={value}
        onValueChange={onChange}
        {...(defaultOpen ? { defaultOpen } : {})}
        style={styles.languageTrigger}
      />
    </View>
  );
}

function SignInMessages({ error, notice }: { error?: string | undefined; notice?: string | undefined }) {
  if (error)
    return (
      <Text style={styles.error} accessibilityRole="alert">
        {error}
      </Text>
    );
  return notice ? (
    <Text style={styles.hint} accessibilityLiveRegion="polite">
      {notice}
    </Text>
  ) : null;
}
const styles = StyleSheet.create((theme, rt) => {
  const sans = fontOf(theme.fontFamily.sans);
  const text = (size: 'xs' | 'sm' | 'base' | 'lg' | '2xl', color: string) => ({
    fontFamily: sans,
    fontSize: theme.fontSize[size],
    lineHeight: theme.lineHeight[size],
    color,
  });
  return {
    content: {
      flexGrow: 1,
      gap: theme.spacing(5),
      paddingHorizontal: theme.spacing(4),
      // Clears the language switch pinned in the top-right corner.
      paddingTop: theme.spacing(15) + rt.insets.top,
      paddingBottom: theme.spacing(8) + rt.insets.bottom,
    },
    header: { gap: theme.spacing(2), alignItems: 'center' },
    step: text('sm', theme.colors.dim),
    title: { ...text('2xl', theme.colors.hi), fontWeight: theme.fontWeight.semibold, textAlign: 'center' },
    painting: { flex: 1, backgroundColor: theme.colors.bg },
    deck: { flex: 1, maxHeight: 520 },
    // A trading card: a jade frame, a title bar, an art window on the silk, a type line, then moves.
    deckCard: {
      position: 'absolute',
      top: 0,
      bottom: 0,
      left: 0,
      right: 0,
      padding: theme.spacing(1.5),
      borderRadius: theme.borderRadius.lg,
      backgroundColor: theme.colors.selected,
      boxShadow: '0 10px 24px rgba(0, 0, 0, 0.14)',
    },
    behind1: { transform: [{ translateX: 8 }, { translateY: 6 }, { rotate: '2.5deg' }, { scale: 0.97 }] },
    behind2: { transform: [{ translateX: 14 }, { translateY: 12 }, { rotate: '5deg' }, { scale: 0.94 }] },
    // Keep the cutout clear of the title and description.
    cardInner: {
      flex: 1,
      overflow: 'hidden',
      justifyContent: 'space-between',
      borderRadius: theme.borderRadius.md,
      backgroundColor: theme.colors.bg,
    },
    cardArt: { top: 44, bottom: 130 },
    titleBar: {
      flexDirection: 'row',
      alignItems: 'baseline',
      alignSelf: 'flex-start',
      gap: theme.spacing(2),
      margin: theme.spacing(2.5),
      paddingHorizontal: theme.spacing(3),
      paddingVertical: theme.spacing(1),
      borderRadius: theme.borderRadius.md,
      backgroundColor: theme.colors.panel,
    },
    deckName: { ...text('lg', theme.colors.hi), fontWeight: theme.fontWeight.semibold, flexShrink: 1 },
    startHere: {
      position: 'absolute',
      top: theme.spacing(3),
      right: theme.spacing(3),
      backgroundColor: theme.colors.panel,
    },
    typeLine: {
      alignSelf: 'flex-start',
      paddingHorizontal: theme.spacing(3),
      paddingVertical: theme.spacing(1),
      borderRadius: theme.borderRadius.sm,
      backgroundColor: theme.colors['tint-green'],
    },
    typeText: { ...text('sm', theme.colors.green), fontWeight: theme.fontWeight.semibold, letterSpacing: 0.4 },
    deckBody: {
      gap: theme.spacing(2),
      padding: theme.spacing(4),
      paddingTop: theme.spacing(3),
      borderTopLeftRadius: theme.borderRadius.md,
      borderTopRightRadius: theme.borderRadius.md,
      backgroundColor: theme.colors.panel,
    },
    move: { flexDirection: 'row', gap: theme.spacing(2), alignItems: 'baseline' },
    moveText: { ...text('base', theme.colors.text), fontStyle: 'italic' },
    flavourRule: {
      height: StyleSheet.hairlineWidth,
      backgroundColor: theme.colors.border,
      marginTop: theme.spacing(1),
    },
    flavour: { ...text('sm', theme.colors.dim), fontStyle: 'italic' },
    stamp: {
      position: 'absolute',
      top: theme.spacing(18),
      paddingHorizontal: theme.spacing(3),
      paddingVertical: theme.spacing(1),
      borderRadius: theme.borderRadius.full,
      backgroundColor: theme.colors.panel,
      borderWidth: 1.5,
      borderColor: theme.colors.border,
    },
    stampChoose: { left: theme.spacing(4), transform: [{ rotate: '-12deg' }] },
    stampNext: { right: theme.spacing(4), transform: [{ rotate: '12deg' }] },
    stampChooseText: { ...text('lg', theme.colors.green), fontWeight: theme.fontWeight.semibold },
    stampNextText: { ...text('lg', theme.colors.dim), fontWeight: theme.fontWeight.semibold },
    controls: { gap: theme.spacing(2) },
    deckActions: { flexDirection: 'row', justifyContent: 'center', alignItems: 'flex-end', gap: theme.spacing(10) },
    roundAction: { alignItems: 'center', gap: theme.spacing(1.5) },
    round: { paddingHorizontal: 0, borderRadius: theme.borderRadius.full },
    roundNext: { width: 60, height: 60, backgroundColor: theme.colors.panel },
    roundChoose: { width: 76, height: 76 },
    roundLabel: { ...text('sm', theme.colors.text), fontWeight: theme.fontWeight.medium },
    counter: { ...text('sm', theme.colors.dim), textAlign: 'center' },
    cardActive: { boxShadow: `0 0 0 3px ${theme.colors.selected}, 0 10px 24px rgba(0, 0, 0, 0.14)` },
    cardFailed: { backgroundColor: theme.colors.red },
    cue: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(1.5), marginTop: theme.spacing(1) },
    cueActive: { ...text('sm', theme.colors.green), fontWeight: theme.fontWeight.medium },
    error: { ...text('sm', theme.colors.red), marginTop: theme.spacing(1) },
    aboutCard: { gap: theme.spacing(5), paddingHorizontal: theme.spacing(2), paddingTop: theme.spacing(4) },
    aboutHeader: { alignItems: 'center', gap: theme.spacing(2) },
    bigAvatar: { width: 80, height: 80 },
    readyTick: {
      position: 'absolute',
      right: -2,
      bottom: -2,
      width: 24,
      height: 24,
      borderRadius: 12,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: theme.colors.selected,
      borderWidth: 2,
      borderColor: theme.colors.panel,
    },
    cardTitle: { ...text('2xl', theme.colors.hi), fontWeight: theme.fontWeight.semibold, textAlign: 'center' },
    centred: { ...text('base', theme.colors.dim), textAlign: 'center' },
    field: { gap: theme.spacing(2) },
    hint: text('sm', theme.colors.dim),
    centredHint: { ...text('sm', theme.colors.dim), textAlign: 'center' },
    actions: { gap: theme.spacing(2) },
    centredContent: { justifyContent: 'center' },
    welcome: {
      flexGrow: 1,
      alignItems: 'center',
      justifyContent: 'center',
      gap: theme.spacing(3),
      paddingHorizontal: theme.spacing(5),
      paddingVertical: theme.spacing(6),
    },
    starters: { alignSelf: 'stretch', gap: theme.spacing(2), marginTop: theme.spacing(2) },
    welcomeBody: { width: 148, height: 148, alignSelf: 'center' },
    starterRow: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: theme.spacing(2) },
    starterText: text('base', theme.colors.text),
    back: { alignSelf: 'flex-start' },
    language: {
      position: 'absolute',
      top: theme.spacing(3) + rt.insets.top,
      right: theme.spacing(4),
      zIndex: 1,
      flexDirection: 'row',
      alignItems: 'center',
      gap: theme.spacing(1.5),
      paddingLeft: theme.spacing(3),
      paddingRight: theme.spacing(2.5),
      borderRadius: 999,
      borderWidth: 1,
      borderColor: theme.colors.border,
      backgroundColor: theme.colors.panel,
    },
    languageTrigger: { minHeight: 44 },
  };
});

export function WorkspaceChoiceStep({
  team,
  choices,
  busy,
  error,
  onAction,
}: {
  team: string;
  choices: readonly { id: string; name?: string }[];
  busy?: boolean;
  error?: string;
  onAction: (action: string) => void;
}) {
  return (
    <ScrollView style={workspaceStyles.screen} contentContainerStyle={workspaceStyles.content}>
      <Text accessibilityRole="header" style={workspaceStyles.title}>
        {t('native.workspaceSettings.chooseWorkspace', 'Choose a workspace')}
      </Text>
      <Text style={workspaceStyles.body}>
        {t('native.account.workspace.open', 'Open a workspace in {team} on this phone.', { team })}
      </Text>
      {error ? <InfoStrip message={error} /> : null}
      <Panel>
        {choices.map(({ id, name }) => (
          <ListRow
            key={id}
            title={name || id}
            onPress={busy ? undefined : () => onAction('workspace:' + id)}
            disclosure
          />
        ))}
      </Panel>
    </ScrollView>
  );
}

const workspaceStyles = StyleSheet.create((theme, rt) => ({
  screen: { flex: 1, backgroundColor: theme.colors.bg },
  content: {
    padding: theme.spacing(5),
    paddingTop: rt.insets.top + theme.spacing(8),
    paddingBottom: rt.insets.bottom + theme.spacing(8),
    gap: theme.spacing(4),
  },
  title: {
    flexShrink: 1,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize['3xl'],
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.hi,
  },
  body: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.lg,
    lineHeight: theme.lineHeightRelaxed.lg,
    color: theme.colors.text,
  },
}));
