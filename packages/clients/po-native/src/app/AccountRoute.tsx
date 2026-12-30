import { currentLocale, t, useT } from '@agimon-ai/po-core/native';
import {
  accountViewModel,
  createHostedAccountFlow,
  createPhoneAccountFlow,
  hostedAccountViewModel,
  type HostedBootstrap,
} from '@agimon-ai/po-identity/phone';
import { usePreventRemove } from '@react-navigation/native';
import { useStore } from '@tanstack/react-store';
import { Data, Duration, Effect, Option } from 'effect';
import { CameraView } from 'expo-camera';
import * as Clipboard from 'expo-clipboard';
import Constants from 'expo-constants';
import { useEffect, useRef, useState } from 'react';
import { AppState, View } from 'react-native';

import { useQrScanner } from '../hooks/useQrScanner';
import { accountBack, accountTitle, AccountView, type AccountViewProps } from '../screens/AccountScreen';
import { WorkspaceChoiceStep } from '../screens/HostedOnboarding';
import { InvitationEntry, StartScreen, TeamScreen } from '../screens/SharedAccount';
import {
  accountGeneration,
  accountLinkNotice,
  accountTrust,
  createAccountClient,
  hostedAccount,
  loadLocalAccount,
  selectedIdentityIssuer,
  selectIdentityIssuer,
} from '../services/accountClient';
import { apiTransportForHost } from '../services/apiTransport';
import { type CloudHostRecord, ensureCloudHost, loadCloudHosts } from '../services/cloudHosts';
import { associateHostAccount, loadHosts } from '../services/deviceTrust';
import { setCloudProviderKey } from './cloudRuntime';
import { WithOnboardingLanguage } from './OnboardingRoute';
import { InvitationScreen } from './SharedAccessRoutes';

interface AccountRouteProps {
  firstRun?: boolean;
  sharedAccess?: boolean;
  invitation?: string;
  onChooseHost?: (host: CloudHostRecord, team: string) => void;
  onScan: () => void;
  /** Connects a saved Po Cloud host; the flows only create the record. */
  onUseCloud?: (host: CloudHostRecord) => Promise<unknown>;
  /** Stops and forgets every Po Cloud host for an issuer, after signing out of hosted Po Cloud. */
  onForgetCloud?: (issuer: string) => Promise<unknown>;
  now?: () => number;
  /** The Settings stack screen showing Account: its header owns the title and the one Back control. */
  stack?: AccountStack;
}

type AccountPageName = AccountViewProps['page'];

interface AccountStack {
  setOptions(options: { title: string; headerBackTitle: string }): void;
}

/** In a stack, header Back steps through account pages first and leaves Account only from its top page. */
function AccountPage({
  stack,
  root,
  workspaceChoices,
  ...view
}: AccountViewProps & {
  stack?: AccountStack;
  root?: AccountPageName;
  workspaceChoices?: HostedBootstrap['workspaces'];
}) {
  // A flow's top page has nowhere to step back to: header Back leaves Account.
  const back = workspaceChoices || view.page === root ? undefined : accountBack(view.page, view.welcomeBack);
  usePreventRemove(!!stack && !!back, () => {
    if (back) view.onAction(back);
  });
  useEffect(() => {
    stack?.setOptions({
      title: workspaceChoices
        ? t('native.workspaceSettings.chooseWorkspace', 'Choose a workspace')
        : accountTitle(view.page, view.teamMode),
      headerBackTitle: back ? t('native.common.back', 'Back') : t('native.app.tab.settings', 'Settings'),
    });
  }, [stack, view.page, view.teamMode, back, workspaceChoices]);
  if (workspaceChoices && view.account)
    return (
      <WorkspaceChoiceStep
        choices={workspaceChoices}
        team={view.account.team}
        busy={view.busy}
        error={view.error}
        onAction={view.onAction}
      />
    );
  return <AccountView {...view} inStack={!!stack} />;
}

type HostedResume = { page: 'welcome' | 'email'; email: string };

type Mode =
  | { kind: 'checking' }
  | { kind: 'hosted'; bootstrap: HostedBootstrap; resume?: HostedResume }
  | { kind: 'self'; page?: 'methods'; back?: Mode }
  | { kind: 'unreachable' };

const DISCOVERY_TIMEOUT_MS = 10_000;

class AccountDiscoveryError extends Data.TaggedError('AccountDiscoveryError')<{
  readonly cause: unknown;
}> {}

/**
 * The Account screen. Hosted Po Cloud and a self-hosted identity home sign in differently, so the selected
 * issuer's bootstrap picks the flow before either one talks to it.
 */
export function AccountRoute(props: AccountRouteProps) {
  const [mode, setMode] = useState<Mode>({ kind: 'checking' });
  const generation = useStore(accountGeneration);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    setMode({ kind: 'checking' });
    const controller = new AbortController();
    void Effect.runPromise(
      Effect.tryPromise({
        try: async () => hostedAccount.discover(await selectedIdentityIssuer()),
        catch: (cause) => new AccountDiscoveryError({ cause }),
      }).pipe(
        Effect.timeoutOption(Duration.millis(DISCOVERY_TIMEOUT_MS)),
        Effect.flatMap((outcome) =>
          Option.isSome(outcome)
            ? Effect.succeed(outcome.value)
            : Effect.fail(new AccountDiscoveryError({ cause: 'discovery-timeout' })),
        ),
      ),
      { signal: controller.signal },
    )
      .then((bootstrap) => {
        if (active) setMode(bootstrap ? { kind: 'hosted', bootstrap } : { kind: 'self' });
      })
      .catch(() => {
        if (active) setMode({ kind: 'unreachable' });
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [generation, attempt]);
  if (mode.kind === 'hosted')
    return (
      <HostedAccountRoute
        key={mode.bootstrap.issuer}
        {...props}
        bootstrap={mode.bootstrap}
        resume={mode.resume}
        onOwnServer={(resume) =>
          setMode({ kind: 'self', page: 'methods', back: { kind: 'hosted', bootstrap: mode.bootstrap, resume } })
        }
      />
    );
  if (mode.kind === 'self')
    return (
      <SelfHostedAccountRoute
        key={mode.page ?? 'restore'}
        {...props}
        page={mode.page}
        onBack={() => (mode.back ? setMode(mode.back) : setAttempt((value) => value + 1))}
      />
    );
  return (
    <AccountPage
      stack={props.stack}
      page="welcome"
      firstRun
      busy={mode.kind === 'checking'}
      // Most people sign in with Po Cloud, so the wait wears its look rather than flashing the plain one.
      hosted={mode.kind === 'checking'}
      signInUnavailable={mode.kind === 'unreachable'}
      onAction={(action) => {
        if (action === 'scan') props.onScan();
        // An unreachable server must not trap the person: choose another without restoring this one.
        else if (action === 'methods') setMode({ kind: 'self', page: 'methods', back: { kind: 'unreachable' } });
        else setAttempt((value) => value + 1);
      }}
    />
  );
}

/** A chooser or restored host can outlive the membership that displayed it. */
async function confirmWorkspace(issuer: string, subject: string, org: string, workspaceId: string | undefined) {
  const generation = accountGeneration.state;
  const fresh = await hostedAccount.discover(issuer);
  if (
    generation !== accountGeneration.state ||
    fresh?.issuer !== issuer ||
    fresh.pendingOrgId ||
    fresh.session?.userId !== subject ||
    fresh.session.org !== org ||
    !fresh.session.orgs.some((team) => team.org === org) ||
    !(fresh.workspaces ?? (fresh.workspace ? [fresh.workspace] : [])).some((item) => item.id === workspaceId)
  )
    throw new Error(t('native.account.membershipChanged', 'Your team or workspace changed. Choose it again.'));
}

/** Hosted Po Cloud: an email code, then this phone's team, then Po Cloud. */
function HostedAccountRoute({
  firstRun = false,
  onScan,
  onUseCloud,
  onForgetCloud,
  bootstrap,
  invitation,
  sharedAccess,
  onChooseHost,
  resume,
  onOwnServer,
  stack,
}: AccountRouteProps & {
  bootstrap: HostedBootstrap;
  resume?: HostedResume;
  onOwnServer: (resume: HostedResume) => void;
}) {
  const [destination, setDestination] = useState(invitation);
  const [entering, setEntering] = useState(false);
  const pending = useRef(destination);
  pending.current = destination;
  const latest = useRef({ onScan, onUseCloud, onForgetCloud, onOwnServer, onChooseHost });
  latest.current = { onScan, onUseCloud, onForgetCloud, onOwnServer, onChooseHost };
  const [flow] = useState(() => {
    const created = createHostedAccountFlow<CloudHostRecord | undefined>(
      {
        account: sharedAccess
          ? {
              ...hostedAccount,
              async chooseTeam(current, org) {
                const fresh = await hostedAccount.discover(current.issuer);
                if (
                  !fresh?.session ||
                  fresh.issuer !== current.issuer ||
                  fresh.session.userId !== current.session?.userId ||
                  !fresh.session.orgs.some((team) => team.org === org)
                )
                  throw new Error(
                    t('native.account.membershipChanged', 'Your team or workspace changed. Choose it again.'),
                  );
                return hostedAccount.chooseTeam(fresh, org);
              },
            }
          : hostedAccount,
        async saved(current, selectedWorkspace) {
          const { session } = current;
          if (pending.current) return;
          const authorized = current.workspaces ?? (current.workspace ? [current.workspace] : []);
          if (!session?.org || !authorized.some((item) => item.id === selectedWorkspace.id)) return;
          return (await loadCloudHosts()).find(
            (host) =>
              !host.computer &&
              host.workspaceId === selectedWorkspace.id &&
              host.hosted?.apiPrefix === current.cloudApiPrefix &&
              host.person.issuer === current.issuer &&
              host.person.subject === session?.userId &&
              host.networkId === session.org,
          );
        },
        async useSaved(host) {
          if (!host || pending.current) return;
          await confirmWorkspace(host.person.issuer, host.person.subject, host.networkId, host.workspaceId);
          await latest.current.onUseCloud?.(host);
          if (firstRun && sharedAccess)
            latest.current.onChooseHost?.(host, bootstrap.session?.orgName ?? host.networkId);
        },
        async connect(current) {
          // A pending invitation takes precedence over restoring an existing team.
          if (pending.current) return;
          const { session, workspace } = current;
          if (
            !session?.org ||
            !workspace ||
            (current.workspaces && !current.workspaces.some((item) => item.id === workspace.id))
          )
            throw new Error(t('native.account.chooseTeamFirst', 'Choose a team before connecting Po Cloud.'));
          await confirmWorkspace(current.issuer, session.userId, session.org, workspace.id);
          const host = await ensureCloudHost({
            origin: current.issuer,
            person: { issuer: current.issuer, subject: session.userId },
            networkId: session.org,
            workspaceId: workspace.id,
            hosted: { apiPrefix: current.cloudApiPrefix },
          });
          if (host.workspaceId !== workspace.id)
            throw new Error(t('native.account.chooseTeamFirst', 'Choose a team before connecting Po Cloud.'));
          await latest.current.onUseCloud?.(host);
          if (firstRun && sharedAccess) latest.current.onChooseHost?.(host, session.orgName ?? session.org);
          return host;
        },
        forget: (issuer) => latest.current.onForgetCloud?.(issuer) ?? Promise.resolve(),
        onScan: () => latest.current.onScan(),
        onOwnServer: () => {
          const current = created.state.state;
          latest.current.onOwnServer({
            page: current.page === 'welcome' ? 'welcome' : 'email',
            email: current.email,
          });
        },
      },
      bootstrap,
      { firstRun, ...(resume ? { resume } : {}), t },
    );
    return created;
  });
  useEffect(() => {
    flow.start();
    return () => flow.dispose();
  }, [flow]);
  const state = useStore(flow.state);
  const session = state.bootstrap?.session;
  const singleTeam = session?.orgs.length === 1 ? session.orgs[0]?.org : undefined;
  const attemptedTeam = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (
      !sharedAccess ||
      destination ||
      state.busy ||
      state.page !== 'team' ||
      !singleTeam ||
      session?.org ||
      attemptedTeam.current === singleTeam
    )
      return;
    attemptedTeam.current = singleTeam;
    void flow.run('team:' + singleTeam);
  }, [sharedAccess, flow, destination, state.busy, state.page, singleTeam, session?.org]);
  const shown = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (
      sharedAccess &&
      !destination &&
      !firstRun &&
      state.cloud &&
      state.page === 'cloud' &&
      session?.org &&
      shown.current !== state.cloud.id
    ) {
      shown.current = state.cloud.id;
      onChooseHost?.(state.cloud, session.orgName ?? session.org);
    }
  }, [sharedAccess, firstRun, destination, state.cloud, state.page, session, onChooseHost]);
  if (sharedAccess) {
    if (entering)
      return (
        <InvitationEntry
          onCancel={() => setEntering(false)}
          onOpen={(link) => {
            setEntering(false);
            setDestination(link);
          }}
        />
      );
    if (destination && session)
      return (
        <InvitationScreen
          key={destination}
          link={destination}
          onSwitch={() => flow.run('sign-out')}
          onDone={() => {
            pending.current = undefined;
            setDestination(undefined);
            void flow.run('retry');
          }}
        />
      );
    if (state.page === 'welcome' && !session && !destination)
      return (
        <StartScreen
          onAction={(action) => {
            if (action === 'scan') onScan();
            else void flow.run(action);
          }}
        />
      );
    if (state.page === 'team' && session && !state.workspaceChoices)
      return (
        <TeamScreen
          session={session}
          name={state.teamName}
          busy={state.busy}
          error={state.error}
          onName={flow.setTeamName}
          onAction={(action) => void flow.run(action)}
          onInvite={() => setEntering(true)}
        />
      );
  }
  const page = (
    <AccountPage
      stack={stack}
      // Outside first run, hosted sign-in starts at the email page.
      root={firstRun ? 'welcome' : 'email'}
      {...hostedAccountViewModel(state, { firstRun })}
      workspaceChoices={state.workspaceChoices}
      onEmail={(value) => flow.setEmail(value)}
      onCode={(value) => flow.setCode(value)}
      onTeamName={flow.setTeamName}
      onAction={(action) => {
        if (action === 'scan') latest.current.onScan();
        else void flow.run(action);
      }}
    />
  );
  // First-run sign-in fills the screen, so it carries the language switch as the onboarding steps do.
  return firstRun && !stack ? <WithOnboardingLanguage>{page}</WithOnboardingLanguage> : page;
}

/** A self-hosted identity home: sign-in, device trust, approval, recovery, hub links and Po Cloud. */
function SelfHostedAccountRoute({
  firstRun = false,
  onScan,
  onUseCloud,
  onForgetCloud,
  now = Date.now,
  page,
  onBack,
  stack,
}: AccountRouteProps & { page?: 'methods'; onBack: () => void }) {
  useT();
  const scanApproval = useRef<() => Promise<boolean>>(async () => false);
  const latest = useRef({ onScan, onUseCloud, onForgetCloud });
  latest.current = { onScan, onUseCloud, onForgetCloud };
  const [flow] = useState(() =>
    createPhoneAccountFlow<CloudHostRecord>(
      {
        account: { accountTrust, createAccountClient, selectedIdentityIssuer, selectIdentityIssuer, loadLocalAccount },
        deviceModel: Constants.platform?.ios?.model?.slice(0, 64) || 'Phone',
        loadHosts,
        associateHostAccount: (id) => associateHostAccount(id),
        hostRequest: apiTransportForHost,
        ensureCloudHost,
        loadCloudHosts,
        setCloudProviderKey: (host, apiKey) => setCloudProviderKey(host, apiKey),
        copy: (text) => Clipboard.setStringAsync(text),
        cameraAllowed: () => scanApproval.current(),
        onScan: () => latest.current.onScan(),
        onUseCloud: (host) => latest.current.onUseCloud?.(host) ?? Promise.resolve(),
        onForgetCloud: (issuer) => latest.current.onForgetCloud?.(issuer) ?? Promise.resolve(),
        now,
      },
      // Reached from hosted sign-in, the selected issuer is hosted Po Cloud: never restore it as an identity home.
      {
        firstRun,
        foreground: AppState.currentState === 'active',
        t,
        readLocale: currentLocale,
        ...(page ? { page, restore: false } : {}),
      },
    ),
  );
  useEffect(() => {
    flow.start();
    const subscription = AppState.addEventListener('change', (state) => flow.setForeground(state === 'active'));
    return () => {
      subscription.remove();
      flow.dispose();
    };
  }, [flow]);
  const state = useStore(flow.state);
  const scanner = useQrScanner(state.page === 'approve', state.scanning && state.busy, flow.scanned);
  scanApproval.current = scanner.scan;
  const [settingsFailed, setSettingsFailed] = useState(false);
  const blocked = state.page === 'approve' && scanner.permission?.granted === false && !scanner.permission.canAskAgain;
  const openSettings = () => {
    setSettingsFailed(false);
    void scanner.openSettings().catch(() => setSettingsFailed(true));
  };
  const linkNotice = useStore(accountLinkNotice);
  const view = accountViewModel(state, { firstRun, linkNotice, t });
  const error = view.signInUnavailable
    ? t(
        'native.account.signInUnreachable',
        "Po can't reach your sign-in server right now. You can still pair a computer without an account.",
      )
    : view.error;
  return (
    <>
      <AccountPage
        stack={stack}
        {...view}
        openCameraSettings={blocked ? openSettings : undefined}
        error={
          blocked && settingsFailed
            ? t(
                'native.account.settingsFailed',
                'Could not open Settings. Allow camera access manually or type the device code.',
              )
            : error
        }
        onDeviceName={flow.setDeviceName}
        onIssuer={flow.setIssuerDraft}
        onEmail={flow.setEmail}
        onCode={flow.setCode}
        onProviderKey={flow.setProviderKey}
        onAction={(action) => {
          // Pairing never waits on account work.
          if (action === 'scan') latest.current.onScan();
          // Back from identity-home choice reached from hosted sign-in returns there.
          else if (page && action === 'welcome') onBack();
          else void flow.run(action);
        }}
      />
      {state.page === 'approve' &&
      state.scanning &&
      scanner.foreground &&
      scanner.scanning &&
      scanner.permission?.granted ? (
        <View style={{ height: 240 }}>
          <CameraView
            style={{ flex: 1 }}
            facing="back"
            barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
            accessibilityLabel={t('native.account.approvalScanner', 'Device approval scanner')}
            onBarcodeScanned={(result) => scanner.submit(result.data)}
          />
        </View>
      ) : null}
    </>
  );
}
