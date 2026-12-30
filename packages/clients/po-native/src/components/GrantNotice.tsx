import { t } from '@agimon-ai/po-core/native';
import { CtaCard } from '@agimon-ai/po-native-components';

import renewArtwork from '../../assets/cta-renew.png';
import signInArtwork from '../../assets/cta-sign-in.png';

/** Gentle account ask, not a failure alarm. */
export function GrantNotice({
  busy = false,
  notice,
  onRenew,
}: {
  busy?: boolean;
  notice?: string;
  onRenew: () => void;
}) {
  return (
    <CtaCard
      artwork={renewArtwork}
      title={t('native.grant.paused', 'Shared work is paused')}
      description={t(
        'native.grant.paused.detail',
        'The part on another host needs its permission renewed. Work here carries on.',
      )}
      action={t('native.grant.renew', 'Renew permission')}
      loading={busy}
      notice={notice}
      onAction={onRenew}
    />
  );
}

/** Home ask while this phone has paired computers but no account. Never a failure. */
export function SignInAsk({ onSignIn }: { onSignIn: () => void }) {
  return (
    <CtaCard
      artwork={signInArtwork}
      title={t('native.grant.signIn', 'Your cloud sessions, here too')}
      description={t('native.grant.signIn.detail', 'Sign in to Po Cloud. Paired computers stay as they are.')}
      action={t('native.grant.signIn.action', 'Sign in with Po')}
      onAction={onSignIn}
    />
  );
}
