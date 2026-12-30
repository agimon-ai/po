import {
  Button,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Panel,
} from '@agimon-ai/po-web-components';
import { useState } from 'react';

import { storyTheme } from '../../components/Story.fixture.tsx';
import { HostPairingView as PairingBody, type PairingStage } from './HostPairingView';

// Story-only sample data. The runtime view has no defaults so this can never reach a real trust screen.
const SAMPLE = {
  label: 'Studio Mac',
  address: 'studio.example.com',
  email: 'maya@example.com',
  verificationCode: 'WDJB-MJHT',
  fingerprint: 'a8d0b419 9374ae28 591bfe30 c683ad72 5eb4a19c 08d3f162 74ae60b5 9fc281d3',
};

function PairingTarget({
  stage = 'signed-out',
  dark = false,
  desktop = false,
  empty = false,
  proposed = false,
}: {
  stage?: PairingStage;
  dark?: boolean;
  desktop?: boolean;
  empty?: boolean;
  proposed?: boolean;
}) {
  const [open, setOpen] = useState(true);
  const theme = storyTheme(dark ? 'dark' : 'light');
  return (
    <div className="min-h-screen w-screen bg-po-bg p-6 text-po-text" style={theme}>
      <Button onClick={() => setOpen(true)}>Connect to Studio Mac</Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent style={theme}>
          <DialogHeader dismissible closeLabel="Close pairing">
            <div className="flex min-w-0 flex-col gap-1">
              <DialogTitle>Connect to Studio Mac</DialogTitle>
              <DialogDescription>studio.example.com</DialogDescription>
            </div>
          </DialogHeader>
          <DialogBody>
            <PairingBody
              stage={stage}
              signInUrl={proposed ? 'https://studio.example.com/signin' : undefined}
              desktop={desktop}
              {...(empty ? {} : SAMPLE)}
              onCancelSignIn={proposed ? undefined : () => undefined}
            />
          </DialogBody>
          <DialogFooter className="justify-end px-4 pb-4">
            {proposed && <Button variant="ghost">{stage === 'sign-in' ? 'Cancel sign-in' : 'Account settings'}</Button>}
            <Button variant="ghost" onClick={() => setOpen(false)}>
              Close
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

const meta = { title: 'Web/Settings/HostPairing', component: PairingTarget, tags: ['style-system'] };
export default meta;
export const Playground = { render: () => <PairingTarget /> };
export const WaitingForSignIn = { render: () => <PairingTarget stage="sign-in" /> };
export const EnterCode = { render: () => <PairingTarget stage="code" /> };
export const WaitingForApproval = { render: () => <PairingTarget stage="approval" /> };
export const ConfirmHost = { render: () => <PairingTarget stage="trust" /> };
export const Connected = { render: () => <PairingTarget stage="connected" /> };
export const Expired = { render: () => <PairingTarget stage="failure" /> };
export const DesktopWaiting = { render: () => <PairingTarget stage="sign-in" desktop /> };
export const SignInCancel = { render: () => <PairingTarget stage="sign-in" /> };
export const EmptyProps = { render: () => <PairingTarget stage="trust" empty /> };
export const Dark = { render: () => <PairingTarget stage="approval" dark /> };
export const Journey = {
  render: () => (
    <div className="min-h-screen bg-po-bg p-6 text-po-text" style={storyTheme('light')}>
      <h1 className="mb-2 text-2xl font-semibold text-po-hi">Connect to Studio Mac</h1>
      <p className="mb-6 text-base text-po-dim">
        Hosts → Continue to pairing → sign in → enter the host code → host approval → confirm its signing key when
        needed → open its sessions.
      </p>
      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
        {(
          [
            ['1. Sign in', 'signed-out'],
            ['2. Allow sign-in in the browser', 'sign-in'],
            ['3. Enter the host code', 'code'],
            ['4. Host owner approves', 'approval'],
            ['5. Confirm the signing key when needed', 'trust'],
            ['6. Open this host’s sessions', 'connected'],
          ] as const
        ).map(([title, stage]) => (
          <Panel key={stage} className="flex flex-col gap-4 p-5">
            <h2 className="text-lg font-semibold text-po-hi">{title}</h2>
            <PairingBody stage={stage} {...SAMPLE} />
          </Panel>
        ))}
      </div>
    </div>
  ),
};

export const AccountSignInTarget = {
  tags: ['style-system', 'mockup'],
  render: () => <PairingTarget stage="sign-in" proposed />,
};
export const AccountSignInTargetDark = {
  tags: ['style-system', 'mockup'],
  render: () => <PairingTarget stage="sign-in" proposed dark />,
};
export const PairHostTarget = {
  tags: ['style-system', 'mockup'],
  render: () => <PairingTarget stage="code" proposed desktop />,
};
