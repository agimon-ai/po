import type { ReactElement } from 'react';
import { expect, it, vi } from 'vitest';

vi.mock('@agimon-ai/po-native-components', () => ({
  Button: 'button',
  InfoStrip: 'info-strip',
  Input: 'input',
  Label: 'label',
  ListRow: 'row',
  Panel: 'panel',
  SectionLabel: 'section',
  fontOf: (value: string) => value,
}));
vi.mock('@agimon-ai/po-web-components/text', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agimon-ai/po-web-components/text')>()),
  qrMatrix: vi.fn(),
}));
vi.mock('expo-apple-authentication', () => ({}));
vi.mock('react-native', () => ({
  KeyboardAvoidingView: 'keyboard',
  Image: 'image',
  ScrollView: 'scroll',
  Text: 'text',
  View: 'view',
}));
vi.mock('react-native-unistyles', () => ({
  StyleSheet: { create: () => ({}) },
  useUnistyles: () => ({ theme: { scheme: 'light' } }),
}));
vi.mock('../src/components/SocialSignInButton', () => ({ SocialSignInButton: 'social' }));
vi.mock('../src/components/TabBar', () => ({ TAB_BAR_CLEARANCE: 96 }));

import { AccountView } from '../src/screens/AccountScreen';
import {
  SignInCodeStep,
  SignInCodeView,
  SignInFormStep,
  SignInWelcomeStep,
  WorkspaceChoiceStep,
} from '../src/screens/HostedOnboarding';

function elements(node: unknown): ReactElement<Record<string, unknown>>[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!node || typeof node !== 'object' || !('props' in node)) return [];
  const element = node as ReactElement<Record<string, unknown>>;
  return [element, ...elements(element.props.children)];
}

it('keeps connection primary when sign-in is unavailable, without inventing a failure', () => {
  const onAction = vi.fn();
  const nodes = elements(AccountView({ page: 'welcome', firstRun: true, signInUnavailable: true, onAction }));
  const buttons = nodes.filter((node) => node.type === ('button' as unknown));
  expect(buttons).toHaveLength(3);
  expect(buttons[0]!.props.variant).toBe('primary');
  (buttons[0]!.props.onPress as () => void)();
  expect(onAction).toHaveBeenCalledExactlyOnceWith('scan');
  // Quiet ways out of an unreachable server, below the account-free way in: retry, then another server.
  expect(buttons[1]!.props.variant).toBe('ghost');
  expect(buttons[1]!.props.children).toBe('Try again');
  (buttons[1]!.props.onPress as () => void)();
  expect(onAction).toHaveBeenLastCalledWith('retry');
  expect(buttons[2]!.props.variant).toBe('ghost');
  (buttons[2]!.props.onPress as () => void)();
  expect(onAction).toHaveBeenLastCalledWith('methods');
  expect(nodes.find((node) => node.type === ('info-strip' as unknown))!.props.message).toContain('still works');
  expect(nodes.some((node) => node.props.accessibilityRole === 'alert')).toBe(false);
  const images = nodes.filter((node) => node.type === ('image' as unknown));
  expect(images).toHaveLength(2);
  for (const image of images) expect(image.props.style).toEqual({ width: '100%', height: '100%' });
  const healthy = elements(AccountView({ page: 'welcome', firstRun: true, onAction }));
  expect(healthy.some((node) => node.type === ('info-strip' as unknown))).toBe(false);
  expect(healthy.find((node) => node.props.accessibilityLabel === 'Po. Po handles it.')!.props.source).toBeTruthy();
  // Storyboard v4: Sign in with Po leads; connecting a computer stays the account-free way in.
  const [signIn, connect] = healthy.filter((node) => node.type === ('button' as unknown));
  expect(signIn!.props.variant).toBe('primary');
  expect(elements(signIn!.props.children).some((node) => node.props.children === 'Sign in with Po')).toBe(true);
  expect(connect!.props.children).toBe('Connect a computer without an account');
  (connect!.props.onPress as () => void)();
  expect(onAction).toHaveBeenLastCalledWith('scan');
});

it('retains busy/error handling and leaves Settings sign-in and recovery controls intact', () => {
  const onAction = vi.fn();
  const nodes = elements(
    AccountView({ page: 'welcome', firstRun: true, busy: true, error: 'Could not restore account.', onAction }),
  );
  expect(nodes.find((node) => node.type === ('button' as unknown))!.props.loading).toBe(true);
  expect(nodes.find((node) => node.props.accessibilityRole === 'alert')!.props.children).toBe(
    'Could not restore account.',
  );
  const account = elements(AccountView({ page: 'welcome', providers: ['github'], emailOtp: true, onAction }));
  expect(account.some((node) => node.type === ('social' as unknown))).toBe(true);
  expect(account.some((node) => node.type === ('input' as unknown))).toBe(true);
  const recovery = elements(AccountView({ page: 'wait', firstRun: true, dueAt: '2026-11-01T10:00:00Z', onAction }));
  const check = recovery.find((node) => node.props.children === 'Check recovery')!;
  (check.props.onPress as () => void)();
  expect(onAction).toHaveBeenLastCalledWith('check-recovery');
});

it('offers Sign in with Po on a healthy first run, with a way back to the welcome screen', () => {
  const onAction = vi.fn();
  const welcome = elements(AccountView({ page: 'welcome', firstRun: true, onAction }));
  const signIn = welcome.find(
    (node) =>
      node.type === ('button' as unknown) &&
      elements(node.props.children).some((child) => child.props.children === 'Sign in with Po'),
  )!;
  (signIn.props.onPress as () => void)();
  expect(onAction).toHaveBeenLastCalledWith('cloud-sign-in');
  const methods = elements(AccountView({ page: 'welcome', welcomeBack: true, providers: [], onAction }));
  (methods.find((node) => node.props.children === 'Back')!.props.onPress as () => void)();
  expect(onAction).toHaveBeenLastCalledWith('welcome-back');
  const settings = elements(AccountView({ page: 'welcome', providers: [], onAction }));
  expect(settings.some((node) => node.props.children === 'Back')).toBe(false);
});

it('offers Use Po Cloud when signed in, then provider key save and remove once connected', () => {
  const onAction = vi.fn();
  const unset = elements(AccountView({ page: 'account', signedIn: true, onAction }));
  (unset.find((node) => node.props.children === 'Use Po Cloud')!.props.onPress as () => void)();
  expect(onAction).toHaveBeenLastCalledWith('use-cloud');
  expect(unset.some((node) => node.props.accessibilityLabel === 'Provider API key')).toBe(false);
  const onProviderKey = vi.fn();
  const ready = elements(
    AccountView({
      page: 'account',
      signedIn: true,
      cloud: { connected: true },
      providerKey: 'sk-test',
      onProviderKey,
      onAction,
    }),
  );
  expect(ready.some((node) => node.props.children === 'Use Po Cloud')).toBe(false);
  const input = ready.find((node) => node.props.accessibilityLabel === 'Provider API key')!;
  expect(input.props).toMatchObject({ value: 'sk-test', secureTextEntry: true });
  (input.props.onChangeText as (value: string) => void)('sk-next');
  expect(onProviderKey).toHaveBeenCalledWith('sk-next');
  (ready.find((node) => node.props.children === 'Save provider key')!.props.onPress as () => void)();
  expect(onAction).toHaveBeenLastCalledWith('provider-key-save');
  (ready.find((node) => node.props.children === 'Remove provider key')!.props.onPress as () => void)();
  expect(onAction).toHaveBeenLastCalledWith('provider-key-remove');
});

it('leaves the title and Back to the stack header in Settings, keeping them on its own screens', () => {
  const onAction = vi.fn();
  const own = elements(AccountView({ page: 'devices', onAction }));
  expect(own.some((node) => node.props.children === 'Back')).toBe(true);
  expect(own.some((node) => node.props.accessibilityRole === 'header')).toBe(true);
  const stacked = elements(AccountView({ page: 'devices', inStack: true, onAction }));
  expect(stacked.some((node) => node.props.children === 'Back')).toBe(false);
  expect(stacked.some((node) => node.props.accessibilityRole === 'header')).toBe(false);
  // The unreachable-server screen inside Settings keeps its actions but not its own titles.
  const unreachable = elements(
    AccountView({ page: 'welcome', firstRun: true, signInUnavailable: true, inStack: true, onAction }),
  );
  expect(unreachable.some((node) => node.props.accessibilityRole === 'header')).toBe(false);
  expect(unreachable.filter((node) => node.type === ('button' as unknown))).toHaveLength(3);
});

it('draws hosted first-run sign-in on the onboarding silk, sending the same flow actions', () => {
  const onAction = vi.fn();
  const press = (element: ReactElement<Record<string, unknown>>, prop: string) => (element.props[prop] as () => void)();
  const welcome = AccountView({ page: 'welcome', firstRun: true, hosted: true, onAction }) as ReactElement<
    Record<string, unknown>
  >;
  expect(welcome.type).toBe(SignInWelcomeStep);
  press(welcome, 'onEmail');
  expect(onAction).toHaveBeenLastCalledWith('cloud-sign-in');
  press(welcome, 'onConnectComputer');
  expect(onAction).toHaveBeenLastCalledWith('scan');
  press(welcome, 'onOwnServer');
  expect(onAction).toHaveBeenLastCalledWith('methods');
  const sent: string[] = [];
  for (const page of ['email', 'email-code', 'team'] as const) {
    const form = AccountView({ page, hosted: true, onAction }) as ReactElement<Record<string, unknown>>;
    expect(form.type).toBe(page === 'email-code' ? SignInCodeStep : SignInFormStep);
    for (const prop of page === 'team' ? ['onPrimary', 'onSecondary'] : ['onPrimary', 'onSecondary', 'onBack']) {
      press(form, prop);
      sent.push(onAction.mock.lastCall![0] as string);
    }
    if (page === 'team') expect(form.props.onBack).toBeUndefined();
  }
  // Primary, secondary and Back for email and code; team omits Back so Back never signs out.
  expect(sent).toEqual([
    'send-email',
    'methods',
    'welcome',
    'verify-email',
    'send-email',
    'Email code',
    'create-team',
    'sign-out',
  ]);
  // Settings keeps its plain pages, and so does choosing among existing teams.
  expect((AccountView({ page: 'email', hosted: true, inStack: true, onAction }) as ReactElement).type).not.toBe(
    SignInFormStep,
  );
  expect((AccountView({ page: 'team', teamMode: 'choose', hosted: true, onAction }) as ReactElement).type).not.toBe(
    SignInFormStep,
  );
});

it('keeps Connect a computer enabled while busy across welcome, account and methods, and guards empty server address', () => {
  // Hosted welcome step rendered directly while busy.
  const hostedOnEmail = vi.fn();
  const hostedOnConnect = vi.fn();
  const hostedOnOwn = vi.fn();
  const hostedButtons = elements(
    SignInWelcomeStep({
      busy: true,
      onEmail: hostedOnEmail,
      onConnectComputer: hostedOnConnect,
      onOwnServer: hostedOnOwn,
    }),
  ).filter((node) => node.type === ('button' as unknown));
  expect(hostedButtons).toHaveLength(3);
  expect(hostedButtons[0]!.props.loading).toBe(true);
  expect(hostedButtons[1]!.props.children).toBe('Connect a computer');
  expect(hostedButtons[1]!.props.disabled).toBeFalsy();
  (hostedButtons[1]!.props.onPress as () => void)();
  expect(hostedOnConnect).toHaveBeenCalledOnce();
  expect(hostedButtons[2]!.props.disabled).toBe(true);

  // Plain first-run welcome while busy.
  const plainAction = vi.fn();
  const plainButtons = elements(
    AccountView({ page: 'welcome', firstRun: true, busy: true, onAction: plainAction }),
  ).filter((node) => node.type === ('button' as unknown));
  const plainConnect = plainButtons.find((node) => node.props.children === 'Connect a computer without an account')!;
  expect(plainConnect.props.disabled).toBeFalsy();
  (plainConnect.props.onPress as () => void)();
  expect(plainAction).toHaveBeenCalledExactlyOnceWith('scan');

  // Account page while busy.
  const accountAction = vi.fn();
  const accountButtons = elements(
    AccountView({ page: 'account', signedIn: true, busy: true, onAction: accountAction }),
  ).filter((node) => node.type === ('button' as unknown));
  const accountConnect = accountButtons.find((node) => node.props.children === 'Scan QR to connect a computer')!;
  expect(accountConnect.props.disabled).toBeFalsy();
  (accountConnect.props.onPress as () => void)();
  expect(accountAction).toHaveBeenCalledExactlyOnceWith('scan');

  // Methods page while busy: Connect stays enabled while Use this server is disabled.
  const methodsAction = vi.fn();
  const busyMethods = elements(
    AccountView({ page: 'methods', issuerDraft: 'https://po.example.com', busy: true, onAction: methodsAction }),
  ).filter((node) => node.type === ('button' as unknown));
  const useServerBusy = busyMethods.find((node) => node.props.children === 'Use this server')!;
  const methodsConnect = busyMethods.find((node) => node.props.children === 'Connect a computer')!;
  expect(useServerBusy.props.disabled).toBe(true);
  expect(methodsConnect.props.disabled).toBeFalsy();
  (methodsConnect.props.onPress as () => void)();
  expect(methodsAction).toHaveBeenCalledExactlyOnceWith('scan');

  // Methods page when idle with empty or whitespace draft disables Use this server.
  const emptyMethods = elements(AccountView({ page: 'methods', issuerDraft: '   ', onAction: vi.fn() })).filter(
    (node) => node.type === ('button' as unknown),
  );
  expect(emptyMethods.find((node) => node.props.children === 'Use this server')!.props.disabled).toBe(true);
  const filledMethods = elements(
    AccountView({ page: 'methods', issuerDraft: 'https://po.example.com', onAction: vi.fn() }),
  ).filter((node) => node.type === ('button' as unknown));
  expect(filledMethods.find((node) => node.props.children === 'Use this server')!.props.disabled).toBeFalsy();
});

it('gates the hosted code input, announces expiry and retries discovery without another code', () => {
  const onAction = vi.fn();
  const onCode = vi.fn();
  const render = (expiresIn: number, reconciling = false, resendIn = 0) => {
    const page = AccountView({
      page: 'email-code',
      hosted: true,
      onAction,
      onCode,
      code: '012',
      reconciling,
    }) as ReactElement<Parameters<typeof SignInCodeStep>[0]>;
    const nodes = elements(SignInCodeView({ ...page.props, expiresIn, resendIn }));
    return {
      inputs: nodes.filter((n) => n.type === ('input' as unknown)),
      buttons: nodes.filter((n) => n.type === ('button' as unknown)),
      alert: nodes.find((n) => n.props.accessibilityRole === 'alert'),
    };
  };
  const live = render(271, false, 1);
  expect(live.inputs).toHaveLength(1);
  expect(live.inputs[0]!.props).toMatchObject({
    accessibilityLabel: 'Six-digit email code',
    autoComplete: 'one-time-code',
    textContentType: 'oneTimeCode',
    keyboardType: 'number-pad',
  });
  expect(live.inputs[0]!.props.maxLength).toBeUndefined();
  (live.inputs[0]!.props.onChangeText as (v: string) => void)('012 345');
  expect(onCode).toHaveBeenCalledWith('012 345');
  expect(live.buttons[0]!.props.disabled).toBe(true);
  expect(live.buttons[1]!.props.disabled).toBe(true);
  expect(render(270).buttons[1]!.props.disabled).toBe(false);
  expect(render(0, false, 1).buttons[0]!.props.disabled).toBe(true);
  const expired = render(0);
  expect(expired.buttons[0]!.props.disabled).toBe(false);
  expect(expired.alert).toBeDefined();
  (expired.buttons[0]!.props.onPress as () => void)();
  expect(onAction).toHaveBeenLastCalledWith('send-email');
  const retry = render(0, true);
  expect(retry.inputs).toHaveLength(0);
  (retry.buttons[0]!.props.onPress as () => void)();
  expect(onAction).toHaveBeenLastCalledWith('retry');
});
vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()),
  useState: (initial: unknown) => [initial, vi.fn()],
}));
it('waits for confirmation even for a single recovered membership', () => {
  const onAction = vi.fn();
  const teams = [{ org: 'org-home', name: 'Home', role: 'owner' }];
  const nodes = elements(AccountView({ page: 'team', hosted: true, teamMode: 'choose', teams, onAction }));
  expect(onAction).not.toHaveBeenCalled();
  (nodes.find((node) => node.props.title === 'Home')!.props.onPress as () => void)();
  expect(onAction).toHaveBeenCalledExactlyOnceWith('team:org-home');
});
it('opens only the chosen workspace and blocks repeat presses while busy', () => {
  const onAction = vi.fn();
  const props = { team: 'Home', choices: [{ id: 'one' }, { id: 'two', name: 'Studio' }], onAction };
  const rows = elements(WorkspaceChoiceStep(props)).filter((node) => node.type === 'row');
  expect(rows.map((row) => row.props.title)).toEqual(['one', 'Studio']);
  expect(onAction).not.toHaveBeenCalled();
  (rows[1]!.props.onPress as () => void)();
  expect(onAction).toHaveBeenCalledExactlyOnceWith('workspace:two');
  const busy = elements(WorkspaceChoiceStep({ ...props, busy: true }));
  expect(busy.find((node) => node.props.title === 'Studio')!.props.onPress).toBeUndefined();
});
