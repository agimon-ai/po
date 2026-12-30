import { builtinTheme, themeCssVariables } from '@agimon-ai/po-theme';
import { Button } from '@agimon-ai/po-web-components';
import { type CSSProperties, useState } from 'react';

import type { PairTarget } from '../_lib/remoteAccessStore';
import { remoteView, seedRemoteStory } from './Remote.fixture';
import { PairingSheet, RemoteAccessPairing } from './RemoteAccessPairing';
import { StoryFrame } from './Story.fixture';

const meta = {
  title: 'Web/Remote/RemoteAccessPairing',
  component: RemoteAccessPairing,
  tags: ['style-system', 'mockup'],
};
export default meta;
const link = 'https://example.invalid/pair#c=story-only&cc=1';
const darkTheme = themeCssVariables(builtinTheme('po-nord-dark')!) as CSSProperties;
function PairingTarget({
  browser = false,
  dark = false,
  copied = false,
  notice,
}: {
  browser?: boolean;
  dark?: boolean;
  copied?: boolean;
  notice?: 'expired' | 'claimed' | 'replaced';
}) {
  const [target, setTarget] = useState<PairTarget>(browser ? 'web' : 'native');
  return (
    <div style={dark ? darkTheme : undefined}>
      <StoryFrame className="min-h-screen bg-po-bg p-4 text-po-text">
        <section className="mx-auto flex max-w-md flex-col items-center gap-3 rounded-xl border border-po-border bg-po-panel p-4">
          <h2 className="text-lg font-semibold text-po-hi">Pair a device</h2>
          <PairingSheet
            target={target}
            onTarget={setTarget}
            link={link}
            code="48261937"
            fingerprint="0123456789abcdef0123456789abcdef"
            revision={1}
            seconds={102}
            notice={notice}
            copied={copied}
            passkeys={<Button variant="outline">Add a passkey for this device</Button>}
          />
        </section>
      </StoryFrame>
    </div>
  );
}
export const Playground = { render: () => <PairingTarget /> };
export const PoApp = { render: () => <PairingTarget /> };
export const PoAppDark = { render: () => <PairingTarget dark /> };
export const Browser = { render: () => <PairingTarget browser /> };
export const Expired = { render: () => <PairingTarget notice="expired" /> };
export const ClaimedHidden = { render: () => <PairingTarget notice="claimed" /> };
export const Replaced = { render: () => <PairingTarget notice="replaced" /> };
export const LinkCopied = { render: () => <PairingTarget copied /> };
/** Synthetic tc/tk only: the real link carries a private dial address and is never printed. */
export const Tailcat = {
  render: () => {
    seedRemoteStory({
      step: 'pairing',
      view: { ...remoteView, status: 'on', settings: { ...remoteView.settings, tunnel: { kind: 'tailcat' } } },
      pairUrl: 'https://example.invalid/pair#c=story&tc=synthetic-dial&tk=synthetic-key',
    });
    return (
      <StoryFrame>
        <RemoteAccessPairing />
      </StoryFrame>
    );
  },
};
export const PasskeysUnavailable = {
  render: () => {
    seedRemoteStory({
      pairTarget: 'web',
      passkeys: {
        supported: false,
        count: 0,
        credentials: [],
        reason: 'Passkeys require a supported browser and a stable tunnel hostname.',
      },
    });
    return (
      <StoryFrame>
        <RemoteAccessPairing />
      </StoryFrame>
    );
  },
};
/** Registered passkeys, each removable behind a confirmed overflow action. */
export const WithPasskeys = {
  render: () => {
    seedRemoteStory({
      step: 'pairing',
      pairTarget: 'web',
      passkeys: {
        supported: true,
        count: 2,
        credentials: [
          {
            id: 'story-passkey-mac',
            label: 'MacBook Touch ID',
            createdAt: '2026-08-01T09:00:00.000Z',
            lastUsedAt: '2026-09-02T08:30:00.000Z',
          },
          { id: 'story-passkey-phone', label: 'iPhone', createdAt: '2026-08-20T18:15:00.000Z' },
        ],
      },
    });
    return (
      <StoryFrame>
        <RemoteAccessPairing />
      </StoryFrame>
    );
  },
};
