/** The pages of the phone's self-hosted account flow. */
export type AccountPage =
  | 'welcome'
  | 'methods'
  | 'email'
  | 'email-code'
  | 'recovery-chooser'
  | 'confirm'
  | 'recovery-code'
  | 'later-device'
  | 'approve'
  | 'recovery'
  | 'wait'
  | 'account'
  | 'devices'
  | 'delete'
  // Hosted Po Cloud: this device's team, then the signed-in summary.
  | 'team'
  | 'cloud';

export const ACCOUNT_METHODS = ['Email code', 'Apple', 'Google', 'Microsoft', 'GitHub'] as const;

/**
 * Where Back leads. First run has no stack header, so without this a sub-page is a dead end. Each target is an
 * action the account flow already handles.
 */
export const ACCOUNT_BACK: Partial<Record<AccountPage, string>> = {
  methods: 'welcome',
  email: 'welcome',
  'email-code': 'Email code',
  approve: 'account',
  devices: 'account',
  delete: 'account',
  'recovery-chooser': 'return',
  recovery: 'return',
};

export const SIGN_IN_UNREACHABLE =
  "Po can't reach your sign-in server right now. You can still pair a computer without an account.";
