import { t } from '@agimon-ai/po-core/native';
import type { SavedGrant } from '@agimon-ai/po-identity/account';
import { useIsFocused, useNavigation } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { useStore } from '@tanstack/react-store';
import { useEffect, useState } from 'react';

import { GrantNotice, SignInAsk } from '../components/GrantNotice';
import {
  accountGeneration,
  accountGrants,
  hostedAccount,
  loadLocalAccount,
  pausedGrants,
  selectedIdentityIssuer,
} from '../services/accountClient';

function PausedGrant({ saved }: { saved: SavedGrant }) {
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string>();
  const renew = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await accountGrants.renew(saved.envelope.payload.issuer, saved.envelope.payload.grantId);
      setNotice(t('native.grant.renewed', 'Permission renewed on this phone.'));
    } catch (failure) {
      setNotice(
        failure instanceof Error
          ? failure.message
          : t('native.grant.renewFailed', 'Permission could not be renewed. You can try again.'),
      );
    } finally {
      setBusy(false);
    }
  };
  return (
    <GrantNotice
      busy={busy}
      notice={notice}
      onRenew={() => {
        void renew();
      }}
    />
  );
}

export function GrantNotices() {
  const notices = useStore(pausedGrants, (state) => state);
  return notices.map((saved) => <PausedGrant key={saved.envelope.payload.grantId} saved={saved} />);
}

/** True when this phone could sign in but has no account. A build without an identity home asks nothing. */
export async function shouldAskToSignIn(): Promise<boolean> {
  try {
    const issuer = await selectedIdentityIssuer();
    // A hosted Po Cloud sign-in keeps only its session cookie, never a self-hosted account record.
    if (await hostedAccount.cookie(issuer)) return false;
    return (await loadLocalAccount(issuer)) === undefined;
  } catch {
    return false;
  }
}

/** Asks a phone that pairs without an account to sign in, rechecked each time Home regains focus. */
export function SignInAskWhenSignedOut() {
  const navigation = useNavigation<NativeStackNavigationProp<{ SettingsAccount: undefined }>>();
  const focused = useIsFocused();
  const generation = useStore(accountGeneration);
  const [signedOut, setSignedOut] = useState(false);
  useEffect(() => {
    if (!focused) return;
    let live = true;
    void shouldAskToSignIn().then((value) => {
      if (live) setSignedOut(value);
    });
    return () => {
      live = false;
    };
  }, [focused, generation]);
  return signedOut ? <SignInAsk onSignIn={() => navigation.navigate('SettingsAccount')} /> : null;
}
