import type { AccountPage } from '@agimon-ai/po-identity/account';
import { deviceCategories } from '@agimon-ai/po-web-components/text';

import { AccountView } from './AccountScreen';
import { PhoneFrame, type DesignScheme } from './designFrame';
import { WorkspaceChoiceStep } from './HostedOnboarding';
import { Group, Row, SectionPage, SessionRow } from './SettingsScreen';

const noop = () => undefined;
function Target({
  page,
  scheme = 'light',
  cloudOffered,
  issuer = 'https://identity.po.example',
  issuerDraft = 'https://home.alex.example',
  busy = false,
  width,
}: {
  page: AccountPage;
  scheme?: DesignScheme;
  cloudOffered?: boolean;
  issuer?: string;
  issuerDraft?: string;
  busy?: boolean;
  width?: number;
}) {
  return (
    <PhoneFrame scheme={scheme} {...(width === undefined ? {} : { width })}>
      <AccountView
        page={page}
        cloudOffered={cloudOffered}
        busy={busy}
        providers={['apple', 'google', 'microsoft', 'github']}
        emailOtp
        deviceName="Alex’s iPhone"
        recoveryCodeCreatedAt={1792800000000}
        issuer={issuer}
        issuerDraft={issuerDraft}
        onIssuer={noop}
        currentDeviceId="This iPhone"
        hubs={[{ id: 'hub', label: 'Your computer', linked: true }]}
        email="alex@example.com"
        code="482 916"
        approvalCode="482 916"
        recoveryCode="cedar-jade-river-orbit-quiet-moon"
        dueAt="24 October, 10:00 UTC"
        signedIn={page === 'account' || page === 'devices'}
        devices={[
          {
            deviceId: 'This iPhone',
            name: 'Alex’s iPhone',
            model: 'iPhone 16',
            lastActiveAt: 1792800000000,
            trust: 'tofu',
            revoked: false,
          },
          { deviceId: 'Your tablet', trust: 'approved', revoked: false, assurance: 'software' },
        ]}
        onAction={noop}
      />
    </PhoneFrame>
  );
}
export const Playground = { render: () => <Target page="welcome" /> };
export const FirstScreen = Playground;
export const Methods = { render: () => <Target page="methods" issuer="" issuerDraft="" /> };
export const MethodsNarrow = { render: () => <Target page="methods" issuer="" issuerDraft="" width={320} /> };
export const MethodsBusy = { render: () => <Target page="methods" issuer="" busy /> };
export const SelfHostedIssuer = { render: () => <Target page="methods" /> };
export const SelfHostedIssuerDark = { render: () => <Target page="methods" scheme="dark" /> };
export const DeleteAccount = { render: () => <Target page="delete" /> };
export const Ceremony = { render: () => <Target page="confirm" /> };
export const RecoveryCode = { render: () => <Target page="recovery-code" /> };
export const LaterDevice = { render: () => <Target page="later-device" /> };
export const ApproveDevice = { render: () => <Target page="approve" /> };
export const RecoveryWait = { render: () => <Target page="wait" /> };
export const Account = { render: () => <Target page="account" /> };
/** A sign-in server on someone's own computer runs no Po Cloud, so Account offers none. */
export const AccountNoCloud = { render: () => <Target page="account" cloudOffered={false} /> };
export const SignUpLater = {
  render: () => (
    <PhoneFrame scheme="light">
      <AccountView page="account" onAction={noop} />
    </PhoneFrame>
  ),
};
export const RecoveredAccount = {
  render: () => (
    <PhoneFrame scheme="light">
      <AccountView
        page="account"
        signedIn
        locked
        onAction={noop}
        hubs={[
          { id: 'remote', label: 'Studio computer', linked: true, pinned: false },
          { id: 'paired', label: 'Home computer', linked: true, pinned: true },
        ]}
      />
    </PhoneFrame>
  ),
};
// First run's "Sign in with Po" opens these sign-in methods with a Back to the welcome screen.
export const CloudSignIn = {
  render: () => (
    <PhoneFrame scheme="light">
      <AccountView page="welcome" welcomeBack providers={['apple', 'github']} emailOtp onAction={noop} />
    </PhoneFrame>
  ),
};
function CloudReady({ scheme }: { scheme: DesignScheme }) {
  return (
    <PhoneFrame scheme={scheme}>
      <AccountView
        page="account"
        signedIn
        issuer="https://identity.po.example"
        cloud={{ connected: true, label: 'Po Cloud' }}
        providerKey=""
        onProviderKey={noop}
        hubs={[{ id: 'hub', label: 'Your computer', linked: true }]}
        onAction={noop}
      />
    </PhoneFrame>
  );
}
export const AccountPoCloud = { render: () => <CloudReady scheme="light" /> };
export const AccountPoCloudDark = { render: () => <CloudReady scheme="dark" /> };
export const FirstScreenDark = { render: () => <Target page="welcome" scheme="dark" /> };
export const MethodsDark = { render: () => <Target page="methods" scheme="dark" /> };
export const CeremonyDark = { render: () => <Target page="confirm" scheme="dark" /> };
export const RecoveryCodeDark = { render: () => <Target page="recovery-code" scheme="dark" /> };
export const ApproveDeviceDark = { render: () => <Target page="approve" scheme="dark" /> };
export const RecoveryWaitDark = { render: () => <Target page="wait" scheme="dark" /> };
export const Devices = { render: () => <Target page="devices" /> };
export const DevicesDark = { render: () => <Target page="devices" scheme="dark" /> };
export const AccountDark = { render: () => <Target page="account" scheme="dark" /> };
export const EmailEntry = { render: () => <Target page="email" /> };
export const EmailCode = { render: () => <Target page="email-code" /> };
export const RecoveryChooser = { render: () => <Target page="recovery-chooser" /> };
export const RecoveryChooserDark = { render: () => <Target page="recovery-chooser" scheme="dark" /> };
export const LaterDeviceDark = { render: () => <Target page="later-device" scheme="dark" /> };
export const DeleteAccountDark = { render: () => <Target page="delete" scheme="dark" /> };

// Hosted Po Cloud: email code, then this phone's one team, then the signed-in summary.
const teams = [
  { org: 'org-home', name: 'Ngo family', role: 'owner' },
  { org: 'org-work', name: 'Agiflow', role: 'member' },
];
function Hosted({
  page,
  scheme = 'light',
  teamMode,
  error,
}: {
  page: AccountPage;
  scheme?: DesignScheme;
  teamMode?: 'create' | 'choose';
  error?: string;
}) {
  return (
    <PhoneFrame scheme={scheme}>
      <AccountView
        page={page}
        hosted
        emailOtp
        email="alex@example.com"
        code={error ? '000000' : ''}
        teamName="Ngo family"
        teamMode={teamMode}
        teams={teams}
        account={{ email: 'alex@example.com', team: 'Ngo family' }}
        cloud={{ connected: true }}
        error={error}
        onEmail={noop}
        onCode={noop}
        onTeamName={noop}
        onAction={noop}
      />
    </PhoneFrame>
  );
}
export const HostedEmail = { render: () => <Hosted page="email" /> };
export const HostedEmailDark = { render: () => <Hosted page="email" scheme="dark" /> };
export const HostedCode = { render: () => <Hosted page="email-code" /> };
export const HostedCodeWrong = {
  render: () => <Hosted page="email-code" error="That code is wrong or expired. Send a new code to try again." />,
};
export const NameYourTeam = { render: () => <Hosted page="team" teamMode="create" /> };
export const NameYourTeamDark = { render: () => <Hosted page="team" teamMode="create" scheme="dark" /> };
export const ChooseTeam = { render: () => <Hosted page="team" teamMode="choose" /> };
export const ChooseTeamDark = { render: () => <Hosted page="team" teamMode="choose" scheme="dark" /> };
export const HostedSignedIn = { render: () => <Hosted page="cloud" /> };
export const HostedSignedInDark = { render: () => <Hosted page="cloud" scheme="dark" /> };
export const accountOnboardingMeta = {
  title: 'Native/Design/Account onboarding',
  tags: ['style-system', 'native', 'mockup'],
};
export default accountOnboardingMeta;

function DevicesTarget({ scheme }: { scheme: DesignScheme }) {
  const { account, names, phones, sessions } = deviceCategories('https://identity.po.example');
  return (
    <PhoneFrame scheme={scheme}>
      <SectionPage lede="Devices and access">
        <Group label={account.title} hint={account.impact}>
          <Row title="Alex’s iPhone" description="This device" last />
        </Group>
        <Group label={names.title} hint={names.impact}>
          <Row title="Studio Mac" last />
        </Group>
        <Group label={phones.title} hint={phones.impact}>
          <Row title="Alex’s iPhone" description="Studio Mac" last />
        </Group>
        <Group label={sessions.title} hint={sessions.impact}>
          <SessionRow label="Alex’s iPhone" trustKind="device-key" last={false} />
          <SessionRow label="Safari" trustKind="passkey" last />
        </Group>
      </SectionPage>
    </PhoneFrame>
  );
}
export const ProposedDevices = { render: () => <DevicesTarget scheme="light" /> };
export const ProposedDevicesDark = { render: () => <DevicesTarget scheme="dark" /> };

function RecoveryTarget({ scheme, workspace = false }: { scheme: DesignScheme; workspace?: boolean }) {
  return (
    <PhoneFrame scheme={scheme}>
      {workspace ? (
        <WorkspaceChoiceStep
          team="Ngo family"
          choices={[
            { id: 'home', name: 'Home' },
            { id: 'studio', name: 'Studio' },
          ]}
          onAction={noop}
        />
      ) : (
        <AccountView page="team" hosted teamMode="choose" teams={teams.slice(0, 1)} onAction={noop} />
      )}
    </PhoneFrame>
  );
}
export const ProposedConfirmTeam = { render: () => <RecoveryTarget scheme="light" /> };
export const ProposedConfirmTeamDark = { render: () => <RecoveryTarget scheme="dark" /> };
export const ProposedChooseWorkspace = { render: () => <RecoveryTarget scheme="light" workspace /> };
export const ProposedChooseWorkspaceDark = { render: () => <RecoveryTarget scheme="dark" workspace /> };
