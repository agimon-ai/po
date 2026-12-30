import { useT } from '@agimon-ai/po-core/web';
import {
  Avatar,
  AvatarFallback,
  Button,
  CheckIcon,
  Popover,
  PopoverClose,
  PopoverContent,
  PopoverTrigger,
  UserIcon,
} from '@agimon-ai/po-web-components';

import { useAccountRelay } from './accountRelay';
import { RelayMenu } from './RelayMenu';
/** The signed-in person as the account slot shows them. */
export interface AccountSummary {
  name: string;
  email: string;
  /** Whether this Po reaches the person's Po Cloud right now; unknown (no line) for account-only or before a list. */
  cloud?: 'ready' | 'unavailable';
}

/**
 * The default account slot content at the foot of a template's rail: Sign in with Po when
 * signed out, the person's initial and a small account card when signed in. `compact` is for
 * icon-only rails; the accessible name carries what the hidden label would have said.
 */
export function AccountButton({
  account,
  compact = false,
  defaultOpen = false,
  onSignIn,
  onOpenSettings,
  onSignOut,
}: {
  account?: AccountSummary;
  compact?: boolean;
  /** Stories only: show the card without a click. */
  defaultOpen?: boolean;
  onSignIn: () => void;
  onOpenSettings: () => void;
  onSignOut: () => void;
}) {
  const t = useT();
  const relay = useAccountRelay();
  if (relay && account?.email === relay.email)
    return (
      <RelayMenu
        key={JSON.stringify([relay.account.issuer, relay.account.subject, relay.account.org])}
        snapshot={relay}
        compact={compact}
        settings={onOpenSettings}
      />
    );
  if (account === undefined) {
    return (
      <Button
        variant="ghost"
        size="md"
        data-testid="account-sign-in"
        aria-label={compact ? t('webDashboard.account.signIn', 'Sign in with Po') : undefined}
        onClick={onSignIn}
        className={compact ? 'w-8 justify-center px-0' : 'w-full justify-start gap-2'}
      >
        <UserIcon aria-hidden className="size-4 shrink-0" />
        {compact ? null : t('webDashboard.account.signIn', 'Sign in with Po')}
      </Button>
    );
  }
  const initial = account.name.trim().charAt(0).toUpperCase() || account.email.charAt(0).toUpperCase();
  return (
    <Popover defaultOpen={defaultOpen}>
      <PopoverTrigger asChild>
        <Button
          variant="ghost"
          size="md"
          data-testid="account-menu"
          aria-label={compact ? t('webDashboard.account.label', 'Account: {name}', { name: account.name }) : undefined}
          className={compact ? 'w-8 justify-center px-0' : 'w-full justify-start gap-2'}
        >
          <Avatar className="size-6 ring-1 ring-po-selected">
            <AvatarFallback className="text-sm font-semibold">{initial}</AvatarFallback>
          </Avatar>
          {compact ? null : <span className="min-w-0 truncate text-po-text">{account.name}</span>}
        </Button>
      </PopoverTrigger>
      <PopoverContent side="top" className="w-64">
        <div className="flex flex-col gap-0.5 border-b border-po-border-soft px-3 py-2.5">
          <span className="truncate text-base font-semibold text-po-hi">{account.name}</span>
          <span className="truncate text-sm text-po-dim">{account.email}</span>
        </div>
        {account.cloud === undefined ? null : (
          <p className="flex items-center gap-2 px-3 py-2.5 text-sm text-po-text">
            {account.cloud === 'ready' ? (
              <>
                <CheckIcon aria-hidden className="size-3.5 text-po-green" />
                {t('webDashboard.account.cloudReady', 'Po Cloud is ready')}
              </>
            ) : (
              <span className="text-po-dim">
                {t('webDashboard.account.cloudUnavailable', 'Po Cloud is out of reach right now')}
              </span>
            )}
          </p>
        )}
        <div className="flex flex-col border-t border-po-border-soft p-1">
          <PopoverClose asChild>
            <Button variant="ghost" size="md" className="justify-start" onClick={onOpenSettings}>
              {t('webDashboard.account.settings', 'Account settings')}
            </Button>
          </PopoverClose>
          <PopoverClose asChild>
            <Button
              variant="ghost"
              size="md"
              data-testid="account-menu-sign-out"
              className="justify-start"
              onClick={onSignOut}
            >
              {t('webDashboard.account.signOut', 'Sign out')}
            </Button>
          </PopoverClose>
        </div>
      </PopoverContent>
    </Popover>
  );
}
