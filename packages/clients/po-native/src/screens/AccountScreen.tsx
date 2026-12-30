import { t } from '@agimon-ai/po-core/native';
import { ACCOUNT_BACK, ACCOUNT_METHODS, type AccountPage } from '@agimon-ai/po-identity/account';
import {
  AgentAvatar,
  Button,
  fontOf,
  InfoStrip,
  Input,
  Label,
  ListRow,
  Panel,
  SectionLabel,
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@agimon-ai/po-native-components';
import { NATIVE_THEMES } from '@agimon-ai/po-theme';
import { deviceCategories, qrMatrix } from '@agimon-ai/po-web-components/text';
import * as AppleAuthentication from 'expo-apple-authentication';
import { useState } from 'react';
import { Image, ScrollView, Text, View } from 'react-native';
import { StyleSheet, UnistylesRuntime, useUnistyles } from 'react-native-unistyles';

import welcomeArtwork from '../../assets/welcome-artwork.png';
import welcomeLogoDark from '../../assets/welcome-logo-dark.png';
import welcomeLogoLight from '../../assets/welcome-logo-light.png';
import { SocialSignInButton } from '../components/SocialSignInButton';
import { TAB_BAR_CLEARANCE } from '../components/TabBar';
import { SignInCodeStep, SignInFormStep, type SignInFormStepProps, SignInWelcomeStep } from './HostedOnboarding';

export interface AccountViewProps {
  page: AccountPage;
  embedded?: boolean;
  /** Shown in a navigation stack whose header already has a back control: no page-level Back. */
  inStack?: boolean;
  firstRun?: boolean;
  signInUnavailable?: boolean;
  issuer?: string;
  issuerDraft?: string;
  onIssuer?: (value: string) => void;
  currentDeviceId?: string;
  hubs?: readonly { id: string; label: string; linked: boolean; pinned?: boolean }[];
  providers?: readonly string[];
  emailOtp?: boolean;
  deviceName?: string;
  onDeviceName?: (value: string) => void;
  assurance?: 'hardware' | 'software';
  recoveryCodeCreatedAt?: number | null;
  email?: string;
  code?: string;
  recoveryCode?: string;
  approvalCode?: string;
  openCameraSettings?: () => void;
  dueAt?: string;
  signedIn?: boolean;
  locked?: boolean;
  devices?: readonly {
    name?: string | null;
    model?: string | null;
    lastActiveAt?: number | null;
    deviceId: string;
    trust: string;
    revoked: boolean;
    assurance?: 'hardware' | 'software' | null;
  }[];
  busy?: boolean;
  error?: string;
  notice?: string;
  onAction: (action: string) => void;
  onEmail?: (value: string) => void;
  onCode?: (value: string) => void;
  /** Po Cloud on this phone: absent when unset, `connected` once the cloud host is saved. */
  cloud?: { connected: boolean; label?: string };
  /** False when the identity home runs no Po Cloud: Account then shows no Po Cloud section. */
  cloudOffered?: boolean;
  /** First run's "Sign in with Po" opens the sign-in methods, which lead back to the welcome screen. */
  welcomeBack?: boolean;
  providerKey?: string;
  onProviderKey?: (value: string) => void;
  /** Hosted Po Cloud: email-code sign-in and one team for this phone, instead of a self-hosted identity home. */
  hosted?: boolean;
  expiresAt?: number | undefined;
  resendAt?: number | undefined;
  reconciling?: boolean;
  teamMode?: 'create' | 'choose';
  teams?: readonly { org: string; name: string; role: string }[];
  teamName?: string;
  onTeamName?: (value: string) => void;
  /** Hosted Po Cloud once this phone is in a team. */
  account?: { email: string; team: string };
}
// Native Image supplies intrinsic dimensions. Let a sized View own layout, then fill it explicitly.
const IMAGE_FILL = { width: '100%', height: '100%' } as const;

/** The action that steps back from `page`, or undefined at the top of the account screens. */
export function accountBack(page: AccountPage, welcomeBack?: boolean): string | undefined {
  return ACCOUNT_BACK[page] ?? (page === 'welcome' && welcomeBack ? 'welcome-back' : undefined);
}

// Titles read at render, so they follow the current language.
const TITLES: Record<Exclude<AccountPage, 'team'>, () => string> = {
  welcome: () => t('native.account.title.welcome', 'Po handles it.'),
  methods: () => t('native.account.title.signInServer', 'Sign-in server'),
  email: () => t('native.account.continueWithEmail', 'Continue with email'),
  'email-code': () => t('native.account.title.emailCode', 'Your email code'),
  'recovery-chooser': () => t('native.account.title.recovery', 'Find your way back'),
  confirm: () => t('native.account.title.confirm', 'Make this phone yours'),
  'recovery-code': () => t('native.account.title.recoveryCode', 'Keep your recovery code'),
  'later-device': () => t('native.account.title.laterDevice', 'Approve this phone'),
  approve: () => t('native.account.approveNewDevice', 'Approve a new device?'),
  recovery: () => t('native.account.title.recovery', 'Find your way back'),
  wait: () => t('native.account.title.wait', 'Your recovery is waiting'),
  account: () => t('native.settings.account', 'Account'),
  devices: () => t('native.account.title.devices', 'Your devices'),
  delete: () => t('native.account.title.delete', 'Delete your account?'),
  cloud: () => t('native.settings.account', 'Account'),
};

export function accountTitle(page: AccountPage, teamMode?: 'create' | 'choose'): string {
  if (page === 'team')
    return teamMode === 'choose'
      ? t('native.account.title.chooseTeam', 'Choose a team')
      : t('native.account.nameTeam', 'Name your team');
  return TITLES[page]();
}

/**
 * Hosted Po Cloud sign-in outside Settings, on the onboarding silk. Same pages and actions as below; the
 * team list and every self-hosted page keep the plain look.
 */
function hostedSignInForm(props: AccountViewProps): SignInFormStepProps | undefined {
  const { onAction } = props;
  const shared = { busy: props.busy, error: props.error, notice: props.notice };
  if (props.page === 'email')
    return {
      ...shared,
      title: t('native.account.continueWithEmail', 'Continue with email'),
      summary: t('native.account.email.summary', 'We will send you a code. No password to remember.'),
      label: t('native.account.email', 'Email'),
      kind: 'email',
      value: props.email ?? '',
      onChangeText: (value) => props.onEmail?.(value),
      primary: t('native.account.sendCode', 'Send code'),
      onPrimary: () => onAction('send-email'),
      secondary: t('native.account.differentServer', 'Use a different sign-in server'),
      onSecondary: () => onAction('methods'),
      onBack: () => onAction('welcome'),
    };
  if (props.page === 'team' && props.teamMode !== 'choose')
    return {
      ...shared,
      title: t('native.account.nameTeam', 'Name your team'),
      summary: t(
        'native.account.team.summary',
        'Your sessions and settings live in a team. You can invite people later.',
      ),
      label: t('native.team.name', 'Team name'),
      kind: 'text',
      value: props.teamName ?? '',
      onChangeText: (value) => props.onTeamName?.(value),
      primary: t('native.account.createTeam', 'Create team'),
      onPrimary: () => onAction('create-team'),
      secondary: t('native.account.differentEmail', 'Use a different email'),
      onSecondary: () => onAction('sign-out'),
    };
  return undefined;
}

/** Shared composition for onboarding and Account. Mockup fidelity awaits human approval. */
export function AccountView(props: AccountViewProps) {
  const { page, onAction, busy, error } = props;
  const { theme } = useUnistyles();
  if (props.hosted && page === 'email-code')
    return (
      <SignInCodeStep
        email={props.email ?? ''}
        digits={props.code ?? ''}
        busy={busy ?? false}
        error={error}
        expiresAt={props.expiresAt}
        resendAt={props.resendAt}
        reconcile={props.reconciling ?? false}
        onChangeText={(value) => props.onCode?.(value)}
        onPrimary={() => onAction(props.reconciling ? 'retry' : 'verify-email')}
        onSecondary={() => onAction('send-email')}
        onBack={() => onAction('Email code')}
      />
    );
  if (props.hosted && !props.inStack && !props.embedded) {
    if (page === 'welcome' && props.firstRun && !props.signInUnavailable)
      return (
        <SignInWelcomeStep
          busy={busy}
          error={error}
          notice={props.notice}
          onEmail={() => onAction('cloud-sign-in')}
          onConnectComputer={() => onAction('scan')}
          onOwnServer={() => onAction('methods')}
        />
      );
    const form = hostedSignInForm(props);
    if (form) return <SignInFormStep {...form} />;
  }
  if (props.firstRun && page === 'welcome') {
    return (
      // In a stack the header already names the screen and sits below the status bar.
      <ScrollView
        style={props.inStack ? styles.screen : styles.welcomeScreen}
        contentContainerStyle={styles.welcomeContent}
      >
        {props.inStack ? null : (
          <Text accessibilityRole="header" style={styles.homeTitle}>
            {t('native.app.tab.home', 'Home')}
          </Text>
        )}
        <View style={styles.welcomeLogo}>
          <Image
            accessibilityLabel={t('native.account.logo', 'Po. Po handles it.')}
            source={theme.scheme === 'dark' ? welcomeLogoDark : welcomeLogoLight}
            resizeMode="contain"
            style={IMAGE_FILL}
          />
        </View>
        <View style={styles.welcomeIntro}>
          {props.inStack ? null : (
            <Text accessibilityRole="header" style={styles.title}>
              {t('native.account.title.welcome', 'Po handles it.')}
            </Text>
          )}
          <Text style={styles.welcomeBody}>
            {t('native.account.welcome.body', 'One account for this phone, your computers and Po Cloud.')}
          </Text>
        </View>
        <View style={styles.welcomeConnect}>
          {props.signInUnavailable ? (
            <>
              <Button
                variant="primary"
                size="lg"
                loading={busy}
                loadingLabel={t('native.account.workingShort', 'Po is working on it')}
                style={styles.welcomeAction}
                onPress={() => onAction('scan')}
              >
                <Text style={styles.welcomeActionLabel}>
                  {t('native.account.connectComputer', 'Connect a computer')}
                </Text>
              </Button>
              <Text style={styles.welcomeHint}>
                {t('native.account.connectComputer.hint', 'Scan a code or paste a link. No account needed.')}
              </Text>
              <Button variant="ghost" disabled={busy} onPress={() => onAction('retry')}>
                {t('native.common.tryAgain', 'Try again')}
              </Button>
              <Button variant="ghost" disabled={busy} onPress={() => onAction('methods')}>
                {t('native.account.differentServer', 'Use a different sign-in server')}
              </Button>
            </>
          ) : (
            <>
              <Button
                variant="primary"
                size="lg"
                loading={busy}
                loadingLabel={t('native.account.workingShort', 'Po is working on it')}
                style={styles.welcomeAction}
                onPress={() => onAction('cloud-sign-in')}
              >
                <Text style={styles.welcomeActionLabel}>{t('native.account.signInWithPo', 'Sign in with Po')}</Text>
              </Button>
              <Button variant="outline" size="lg" style={styles.welcomeAction} onPress={() => onAction('scan')}>
                {t('native.account.connectWithoutAccount', 'Connect a computer without an account')}
              </Button>
              <Text style={styles.welcomeHint}>
                {t('native.account.signInLater', 'You can sign in later in Settings, Account.')}
              </Text>
            </>
          )}
        </View>
        <View
          style={styles.welcomeArt}
          pointerEvents="none"
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
        >
          <View style={styles.welcomeIllustration}>
            <Image source={welcomeArtwork} resizeMode="contain" accessible={false} style={IMAGE_FILL} />
          </View>
        </View>
        {props.notice ? (
          <Text accessibilityLiveRegion="polite" style={styles.detail}>
            {props.notice}
          </Text>
        ) : null}
        {props.signInUnavailable ? (
          <View accessibilityLiveRegion="polite" style={styles.welcomeNotice}>
            <InfoStrip
              message={t(
                'native.account.signInUnavailable',
                'Sign-in is unavailable. Connecting a computer still works.',
              )}
            />
          </View>
        ) : error ? (
          <Text accessibilityRole="alert" style={styles.error}>
            {error}
          </Text>
        ) : null}
      </ScrollView>
    );
  }
  const action = (label: string, id: string, primary = false, disabled = busy) => (
    <Button size="lg" variant={primary ? 'primary' : 'outline'} disabled={disabled} onPress={() => onAction(id)}>
      {label}
    </Button>
  );
  const Container = props.embedded ? View : ScrollView;
  const back = accountBack(page, props.welcomeBack);
  return (
    <Container
      {...(props.embedded
        ? { style: styles.sheetContent }
        : {
            keyboardShouldPersistTaps: 'handled' as const,
            contentContainerStyle: props.inStack ? [styles.content, styles.contentInStack] : styles.content,
            style: styles.screen,
          })}
    >
      {back && !props.embedded && !props.inStack ? (
        <View style={styles.back}>
          <Button variant="ghost" disabled={busy} onPress={() => onAction(back)}>
            {t('native.common.back', 'Back')}
          </Button>
        </View>
      ) : null}
      {props.inStack && !(page === 'cloud' && props.account) ? null : (
        // In a stack the header shows the title; the avatar stays top-right.
        <View style={[styles.titleRow, props.inStack && styles.titleRowEnd]}>
          {props.inStack ? null : (
            <Text accessibilityRole="header" style={props.embedded ? styles.sheetTitle : styles.title}>
              {accountTitle(page, props.teamMode)}
            </Text>
          )}
          {page === 'cloud' && props.account ? (
            <AgentAvatar name={props.account.email.split('@')[0] ?? props.account.email} seed={props.account.email} />
          ) : null}
        </View>
      )}
      {props.notice ? (
        <Text accessibilityLiveRegion="polite" style={styles.detail}>
          {props.notice}
        </Text>
      ) : null}
      {error ? (
        <Text accessibilityRole="alert" style={styles.error}>
          {error}
        </Text>
      ) : null}
      {busy ? (
        <Text accessibilityLiveRegion="polite" style={styles.detail}>
          {t('native.account.working', 'Po is working on it…')}
        </Text>
      ) : null}
      {page === 'welcome' ? (
        <>
          <Text style={styles.body}>
            {t(
              'native.account.welcome.bodyOr',
              'One account for this phone, your computers and Po Cloud. Or connect to Po on your computer without one.',
            )}
          </Text>
          {(props.providers ?? []).map((provider) => {
            const method = ACCOUNT_METHODS.find((item) => item.toLowerCase() === provider.toLowerCase());
            if (!method) return null;
            return method === 'Apple' ? (
              <AppleAuthentication.AppleAuthenticationButton
                key={provider}
                buttonType={AppleAuthentication.AppleAuthenticationButtonType.CONTINUE}
                // ponytail: built-in dark theme only; a plugin dark theme still gets the black button.
                buttonStyle={
                  UnistylesRuntime.themeName === 'dark'
                    ? AppleAuthentication.AppleAuthenticationButtonStyle.WHITE
                    : AppleAuthentication.AppleAuthenticationButtonStyle.BLACK
                }
                style={styles.appleButton}
                onPress={() => {
                  if (!busy) onAction('Apple');
                }}
              />
            ) : method !== 'Email code' ? (
              <SocialSignInButton key={provider} provider={method} disabled={busy} onPress={() => onAction(method)} />
            ) : null;
          })}
          {props.emailOtp
            ? action(t('native.account.continueWithEmail', 'Continue with email'), 'Email code', true)
            : null}
          {action(t('native.account.pairWithoutAccount', 'Pair a computer without an account'), 'scan', false, false)}
          {action(t('native.account.signInOwnServer', 'Sign in with your own server'), 'methods')}
          <Label>{t('native.account.phoneName', 'This phone’s name')}</Label>
          <Input
            accessibilityLabel={t('native.account.phoneName', 'This phone’s name')}
            value={props.deviceName}
            onChangeText={props.onDeviceName}
            maxLength={64}
          />
          <Text style={styles.detail}>
            {t('native.account.signInLater', 'You can sign in later in Settings, Account.')}
          </Text>
        </>
      ) : null}
      {page === 'methods' ? (
        <>
          <Text style={styles.body}>
            {t('native.account.methods.body', 'Enter the address of your own Po sign-in server.')}
          </Text>
          <Label>{t('native.account.serverAddress', 'Server address')}</Label>
          {props.issuer ? <Text style={styles.detail}>{props.issuer}</Text> : null}
          <Input
            accessibilityLabel={t('native.account.serverAddress.origin', 'Sign-in server HTTPS address')}
            // no-untranslated-jsx: ignore - URL syntax example, not translated prose
            placeholder="https://po.example.com"
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="url"
            value={props.issuerDraft}
            onChangeText={props.onIssuer}
            disabled={busy}
          />
          {action(
            t('native.account.useServer', 'Use this server'),
            'select-issuer',
            false,
            Boolean(busy || !props.issuerDraft?.trim()),
          )}
          <Text style={styles.detail}>
            {t(
              'native.account.methods.switching',
              'Switching signs you out and clears account choices on this phone. Your paired computers stay.',
            )}
          </Text>
          <Text style={styles.detail}>
            {t(
              'native.account.methods.trust',
              'Signing in does not trust this device. Next, you will confirm with biometrics.',
            )}
          </Text>
          <View style={styles.divider}>
            <View style={styles.rule} />
            <Text style={styles.detail}>
              {t('native.account.methods.orConnect', 'Have a code from your computer?')}
            </Text>
            <View style={styles.rule} />
          </View>
          {action(t('native.account.connectComputer', 'Connect a computer'), 'scan', false, false)}
          <Text style={styles.detail}>
            {t('native.account.connectComputer.hint', 'Scan a code or paste a link. No account needed.')}
          </Text>
        </>
      ) : null}
      {page === 'email' ? (
        <>
          <Label>{t('native.account.email', 'Email')}</Label>
          <Input
            accessibilityLabel={t('native.account.email', 'Email')}
            keyboardType="email-address"
            textContentType="emailAddress"
            autoComplete="email"
            autoCapitalize="none"
            value={props.email}
            onChangeText={props.onEmail}
          />
          {action(t('native.account.sendEmailCode', 'Send email code'), 'send-email', true)}
          {props.hosted
            ? action(t('native.account.differentServer', 'Use a different sign-in server'), 'methods')
            : null}
        </>
      ) : null}
      {page === 'email-code' ? (
        <>
          <Text style={styles.detail}>
            {t('native.account.emailCode.sent', 'Enter the code sent to {email}.', { email: props.email ?? '' })}
          </Text>
          <Label>{t('native.account.emailCode', 'Email code')}</Label>
          <Input
            accessibilityLabel={t('native.account.emailCode', 'Email code')}
            textContentType="oneTimeCode"
            autoComplete="one-time-code"
            keyboardType="number-pad"
            maxLength={6}
            value={props.code}
            onChangeText={props.onCode}
          />
          {action(t('native.common.continue', 'Continue'), 'verify-email', true)}
          {action(t('native.account.newCode', 'Send a new code'), 'send-email')}
        </>
      ) : null}
      {page === 'team' ? (
        <>
          {props.teamMode === 'choose' ? (
            <>
              <Text style={styles.body}>
                {t(
                  'native.account.team.choose',
                  'Choose the team this phone works in. To change it later, sign out and back in.',
                )}
              </Text>
              <Panel>
                {props.teams?.map((team) => (
                  <ListRow
                    key={team.org}
                    title={team.name}
                    description={team.role}
                    onPress={busy ? undefined : () => onAction(`team:${team.org}`)}
                    disclosure
                  />
                ))}
              </Panel>
            </>
          ) : (
            <>
              <Text style={styles.body}>
                {t(
                  'native.account.team.create',
                  'Po keeps your sessions and settings in a team. You can invite people to it later.',
                )}
              </Text>
              <Label>{t('native.team.name', 'Team name')}</Label>
              <Input
                accessibilityLabel={t('native.team.name', 'Team name')}
                value={props.teamName}
                onChangeText={props.onTeamName}
                maxLength={64}
                disabled={busy}
              />
              {action(t('native.account.createTeam', 'Create team'), 'create-team', true)}
            </>
          )}
          {action(t('native.account.differentEmail', 'Use a different email'), 'sign-out')}
        </>
      ) : null}
      {page === 'cloud' ? (
        <>
          <View>
            <Text style={styles.body}>{props.account?.email}</Text>
            <Text style={styles.detail}>{props.account?.team}</Text>
          </View>
          <SectionLabel>{t('native.account.poCloud', 'Po Cloud')}</SectionLabel>
          <Text style={styles.detail}>
            {props.cloud?.connected
              ? t('native.account.cloud.ready', 'Ready on this phone. Your sessions are in Sessions.')
              : t('native.account.cloud.connecting', 'Connecting to Po Cloud…')}
          </Text>
          {action(t('native.account.scanToConnect', 'Scan QR to connect a computer'), 'scan')}
          {action(t('native.account.signOut', 'Sign out'), 'sign-out')}
          <Text style={styles.detail}>
            {t('native.account.cloud.otherTeam', 'To use another team on this phone, sign out and sign in again.')}
          </Text>
        </>
      ) : null}
      {page === 'confirm' ? (
        <>
          <Text style={styles.body}>
            {props.assurance === 'software'
              ? t(
                  'native.account.confirm.software',
                  'Po keeps a software account key on this phone. It is not hardware protected.',
                )
              : t('native.account.confirm.hardware', 'Po keeps a non-exportable account key on this phone.')}{' '}
            {t('native.account.confirm.biometrics', 'Confirm with Face ID or your fingerprint to trust this device.')}
          </Text>
          <Label>{t('native.account.deviceName', 'Device name')}</Label>
          <Input
            accessibilityLabel={t('native.account.deviceName', 'Device name')}
            value={props.deviceName}
            onChangeText={props.onDeviceName}
            maxLength={64}
          />
          {action(t('native.account.confirmBiometrics', 'Confirm with biometrics'), 'enroll', true)}
        </>
      ) : null}
      {page === 'recovery-code' ? (
        <>
          <Text style={styles.body}>
            {t(
              'native.account.recoveryCode.save',
              'Save this somewhere private, away from this phone. Po shows it only once.',
            )}
          </Text>
          <Panel style={styles.panelBody}>
            <Text selectable style={styles.code}>
              {props.recoveryCode}
            </Text>
          </Panel>
          <Text style={styles.detail}>
            {t(
              'native.account.recoveryCode.warning',
              'Anyone with this code and your account sign-in can recover your account.',
            )}
          </Text>
          {action(t('native.account.copyRecovery', 'Copy recovery code'), 'copy-recovery')}
          {action(t('native.account.savedIt', 'I saved it'), 'saved-code', true)}
        </>
      ) : null}
      {page === 'later-device' ? (
        <>
          <Text style={styles.body}>
            {t(
              'native.account.laterDevice.body',
              'On a device you already trust, open Account › Approve a device and enter this code.',
            )}
          </Text>
          {props.approvalCode ? <AccountQr value={props.approvalCode} /> : null}
          <Panel style={styles.panelBody}>
            <Text selectable style={styles.code}>
              {props.approvalCode}
            </Text>
          </Panel>
          {action(t('native.account.checkApproval', 'Check approval'), 'check-approval', true)}
          {action(t('native.account.useRecovery', 'Use recovery instead'), 'recovery-chooser')}
        </>
      ) : null}
      {page === 'approve' ? (
        <>
          <Text style={styles.body}>
            {t(
              'native.account.approve.body',
              'Only approve a device you are setting up. Check its identity home and code before confirming.',
            )}
          </Text>
          <Label>{t('native.account.deviceCode', 'Device code')}</Label>
          <Input
            accessibilityLabel={t('native.account.deviceApprovalCode', 'Device approval code')}
            value={props.code}
            onChangeText={props.onCode}
            autoCapitalize="none"
            multiline
          />
          {props.openCameraSettings ? (
            <Button variant="outline" size="lg" onPress={props.openCameraSettings}>
              {t('native.connect.openSettings', 'Open Settings')}
            </Button>
          ) : (
            action(t('native.account.scanDevice', 'Scan device QR'), 'scan-approval')
          )}
          {action(t('native.account.reviewDevice', 'Review device'), 'review-approval')}
          {props.approvalCode ? (
            <>
              <Text selectable style={styles.code}>
                {props.approvalCode}
              </Text>
              {action(t('native.account.confirmBiometrics', 'Confirm with biometrics'), 'approve', true)}
              {action(t('native.account.notMine', 'Not mine'), 'reject')}
            </>
          ) : null}
        </>
      ) : null}
      {page === 'recovery-chooser' ? (
        <>
          {action(t('native.account.useTrustedDevice', 'Use a trusted device'), 'found-device', true)}
          {action(t('native.account.haveRecoveryCode', 'I have a recovery code'), 'recovery')}
          {action(t('native.account.wait72', 'Wait 72 hours'), 'recover-start')}
        </>
      ) : null}
      {page === 'recovery' ? (
        <>
          <Text style={styles.body}>
            {t(
              'native.account.recovery.body',
              'A recovery code trusts this phone right away. Without one, Po waits 72 hours and notifies your trusted devices and email.',
            )}
          </Text>
          <Label>{t('native.account.recoveryCode', 'Recovery code')}</Label>
          <Input
            accessibilityLabel={t('native.account.recoveryCode', 'Recovery code')}
            value={props.code}
            onChangeText={props.onCode}
            autoCapitalize="none"
          />
          {action(t('native.account.useRecoveryCode', 'Use recovery code'), 'recover-code', true)}
          {action(t('native.account.startWait', 'Start 72-hour wait'), 'recover-start')}
        </>
      ) : null}
      {page === 'wait' ? (
        <>
          <Text style={styles.body}>
            {t(
              'native.account.wait.body',
              'Recovery can finish after {date}. Your trusted devices can cancel it. Po will email you when it finishes.',
              { date: props.dueAt ?? '' },
            )}
          </Text>
          {action(t('native.account.checkRecovery', 'Check recovery'), 'check-recovery', true)}
          {action(t('native.account.foundDevice', 'Found a device? Scan to approve'), 'found-device')}
          {action(t('native.account.cancelRecovery', 'Cancel recovery'), 'cancel-recovery')}
        </>
      ) : null}
      {page === 'account' ? (
        <>
          <Text style={styles.body}>
            {props.signedIn
              ? t('native.account.account.signedIn', 'Your account and this phone.')
              : t(
                  'native.account.account.optional',
                  'An account is optional. Your paired computers keep working without one.',
                )}
          </Text>
          {props.locked ? (
            <Panel style={styles.panelBody}>
              <Text style={styles.ask}>
                {t(
                  'native.account.locked',
                  'Account recovered. Owner-level control stays locked at each computer until you scan its QR code.',
                )}
              </Text>
            </Panel>
          ) : null}
          {!props.signedIn ? (
            action(t('native.account.signInWithPo', 'Sign in with Po'), 'welcome', true)
          ) : (
            <>
              <Panel>
                <ListRow
                  title={t('native.account.identityHome', 'Identity home')}
                  description={props.issuer}
                  onPress={busy ? undefined : () => onAction('methods')}
                  disclosure
                />
                <ListRow
                  title={deviceCategories(props.issuer, t).account.title}
                  description={t('native.account.devices.description', 'See trusted devices and approval')}
                  onPress={() => onAction('devices')}
                  disclosure
                />
                <ListRow
                  title={t('native.account.approveDevice', 'Approve a device')}
                  onPress={() => onAction('approve-page')}
                  disclosure
                />
                <ListRow
                  title={t('native.account.recoveryCode', 'Recovery code')}
                  description={
                    props.recoveryCodeCreatedAt
                      ? t('native.account.recoveryCode.created', 'Created {date}', {
                          date: new Date(props.recoveryCodeCreatedAt).toLocaleDateString(),
                        })
                      : t('native.account.recoveryCode.noDate', 'Creation date unavailable')
                  }
                  trailing={
                    <Button size="sm" variant="outline" disabled={busy} onPress={() => onAction('rotate-recovery')}>
                      {t('native.account.makeNew', 'Make a new one')}
                    </Button>
                  }
                />
                <ListRow
                  title={t('native.account.recovery', 'Recovery')}
                  description={t('native.account.recovery.description', 'Check or cancel a waiting recovery')}
                  onPress={() => onAction('recovery-status')}
                  disclosure
                />
              </Panel>
              {props.cloudOffered === false ? null : (
                <>
                  <View style={styles.sectionHead}>
                    <SectionLabel>{t('native.account.poCloud', 'Po Cloud')}</SectionLabel>
                  </View>
                  {props.cloud?.connected ? (
                    <Panel>
                      <ListRow
                        title={props.cloud.label ?? t('native.account.poCloud', 'Po Cloud')}
                        description={t('native.account.cloud.readyShort', 'Ready on this phone')}
                      />
                      <View style={styles.panelBody}>
                        <Label>{t('native.account.providerKey', 'Provider key')}</Label>
                        <Input
                          accessibilityLabel={t('native.account.providerKey.label', 'Provider API key')}
                          autoCapitalize="none"
                          secureTextEntry
                          placeholder={t('native.account.providerKey.placeholder', 'Paste an API key')}
                          value={props.providerKey}
                          onChangeText={props.onProviderKey}
                          disabled={busy}
                        />
                        <Text style={styles.detail}>
                          {t(
                            'native.account.providerKey.hint',
                            'Po Cloud sessions use this key. It is stored encrypted and applies to new sessions.',
                          )}
                        </Text>
                        {action(t('native.account.providerKey.save', 'Save provider key'), 'provider-key-save')}
                        {action(t('native.account.providerKey.remove', 'Remove provider key'), 'provider-key-remove')}
                      </View>
                    </Panel>
                  ) : (
                    <>
                      <Text style={styles.detail}>
                        {t('native.account.cloud.pitch', 'A personal workspace in the cloud, ready whenever you are.')}
                      </Text>
                      {action(t('native.account.useCloud', 'Use Po Cloud'), 'use-cloud', true)}
                    </>
                  )}
                </>
              )}
              <View style={styles.sectionHead}>
                <SectionLabel>{t('native.account.computers', 'Your computers')}</SectionLabel>
              </View>
              <Text style={styles.detail}>
                {t('native.account.computers.hint', 'Unlinking keeps local workspaces, sessions, calendar and files.')}
              </Text>
              {props.hubs?.map((hub) => (
                <Panel key={hub.id}>
                  <ListRow
                    title={hub.label}
                    description={
                      hub.linked
                        ? t('native.account.hub.linked', 'Linked to your account')
                        : t('native.account.hub.unlinked', 'Scan this hub’s QR once to link it to your account.')
                    }
                  />
                  <View style={styles.panelBody}>
                    {props.locked ? (
                      hub.pinned ? (
                        <Text style={styles.detail}>
                          {t('native.account.hub.pinned', 'Already pinned on this phone')}
                        </Text>
                      ) : (
                        action(t('native.account.hub.takeControl', 'Scan to take control'), 'scan', false, false)
                      )
                    ) : hub.linked ? (
                      action(t('native.account.hub.unlink', 'Unlink from account'), `unlink:${hub.id}`)
                    ) : (
                      action(t('native.account.hub.link', 'Scan QR to link'), 'scan', false, false)
                    )}
                  </View>
                </Panel>
              ))}
              {action(t('native.account.scanToConnect', 'Scan QR to connect a computer'), 'scan', false, false)}
              <Button size="lg" variant="danger-outline" onPress={() => onAction('delete-page')}>
                {t('native.account.deleteAccount', 'Delete account')}
              </Button>
            </>
          )}
        </>
      ) : null}
      {page === 'devices' ? (
        <TrustedDevicesPage
          issuer={props.issuer}
          devices={props.devices}
          currentDeviceId={props.currentDeviceId}
          busy={busy}
          onAction={onAction}
        />
      ) : null}
      {page === 'delete' ? (
        <>
          <Text style={styles.body}>
            {t(
              'native.account.delete.body',
              'Account access stops now. Cloud workspaces are removed within 30 days. Your own hubs unlink and keep their local workspaces, sessions, calendar and files. Company ownership may need to be transferred first.',
            )}
          </Text>
          <Label>{t('native.account.delete.typeConfirm', 'Type DELETE to confirm')}</Label>
          <Input
            accessibilityLabel={t('native.account.delete.confirmation', 'Delete confirmation')}
            value={props.code}
            onChangeText={props.onCode}
            autoCapitalize="characters"
          />
          <Button
            variant="danger"
            disabled={busy || props.code !== 'DELETE'}
            onPress={() => {
              if (props.code === 'DELETE') onAction('delete');
            }}
          >
            {t('native.account.deleteMine', 'Delete my account')}
          </Button>
          {action(t('native.account.keep', 'Keep my account'), 'account')}
        </>
      ) : null}
    </Container>
  );
}

/** " · Last active <date>", or nothing when the device has not reported. */
function lastActive(at: number | null | undefined): string {
  return at
    ? ` · ${t('native.account.device.lastActive', 'Last active {date}', { date: new Date(at).toLocaleDateString() })}`
    : '';
}

/** A person-facing device name; the raw key id means nothing to them. */
function deviceName(device: { name?: string | null; model?: string | null }): string {
  return device.name ?? device.model ?? t('native.account.device.unnamed', 'Unnamed device');
}

/** Trusted devices; removing one asks again on a sheet so a stray row tap never revokes. */
function TrustedDevicesPage({
  issuer,
  devices,
  currentDeviceId,
  busy,
  onAction,
}: Pick<AccountViewProps, 'issuer' | 'devices' | 'currentDeviceId' | 'busy' | 'onAction'>) {
  const { account } = deviceCategories(issuer, t);
  const [revoking, setRevoking] = useState<string>();
  const revokeTarget = devices?.find((device) => device.deviceId === revoking);
  return (
    <>
      <SectionLabel>{account.title}</SectionLabel>
      <Text style={styles.body}>{account.impact}</Text>
      <Panel>
        {devices?.map((device) => {
          const self = device.deviceId === currentDeviceId;
          const status = `${lastActive(device.lastActiveAt)}${self ? ` · ${t('native.account.device.thisDevice', 'This device')}` : ''}${device.revoked ? ` · ${t('native.account.device.revoked', 'Revoked')}` : ''}`;
          return (
            <ListRow
              key={device.deviceId}
              title={deviceName(device)}
              // Revoking needs a second, deliberate tap on the sheet: a row tap alone never removes access.
              onPress={!busy && !device.revoked && !self ? () => setRevoking(device.deviceId) : undefined}
              disclosure={!device.revoked && !self}
              description={
                device.assurance === 'software' ? (
                  <Text style={styles.ask}>
                    {device.model ?? device.trust} · {t('native.account.device.softwareKey', 'Software key')}
                    {status}
                  </Text>
                ) : (
                  `${device.model ?? device.trust}${status}`
                )
              }
            />
          );
        })}
      </Panel>
      <Sheet open={!!revokeTarget} onOpenChange={(open) => (open ? undefined : setRevoking(undefined))}>
        <SheetContent keep>
          <SheetHeader>
            <SheetTitle>
              {t('native.account.device.removeAccessFor', 'Remove access for {device}?', {
                device: revokeTarget ? deviceName(revokeTarget) : '',
              })}
            </SheetTitle>
          </SheetHeader>
          <SheetBody>
            <SheetDescription>
              {revokeTarget
                ? `${revokeTarget.model ?? revokeTarget.trust}${lastActive(revokeTarget.lastActiveAt)}`
                : ''}
            </SheetDescription>
            <Text style={styles.body}>{account.impact}</Text>
            <View style={styles.panelBody}>
              <Button
                size="lg"
                variant="danger"
                disabled={busy}
                onPress={() => {
                  if (revoking) onAction(`revoke:${revoking}`);
                  setRevoking(undefined);
                }}
              >
                {t('native.account.device.removeAccess', 'Remove access')}
              </Button>
              <Button size="lg" variant="ghost" disabled={busy} onPress={() => setRevoking(undefined)}>
                {t('native.account.device.keepAccess', 'Keep access')}
              </Button>
            </View>
          </SheetBody>
        </SheetContent>
      </Sheet>
    </>
  );
}
function AccountQr({ value }: { value: string }) {
  const matrix = qrMatrix(value);
  return (
    <View accessibilityLabel={t('native.account.approvalQr', 'Device approval QR code')} style={styles.qr}>
      {matrix.map((row, y) => (
        <View key={y} style={styles.qrRow}>
          {row.map((dark, x) => (
            <View key={x} style={[styles.qrCell, dark && styles.qrDark]} />
          ))}
        </View>
      ))}
    </View>
  );
}

const styles = StyleSheet.create((theme, rt) => ({
  // Original CLI wordmarks, cropped to their ink; artwork is the desktop startup scene with exterior paper removed.
  // Keep scrolled, enlarged text below the system status bar, not just the first row.
  welcomeScreen: { flex: 1, backgroundColor: theme.colors.bg, marginTop: rt.insets.top },
  welcomeContent: {
    flexGrow: 1,
    paddingHorizontal: theme.spacing(6),
    paddingTop: theme.spacing(8),
    paddingBottom: rt.insets.bottom + TAB_BAR_CLEARANCE,
  },
  homeTitle: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.xl,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.text,
  },
  welcomeLogo: {
    width: theme.spacing(32),
    aspectRatio: 413 / 199,
    marginTop: theme.spacing(8),
    marginBottom: theme.spacing(8),
  },
  welcomeIntro: { gap: theme.spacing(4) },
  welcomeBody: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.xl,
    lineHeight: theme.lineHeightRelaxed.xl,
    color: theme.colors.text,
  },
  welcomeConnect: { marginTop: theme.spacing(6), gap: theme.spacing(3) },
  welcomeAction: { height: 'auto', minHeight: theme.spacing(12), paddingVertical: theme.spacing(3) },
  welcomeActionLabel: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.xl,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors['on-selected'],
    textAlign: 'center',
    flexShrink: 1,
  },
  welcomeHint: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeightRelaxed.sm,
    color: theme.colors.dim,
    textAlign: 'center',
  },
  welcomeArt: {
    flexGrow: 1,
    minHeight: theme.spacing(48),
    paddingTop: theme.spacing(4),
    alignItems: 'flex-end',
    justifyContent: 'flex-end',
  },
  welcomeIllustration: { width: '85%', aspectRatio: 550 / 330 },
  welcomeNotice: { marginTop: theme.spacing(4) },
  appleButton: { height: 48, width: '100%' },
  // The ghost button keeps its 44 pt target; aligning it left reads as a back control.
  back: { alignSelf: 'flex-start', marginLeft: -theme.spacing(2) },
  qr: { alignSelf: 'center', padding: theme.spacing(4), backgroundColor: NATIVE_THEMES.light.colors.bg },
  qrRow: { flexDirection: 'row' },
  qrCell: { width: 4, height: 4 },
  qrDark: { backgroundColor: NATIVE_THEMES.light.colors.hi },
  screen: { flex: 1, backgroundColor: theme.colors.bg },
  sheetContent: { padding: theme.spacing(2), gap: theme.spacing(3) },
  sheetTitle: {
    flexShrink: 1,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.lg,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.hi,
  },
  content: {
    padding: theme.spacing(5),
    paddingTop: rt.insets.top + theme.spacing(8),
    paddingBottom: rt.insets.bottom + TAB_BAR_CLEARANCE,
    gap: theme.spacing(4),
  },
  // The stack header already sits below the status bar.
  contentInStack: { paddingTop: theme.spacing(5) },
  titleRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: theme.spacing(3) },
  titleRowEnd: { justifyContent: 'flex-end' },
  // A card's own controls sit at its rows' inset, never against its border.
  panelBody: { padding: theme.spacing(4), gap: theme.spacing(3) },
  // A section label belongs to the card below it: more air above than beneath.
  sectionHead: { marginTop: theme.spacing(3), marginBottom: -theme.spacing(2) },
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
  detail: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeightRelaxed.sm,
    color: theme.colors.dim,
  },
  code: {
    fontFamily: fontOf(theme.fontFamily.mono),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeightRelaxed.base,
    color: theme.colors.hi,
  },
  ask: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeightRelaxed.base,
    color: theme.colors.magenta,
  },
  error: { fontFamily: fontOf(theme.fontFamily.sans), fontSize: theme.fontSize.base, color: theme.colors.red },
  divider: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2), marginTop: theme.spacing(2) },
  rule: { flex: 1, height: StyleSheet.hairlineWidth, backgroundColor: theme.colors.border },
}));
